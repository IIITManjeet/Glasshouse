import { test, beforeEach, mock } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import {
  decodeFunctionData,
  encodeAbiParameters,
  encodeFunctionResult,
  encodePacked,
  keccak256,
  concat,
  toEventSelector,
  toFunctionSelector,
} from "viem";
import { formatAbiItem } from "viem/utils";

import { BOOK_V2_ABI, FACTORY_ABI, decodeAuctionV2, makerDefaultReason } from "../../web/lib/book-v2.ts";
import { V2 } from "../../web/lib/deployments.ts";
import { decodeProof, encodeProof, inviteRoot, parseAddresses, proofFor, verifyMember } from "../../web/lib/merkle.ts";
import { bpsOfSalt } from "../../web/lib/sealing.ts";
import { decrypt, timeOfRound } from "../../web/lib/tlock.ts";
import {
  BASE_CHAIN_ID,
  classifyRevert,
  configure,
  configureProof,
  forgetConnection,
  listBidsInRoom,
  openRoundInRoom,
  pendingBid,
  pendingBidInRoom,
  placeBidInRoom,
  revealForBidder,
} from "../../web/lib/bid.ts";

/**
 * PHASE 6's LIBRARY LAYER, AGAINST THE FROZEN v2 ABI.
 *
 * Three kinds of claim. (1) What the site encodes and decodes is what the contract has: the
 * fragment in book-v2.ts and the error table in bid.ts, checked selector by selector against
 * subgraph/abis/. (2) The invite list is built the way `_requireMember` checks it: the leaf
 * and the proof walk below are written from the Solidity, not from the library the site uses.
 * (3) A sealed bid is openable by a stranger: the ciphertext placeBidInRoom puts on chain
 * decrypts, with a real published drand signature, to a salt that carries the bid and opens
 * the commitment -- and when the round is stale it is random bytes and the record says so.
 */

const V2_ABI = JSON.parse(readFileSync(new URL("../../subgraph/abis/GlasshouseBookV2.json", import.meta.url), "utf8"));
const F_ABI = JSON.parse(readFileSync(new URL("../../subgraph/abis/GlasshouseBookFactory.json", import.meta.url), "utf8"));
const abiOf = (j) => (Array.isArray(j) ? j : j.abi);
const VECTORS = JSON.parse(readFileSync(new URL("./vectors/tlock-js.json", import.meta.url), "utf8"));
const DEPLOYMENTS = JSON.parse(readFileSync(new URL("../../config/deployments.json", import.meta.url), "utf8"));

const sig = (item) => formatAbiItem(item);

// --- (1) the fragment and the error table -------------------------------------------------

test("every function, event and error in book-v2.ts exists in the frozen ABI with the same signature", () => {
  for (const [frag, frozen, label] of [
    [BOOK_V2_ABI, abiOf(V2_ABI), "GlasshouseBookV2"],
    [FACTORY_ABI, abiOf(F_ABI), "GlasshouseBookFactory"],
  ]) {
    const have = new Set(frozen.filter((x) => x.name).map((x) => `${x.type} ${sig(x)}`));
    for (const item of frag.filter((x) => x.type === "function" || x.type === "event" || x.type === "error")) {
      assert.ok(have.has(`${item.type} ${sig(item)}`), `${label}: ${item.type} ${sig(item)} is not in the frozen ABI`);
    }
  }
});

test("every v2 error in the frozen ABI gets its own sentence from classifyRevert", () => {
  const v1 = new Set(abiOf(JSON.parse(readFileSync(new URL("../../subgraph/abis/GlasshouseBook.json", import.meta.url), "utf8")))
    .filter((x) => x.type === "error").map((x) => x.name));
  const fresh = abiOf(V2_ABI).filter((x) => x.type === "error" && !v1.has(x.name));
  assert.ok(fresh.length >= 10, `expected the ten v2 errors, found ${fresh.length}`);
  for (const e of fresh) {
    const args = e.inputs.map((i) => (i.type.startsWith("uint") ? 7 : "0x" + "11".repeat(20)));
    const data = toFunctionSelector(sig(e)) + encodeAbiParameters(e.inputs, args).slice(2);
    const c = classifyRevert({ code: -32603, message: "execution reverted", data });
    assert.equal(c.kind, "contract", `${e.name} decodes as a contract error`);
    assert.equal(c.name, e.name);
  }
  const nb = classifyRevert({ data: toFunctionSelector("NotBefore(uint40)") + encodeAbiParameters([{ type: "uint40" }], [123456]).slice(2) });
  assert.match(nb.sentence, /block 123456/);
});

test("deployments.ts holds the same v2 addresses as config/deployments.json", () => {
  const v2 = DEPLOYMENTS.base.v2;
  assert.equal(V2.factory.toLowerCase(), v2.factory.toLowerCase());
  assert.equal(V2.publicRoom.toLowerCase(), v2.publicRoom.toLowerCase());
  assert.equal(V2.router.toLowerCase(), v2.router.toLowerCase());
  assert.equal(V2.deployBlock, v2.deployBlock);
  assert.equal(V2.aqua.toLowerCase(), DEPLOYMENTS.base.external.aqua.toLowerCase());
  assert.equal(V2.weth.toLowerCase(), DEPLOYMENTS.base.external.weth.toLowerCase());
  assert.equal(V2.chainId, DEPLOYMENTS.base.chainId);
});

test("decodeAuctionV2 reads every field of the struct, by name, and null for an unopened round", () => {
  const struct = {
    router: "0x5c3baE054e8b4915a13726B397b1AeA864247DBf", commitEnd: 1060, revealEnd: 1120,
    tokenIn: "0x4200000000000000000000000000000000000006", exclusiveBlocks: 15, reserveBps: 50, maxBps: 500,
    bond: 7n, makerBond: 6000000000000n, best: "0x" + "22".repeat(20), bestBps: 300, bestCommitIdx: 1,
    secondBps: 250, commitCount: 3, filledBy: "0x0000000000000000000000000000000000000000", settled: true,
    winnerForfeited: false, makerDefaulted: true, makerBondClaimed: false,
    offerToken: "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913", tlockRound: 32520078n, minOffer: 1000000n, queueIndex: 4,
  };
  const data = encodeFunctionResult({ abi: abiOf(V2_ABI), functionName: "auctions", result: struct });
  const a = decodeAuctionV2(data);
  assert.equal(a.exclusiveEnd, 1135);
  assert.equal(a.makerBond, "6000000000000");
  assert.equal(a.bestBidder, "0x" + "22".repeat(20));
  assert.equal(a.filledBy, null);
  assert.equal(a.filled, false);
  assert.equal(a.makerDefaulted, true);
  assert.equal(a.tlockRound, 32520078);
  assert.equal(a.minOffer, "1000000");
  assert.equal(a.queueIndex, 4);
  assert.equal(a.committedCount, 3);
  const zero = encodeFunctionResult({
    abi: abiOf(V2_ABI), functionName: "auctions",
    result: Object.fromEntries(Object.entries(struct).map(([k, v]) => [k, typeof v === "bigint" ? 0n : typeof v === "number" ? 0 : typeof v === "boolean" ? false : "0x0000000000000000000000000000000000000000"])),
  });
  assert.equal(decodeAuctionV2(zero), null);
  assert.match(makerDefaultReason(3), /wallet/);
});

// --- (2) the invite list, checked the contract's way --------------------------------------

/** `keccak256(bytes.concat(keccak256(abi.encode(member))))`, GlasshouseBookV2._requireMember. */
const leafOf = (a) => keccak256(keccak256(encodeAbiParameters([{ type: "address" }], [a])));
/** OpenZeppelin MerkleProof.processProof: commutative keccak of sorted pairs. */
function processProof(proof, leaf) {
  let h = leaf;
  for (const p of proof) h = BigInt(h) < BigInt(p) ? keccak256(concat([h, p])) : keccak256(concat([p, h]));
  return h;
}

test("an invite proof walks to the room's root by MerkleProof's rule, for every member and no stranger", () => {
  const members = Array.from({ length: 7 }, (_, i) => "0x" + (i + 1).toString(16).padStart(2, "0").repeat(20));
  const root = inviteRoot(members);
  for (const m of members) {
    const p = proofFor(members, m);
    assert.equal(processProof(p, leafOf(m)), root, `member ${m}`);
    assert.ok(verifyMember(root, m, p));
    // Mixed case in, same proof: addresses are case-insensitive, the leaf is not.
    assert.deepEqual(proofFor(members, m.toUpperCase().replace("0X", "0x")), p);
  }
  const stranger = "0x" + "99".repeat(20);
  assert.equal(proofFor(members, stranger), null);
  assert.ok(!verifyMember(root, stranger, proofFor(members, members[0])), "a leaked link is useless to anyone else");
});

test("invite links carry the proof as concatenated words and decode back exactly", () => {
  const members = ["0x" + "aa".repeat(20), "0x" + "bb".repeat(20), "0x" + "cc".repeat(20)];
  const p = proofFor(members, members[2]);
  assert.deepEqual(decodeProof(encodeProof(p)), p);
  assert.deepEqual(decodeProof(""), []);
  assert.equal(decodeProof("abc"), null);
  assert.equal(decodeProof(null), null);
});

test("pasted addresses: bad lines are named, duplicates counted, never silently dropped", () => {
  const r = parseAddresses(`0x${"aa".repeat(20)}\n0x${"AA".repeat(20)}, nope 0x12\n0x${"bb".repeat(20)}`);
  assert.deepEqual(r.members, ["0x" + "aa".repeat(20), "0x" + "bb".repeat(20)]);
  assert.deepEqual(r.rejected, ["nope", "0x12"]);
  assert.equal(r.duplicates, 1);
});

// --- (3) sealing, end to end against a fake room -------------------------------------------

const RPC = "http://rpc.test";
const ROOM = "0x" + "5e".repeat(20);
const MAKER = "0xeebf737f92c8f0d9070f35a7d9baf416923becdf";
const BIDDER = "0x91ab00000000000000000000000000000000004c";
const HASH = "0x" + "ab".repeat(32);
const ZERO_ADDR = "0x0000000000000000000000000000000000000000";
const ZERO_WORD = "0x" + "0".repeat(64);
const ROUND = 1000000; // its published signature is checked in with the tlock vectors
const SIGNATURE = VECTORS.signatures[String(ROUND)];

class MemoryStorage {
  #m = new Map();
  get length() { return this.#m.size; }
  key(i) { return [...this.#m.keys()][i] ?? null; }
  getItem(k) { return this.#m.has(k) ? this.#m.get(k) : null; }
  setItem(k, v) { this.#m.set(k, String(v)); }
  removeItem(k) { this.#m.delete(k); }
}

let world;

function opened(over = {}) {
  return {
    router: V2.router, commitEnd: 1060, revealEnd: 1120, tokenIn: V2.weth, exclusiveBlocks: 15,
    reserveBps: 50, maxBps: 500, bond: 0n, makerBond: 0n, best: ZERO_ADDR, bestBps: 0, bestCommitIdx: 0,
    secondBps: 0, commitCount: 0, filledBy: ZERO_ADDR, settled: false, winnerForfeited: false,
    makerDefaulted: false, makerBondClaimed: false, offerToken: ZERO_ADDR, tlockRound: BigInt(ROUND),
    minOffer: 0n, queueIndex: 0, ...over,
  };
}

const ABI = abiOf(V2_ABI);
const commitmentOf = (bidder, bps, salt) => keccak256(encodePacked(["address", "uint24", "bytes32"], [bidder, bps, salt]));

function ethCall(call) {
  const { functionName, args } = decodeFunctionData({ abi: ABI, data: call.data });
  switch (functionName) {
    case "auctions":
      return encodeFunctionResult({ abi: ABI, functionName, result: world.auction });
    case "bids":
      return encodeFunctionResult({ abi: ABI, functionName, result: { commitment: ZERO_WORD, commitIdx: 0, revealed: false, bondClaimed: false } });
    case "commitmentFor":
      return commitmentOf(...args);
    default:
      return "0x";
  }
}

beforeEach(() => {
  // Head block 1000. Block 1060 (commitEnd) is 120 s later; the beacon for ROUND is
  // published `world.margin` seconds after that.
  world = { auction: opened(), margin: 30, sent: [] };
  const head = () => ({ number: "0x3e8", timestamp: "0x" + (timeOfRound(ROUND) - world.margin - 120).toString(16) });
  // The wall clock agrees with the chain, so the lag check passes unless a test moves it.
  mock.method(Date, "now", () => (timeOfRound(ROUND) - world.margin - 120 + (world.lag ?? 0)) * 1000);
  Object.defineProperty(globalThis, "localStorage", { value: new MemoryStorage(), configurable: true, writable: true });
  globalThis.fetch = async (_url, init) => {
    const { method, params } = JSON.parse(init.body);
    let result;
    if (method === "eth_call") result = ethCall(params[0]);
    else if (method === "eth_blockNumber") result = "0x3e8";
    else if (method === "eth_getBlockByNumber") result = head();
    else throw new Error(`unexpected ${method}`);
    return { json: async () => ({ jsonrpc: "2.0", id: 1, result }) };
  };
  globalThis.ethereum = {
    async request({ method, params }) {
      switch (method) {
        case "eth_accounts":
        case "eth_requestAccounts":
          return [BIDDER];
        case "eth_chainId":
          return "0x" + BASE_CHAIN_ID.toString(16);
        case "eth_call":
          return ethCall(params[0]);
        case "eth_sendTransaction":
          world.sent.push(params[0]);
          return "0x" + "77".repeat(32);
        default:
          throw Object.assign(new Error(`unsupported ${method}`), { code: 4200 });
      }
    },
  };
  configure({ rpc: RPC, book: ROOM });
  configureProof(null);
  forgetConnection();
});

test("a sealed bid decrypts, with the round's published signature, to a salt that carries the bid and opens the commitment", async () => {
  const res = await placeBidInRoom({ maker: MAKER, orderHash: HASH, bps: 275 });
  assert.equal(res.seal.kind, "sealed");
  assert.equal(world.sent.length, 1);
  const tx = world.sent[0];
  assert.equal(tx.to, ROOM);
  const { functionName, args } = decodeFunctionData({ abi: ABI, data: tx.data });
  assert.equal(functionName, "commit");
  const [maker, orderHash, commitment, ciphertext, proof] = args;
  assert.equal(maker.toLowerCase(), MAKER);
  assert.equal(orderHash, HASH);
  assert.deepEqual(proof, []);
  assert.equal((ciphertext.length - 2) / 2, 160);

  // What any stranger can do once the beacon is out.
  const salt = "0x" + Buffer.from(decrypt(SIGNATURE, ciphertext)).toString("hex");
  assert.equal(salt, res.salt);
  assert.equal(bpsOfSalt(salt), 275);
  assert.equal(commitment, commitmentOf(BIDDER, 275, salt));

  // The record is the room's, written with the seal, and invisible to the v1 lookup.
  const rec = pendingBidInRoom(HASH, BIDDER);
  assert.equal(rec.book, ROOM);
  assert.equal(rec.sealed, true);
  assert.equal(rec.tlockRound, ROUND);
  assert.equal(pendingBid(HASH, BIDDER), null);
  assert.equal(listBidsInRoom(BIDDER).length, 1);
});

test("D-v2-13: a round whose beacon is out before commitEnd gets random bytes, and the record says only this browser can reveal", async () => {
  world.margin = -6; // published 6 s before block commitEnd
  const res = await placeBidInRoom({ maker: MAKER, orderHash: HASH, bps: 275 });
  assert.equal(res.seal.kind, "fallback");
  const [, , , ciphertext] = decodeFunctionData({ abi: ABI, data: world.sent[0].data }).args;
  assert.equal((ciphertext.length - 2) / 2, 160, "commit's length check still passes");
  assert.throws(() => decrypt(SIGNATURE, ciphertext), "random bytes do not open");
  assert.equal(pendingBidInRoom(HASH, BIDDER).sealed, false);
});

test("a chain head that trails the wall clock falls back too, rather than sealing to a beacon that may beat commitEnd", async () => {
  world.lag = 40;
  const res = await placeBidInRoom({ maker: MAKER, orderHash: HASH, bps: 100 });
  assert.equal(res.seal.kind, "fallback");
  assert.match(res.seal.reason, /40 s behind/);
});

test("a plain round (tlockRound 0) commits an empty ciphertext", async () => {
  world.auction = opened({ tlockRound: 0n });
  const res = await placeBidInRoom({ maker: MAKER, orderHash: HASH, bps: 100 });
  assert.equal(res.seal.kind, "plain");
  assert.equal(decodeFunctionData({ abi: ABI, data: world.sent[0].data }).args[3], "0x");
});

test("an invite proof set from the link rides on commit and on open", async () => {
  const members = [BIDDER, "0x" + "cc".repeat(20)];
  const p = proofFor(members, BIDDER);
  configureProof(p);
  await placeBidInRoom({ maker: MAKER, orderHash: HASH, bps: 100 });
  assert.deepEqual(decodeFunctionData({ abi: ABI, data: world.sent[0].data }).args[4], p);

  world.auction = { ...opened(), commitEnd: 0, revealEnd: 0 }; // this wallet's own round: not opened yet
  const r = await openRoundInRoom({ orderHash: "0x" + "cd".repeat(32) });
  const open = decodeFunctionData({ abi: ABI, data: world.sent[1].data });
  assert.equal(open.functionName, "open");
  assert.deepEqual(open.args[2], p);
  // A browser-opened round carries no maker bond (NotShipped would refuse one) and seals
  // to a beacon after its commit phase.
  assert.equal(open.args[1].makerBond, 0n);
  assert.equal(open.args[1].offerToken, ZERO_ADDR);
  assert.ok(r.tlockRound > 0);
});

test("revealFor sends the bidder's address, not the caller's", async () => {
  await revealForBidder({ maker: MAKER, orderHash: HASH, bidder: "0x" + "cc".repeat(20), bps: 300, salt: "0x" + "12".repeat(32) });
  const d = decodeFunctionData({ abi: ABI, data: world.sent[0].data });
  assert.equal(d.functionName, "revealFor");
  assert.equal(d.args[2].toLowerCase(), "0x" + "cc".repeat(20));
  assert.equal(world.sent[0].from.toLowerCase(), BIDDER);
});

test("the event topics book-v2.ts scans for are the frozen ABI's", () => {
  const frozen = (abi, name) => toEventSelector(sig(abiOf(abi).find((x) => x.type === "event" && x.name === name)));
  assert.equal(frozen(F_ABI, "RoomCreated"), toEventSelector(sig(FACTORY_ABI.find((x) => x.name === "RoomCreated"))));
  assert.equal(frozen(V2_ABI, "AuctionOpened"), toEventSelector(sig(BOOK_V2_ABI.find((x) => x.name === "AuctionOpened"))));
});

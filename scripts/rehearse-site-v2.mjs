#!/usr/bin/env node
// The site's v2 room path, end to end, on a local anvil fork. LOCAL FORK ONLY.
//
// WHAT THIS IS. Phase 6 built the room pages on web/lib/bid.ts's room functions. Those are
// unit-tested against a fake node (test/js/book-v2.test.js); this runs the SAME functions,
// imported from the same file the page imports, against a real v2 factory on a Base fork and
// the real drand quicknet beacon. Only the wallet is a stand-in: `window.ethereum` forwards to
// anvil, which signs for its unlocked dev accounts. Everything the page would send, this sends.
//
//   1. an invite-only room from the factory (createRoom), members = creator and two bidders
//   2. a stranger's open is refused before the wallet (NotMember, from the preflight)
//   3. the creator opens a timelocked round with its proof (openRoundInRoom)
//   4. two members seal bids (placeBidInRoom): both must come back `sealed`
//   5. after the beacon, the STRANGER decrypts both and opens them (openSealedBids + revealForBidder)
//   6. the stranger settles; the Book must clear at the runner-up's bid, with revealedBy = stranger
//
// Usage (after DEPLOY.md v2.3's Ignition step on the same fork):
//   node scripts/rehearse-site-v2.mjs --rpc http://127.0.0.1:8545 --factory <fork factory>

import { parseArgs } from "node:util";

import {
  configure,
  configureProof,
  createRoom,
  forgetConnection,
  openRoundInRoom,
  placeBidInRoom,
  revealForBidder,
  sendRoundCall,
} from "../web/lib/bid.ts";
import { FACTORY_ABI, readAuctionV2, readBidV2, roundLogsV2 } from "../web/lib/book-v2.ts";
import { inviteRoot, proofFor } from "../web/lib/merkle.ts";
import { bidsToOpen, openSealedBids } from "../web/lib/sealing.ts";
import { decrypt, fetchSignature, timeOfRound } from "../web/lib/tlock.ts";
import { decodeEventLog } from "viem";

const { values } = parseArgs({ options: { rpc: { type: "string" }, factory: { type: "string" } } });
const RPC = values.rpc ?? "http://127.0.0.1:8545";
if (!/127\.0\.0\.1|localhost/.test(RPC)) throw new Error(`refusing ${RPC}: this script runs on a local anvil fork only`);
if (!/^0x[0-9a-fA-F]{40}$/.test(values.factory ?? "")) throw new Error("--factory <address> is required");

async function rpc(method, params = []) {
  const res = await fetch(RPC, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }) });
  const body = await res.json();
  if (body.error) throw Object.assign(new Error(body.error.message), { code: body.error.code, data: body.error.data });
  return body.result;
}

const chainId = Number(await rpc("eth_chainId"));
if (chainId !== 8453) throw new Error(`expected a Base fork (8453), got chain ${chainId}`);
const clientVersion = await rpc("web3_clientVersion");
if (!/anvil/i.test(clientVersion)) throw new Error(`refusing ${clientVersion}: anvil only`);

// anvil's default dev accounts 5..8: clear of the keeper's visitors (1, 2) and of account 0.
const [, , , , , CREATOR, A, B, STRANGER] = await rpc("eth_accounts");

// --- the stand-in wallet and storage -------------------------------------------------------
let acting = CREATOR;
globalThis.ethereum = {
  async request({ method, params }) {
    if (method === "eth_accounts" || method === "eth_requestAccounts") return [acting];
    if (method === "eth_sendTransaction") return rpc(method, [{ ...params[0], from: acting }]);
    return rpc(method, params ?? []);
  },
};
const store = new Map();
globalThis.localStorage = {
  get length() { return store.size; },
  key: (i) => [...store.keys()][i] ?? null,
  getItem: (k) => (store.has(k) ? store.get(k) : null),
  setItem: (k, v) => store.set(k, String(v)),
  removeItem: (k) => store.delete(k),
};
const as = (who) => {
  acting = who;
  forgetConnection();
};

const log = (...a) => console.log(...a);
const short = (h) => `${h.slice(0, 10)}…`;
const head = async () => Number(await rpc("eth_blockNumber"));
async function receipt(tx) {
  for (;;) {
    const r = await rpc("eth_getTransactionReceipt", [tx]);
    if (r) {
      if (r.status !== "0x1") throw new Error(`tx ${tx} reverted`);
      return r;
    }
    await new Promise((s) => setTimeout(s, 500));
  }
}
async function untilBlock(n) {
  while ((await head()) <= n) await new Promise((s) => setTimeout(s, 1000));
}
const check = (ok, what) => {
  if (!ok) throw new Error(`FAILED: ${what}`);
  log(`  ok  ${what}`);
};

log(`site v2 session on ${clientVersion} at block ${await head()}, factory ${values.factory}`);
log(`  creator ${CREATOR}\n  bidder A ${A}\n  bidder B ${B}\n  stranger ${STRANGER} (not a member)`);

// 1. the room
const members = [CREATOR, A, B];
const root = inviteRoot(members);
as(CREATOR);
const created = await receipt((await createRoom({ factory: values.factory, inviteRoot: root, name: "site session" })).txHash);
const ev = created.logs.map((l) => { try { return decodeEventLog({ abi: FACTORY_ABI, data: l.data, topics: l.topics }); } catch { return null; } }).find((e) => e?.eventName === "RoomCreated");
const BOOK = ev.args.book;
log(`\n1. invite-only room ${BOOK}, root ${short(root)}, created in block ${Number(created.blockNumber)}`);
configure({ book: BOOK, rpc: RPC });

// 2. a stranger cannot open
as(STRANGER);
configureProof(proofFor(members, CREATOR)); // a forwarded link: someone else's proof
let refused = null;
try {
  await openRoundInRoom({ commitBlocks: 30, revealBlocks: 30, exclusiveBlocks: 15 });
} catch (e) {
  refused = e;
}
check(refused?.code === "PREFLIGHT_REVERT" && /not on its list|invite link was made for another/.test(refused.message), `stranger's open refused before the wallet: "${refused?.message}"`);

// 3. the creator opens a timelocked round
as(CREATOR);
configureProof(proofFor(members, CREATOR));
const opened = await openRoundInRoom({ commitBlocks: 30, revealBlocks: 30, exclusiveBlocks: 15 });
await receipt(opened.txHash);
const MAKER = opened.maker;
const HASH = opened.orderHash;
let a = await readAuctionV2(RPC, BOOK, MAKER, HASH);
log(`\n3. round ${short(HASH)} opened by the creator: commit to ${a.commitEnd}, reveal to ${a.revealEnd}, drand round ${a.tlockRound}`);
check(a.tlockRound === opened.tlockRound && a.tlockRound > 0, "the round carries the timelock the page chose");
check(a.makerBond === "0", "no maker bond on a browser-opened round");

// 4. two members seal bids
for (const [who, name, bps] of [[A, "A", 300], [B, "B", 220]]) {
  as(who);
  configureProof(proofFor(members, who));
  const r = await placeBidInRoom({ maker: MAKER, orderHash: HASH, bps });
  await receipt(r.txHash);
  log(`\n4. bidder ${name} bid ${bps} bps: ${r.seal.kind}${r.seal.kind === "sealed" ? `, readable ${r.seal.marginSeconds} s after block commitEnd` : ""}`);
  check(r.seal.kind === "sealed", `bidder ${name}'s bid is sealed to the timelock`);
}

// 5. after the beacon, the stranger opens both
await untilBlock(a.commitEnd);
const publishedAt = timeOfRound(a.tlockRound);
while (Date.now() / 1000 < publishedAt + 1) await new Promise((s) => setTimeout(s, 1000));
as(STRANGER);
configureProof(null);
const signature = await fetchSignature(a.tlockRound);
log(`\n5. drand round ${a.tlockRound} fetched from a mirror and verified against the pinned key`);
const logs = await roundLogsV2(RPC, BOOK, HASH, opened ? a.commitEnd - 40 : 0, await head());
const committed = logs.bids.map((b) => ({ bidder: b.bidder, commitIdx: b.commitIdx, ciphertext: b.ciphertext }));
const onChain = new Map();
for (const c of committed) {
  const b = await readBidV2(RPC, BOOK, MAKER, HASH, c.bidder);
  onChain.set(c.bidder.toLowerCase(), { commitment: b.commitment, revealed: b.revealed });
}
const { opened: plain, skipped } = openSealedBids({ signature, bids: bidsToOpen(committed, onChain), onChain, reserveBps: a.reserveBps, maxBps: a.maxBps, decrypt });
check(plain.length === 2 && skipped.length === 0, `the stranger decrypted both bids (${plain.map((p) => p.bps).join(", ")} bps)`);
for (const p of plain) await receipt((await revealForBidder({ maker: MAKER, orderHash: HASH, bidder: p.bidder, bps: p.bps, salt: p.salt })).txHash);

// 6. settle, and read what the Book says
a = await readAuctionV2(RPC, BOOK, MAKER, HASH);
await untilBlock(a.exclusiveEnd);
await receipt((await sendRoundCall("settle", { maker: MAKER, orderHash: HASH })).txHash);
a = await readAuctionV2(RPC, BOOK, MAKER, HASH);
const after = await roundLogsV2(RPC, BOOK, HASH, a.commitEnd - 40, await head());
log(`\n6. settled by the stranger: winner ${a.bestBidder} at ${a.bestBps} bps, runner-up ${a.secondBps} bps`);
check(a.settled, "the round is settled");
check(a.bestBidder?.toLowerCase() === A.toLowerCase() && a.bestBps === 300, "bidder A won at 300 bps");
check(Math.max(a.secondBps, a.reserveBps) === 220, "it clears at the runner-up's 220 bps");
check(after.bids.every((b) => b.revealedBy?.toLowerCase() === STRANGER.toLowerCase()), "both BidRevealed events name the stranger as revealedBy");
log(`\nsite v2 session passed. room ${BOOK}, round ${HASH}, settled at block ${await head()}`);

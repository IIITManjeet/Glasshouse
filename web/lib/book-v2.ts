// The v2 Book and its factory, for the site: calldata, decoding, and the reads a room page
// needs when the subgraph is off.
//
// WHY viem HERE WHEN bid.ts AND chain.ts HAND-ROLL v1. v1's calls are all static words, so a
// selector plus padded words is the whole encoding and a test re-derives each selector. v2's
// `commit` carries `bytes` and `bytes32[]`, `open` carries a twelve-field struct, and
// `BidCommitted` carries a dynamic `bytes` in its data. Hand-rolled offsets for those are
// exactly the kind of code that is right on the happy path and wrong on the one with an
// empty proof. viem is already a dependency of this app (wagmi), and the keeper encodes the
// same calls with it.
//
// THE ABI BELOW IS A FRAGMENT, AND IT IS HELD TO THE FROZEN ONE. test/js/book-v2.test.js
// checks every function, event and error here against subgraph/abis/GlasshouseBookV2.json
// and GlasshouseBookFactory.json by selector, so a changed contract fails a test, not a bid.
//
// NO DOM, NO WALLET. Writes go through bid.ts, which owns the wallet and the bid records;
// this file only says what the bytes are and what the chain said.

import {
  decodeEventLog,
  decodeFunctionResult,
  encodeFunctionData,
  parseAbi,
  toEventSelector,
  type Hex,
} from "viem";

import { blockRef, chainHead, rpcCall, rpcLogs, type RpcLog } from "./chain.ts";

export const BOOK_V2_ABI = parseAbi([
  "struct OpenParams { address router; uint40 commitBlocks; uint40 revealBlocks; address tokenIn; uint40 exclusiveBlocks; uint24 reserveBps; uint24 maxBps; uint128 bond; uint128 makerBond; address offerToken; uint64 tlockRound; uint128 minOffer; }",
  "struct Auction { address router; uint40 commitEnd; uint40 revealEnd; address tokenIn; uint40 exclusiveBlocks; uint24 reserveBps; uint24 maxBps; uint128 bond; uint128 makerBond; address best; uint24 bestBps; uint40 bestCommitIdx; uint24 secondBps; uint40 commitCount; address filledBy; bool settled; bool winnerForfeited; bool makerDefaulted; bool makerBondClaimed; address offerToken; uint64 tlockRound; uint128 minOffer; uint40 queueIndex; }",
  "struct Bid { bytes32 commitment; uint40 commitIdx; bool revealed; bool bondClaimed; }",
  "function inviteRoot() view returns (bytes32)",
  "function aqua() view returns (address)",
  "function router() view returns (address)",
  "function commitmentFor(address bidder, uint24 bps, bytes32 salt) pure returns (bytes32)",
  "function auctions(address maker, bytes32 orderHash) view returns (Auction)",
  "function bids(address maker, bytes32 orderHash, address bidder) view returns (Bid)",
  "function open(bytes32 orderHash, OpenParams p, bytes32[] proof)",
  "function commit(address maker, bytes32 orderHash, bytes32 commitment, bytes ciphertext, bytes32[] proof)",
  "function reveal(address maker, bytes32 orderHash, uint24 bps, bytes32 salt)",
  "function revealFor(address maker, bytes32 orderHash, address bidder, uint24 bps, bytes32 salt)",
  "function checkOffer(address maker, bytes32 orderHash)",
  "function settle(address maker, bytes32 orderHash)",
  "function claimBond(address maker, bytes32 orderHash)",
  "function claimMakerBond(address maker, bytes32 orderHash)",
  "function claimUnrevealed(address maker, bytes32 orderHash, address bidder)",
  "event AuctionOpened(address indexed maker, bytes32 indexed orderHash, address router, address tokenIn, uint40 commitEnd, uint40 revealEnd, uint40 exclusiveBlocks, uint24 reserveBps, uint24 maxBps, uint128 bond, uint128 makerBond, address offerToken, uint128 minOffer, uint64 tlockRound)",
  "event BidCommitted(address indexed maker, bytes32 indexed orderHash, address indexed bidder, uint40 commitIdx, bytes ciphertext)",
  "event BidRevealed(address indexed maker, bytes32 indexed orderHash, address indexed bidder, uint24 bps, address revealedBy)",
  "event MakerDefaulted(address indexed maker, bytes32 indexed orderHash, uint8 reason, uint256 observed, uint256 required)",
  "event AuctionSettled(address indexed maker, bytes32 indexed orderHash, address winner, uint24 clearingBps, bool winnerForfeited, bool makerDefaulted)",
  "event MakerBondClaimed(address indexed maker, bytes32 indexed orderHash, address indexed to, uint128 amount, bool slashed)",
  "event QueuedRoundOpened(address indexed maker, bytes32 indexed orderHash, address indexed opener, uint128 tip)",
  "error NotMember()",
  "error NoEvidencePath()",
  "error NotShipped()",
  "error BadCiphertext()",
  "error OfferCheckNotOpen()",
  "error WrongRouter()",
  "error QueueEmpty()",
  "error PreviousRoundOpen()",
  "error NotBefore(uint40 block)",
  "error NotQueued()",
]);

export const FACTORY_ABI = parseAbi([
  "function create(bytes32 inviteRoot, string name) returns (address book)",
  "function count() view returns (uint256)",
  "function roomAt(uint256 i) view returns (address)",
  "function MAX_NAME_LENGTH() view returns (uint256)",
  "event RoomCreated(address indexed book, address indexed creator, bytes32 inviteRoot, string name)",
]);

export const ZERO_ROOT = ("0x" + "00".repeat(32)) as Hex;

/** Base's public endpoint refuses a getLogs span over 10,000 blocks. */
const LOG_SPAN = 9_000;

// --- calldata ---------------------------------------------------------------------------

/** What `open` takes besides the order hash. Every number is a whole number. */
export type OpenParamsInput = {
  router: string;
  commitBlocks: number;
  revealBlocks: number;
  tokenIn: string;
  exclusiveBlocks: number;
  reserveBps: number;
  maxBps: number;
  bond: bigint;
  makerBond: bigint;
  offerToken: string;
  tlockRound: number;
  minOffer: bigint;
};

const hex = (v: string): Hex => v as Hex;

export const encodeOpen = (orderHash: string, p: OpenParamsInput, proof: readonly string[]): Hex =>
  encodeFunctionData({
    abi: BOOK_V2_ABI,
    functionName: "open",
    args: [
      hex(orderHash),
      {
        router: hex(p.router),
        commitBlocks: p.commitBlocks,
        revealBlocks: p.revealBlocks,
        tokenIn: hex(p.tokenIn),
        exclusiveBlocks: p.exclusiveBlocks,
        reserveBps: p.reserveBps,
        maxBps: p.maxBps,
        bond: p.bond,
        makerBond: p.makerBond,
        offerToken: hex(p.offerToken),
        tlockRound: BigInt(p.tlockRound),
        minOffer: p.minOffer,
      },
      proof.map(hex),
    ],
  });

export const encodeCommit = (
  maker: string,
  orderHash: string,
  commitment: string,
  ciphertext: string,
  proof: readonly string[],
): Hex =>
  encodeFunctionData({
    abi: BOOK_V2_ABI,
    functionName: "commit",
    args: [hex(maker), hex(orderHash), hex(commitment), hex(ciphertext), proof.map(hex)],
  });

export const encodeReveal = (maker: string, orderHash: string, bps: number, salt: string): Hex =>
  encodeFunctionData({ abi: BOOK_V2_ABI, functionName: "reveal", args: [hex(maker), hex(orderHash), bps, hex(salt)] });

export const encodeRevealFor = (maker: string, orderHash: string, bidder: string, bps: number, salt: string): Hex =>
  encodeFunctionData({
    abi: BOOK_V2_ABI,
    functionName: "revealFor",
    args: [hex(maker), hex(orderHash), hex(bidder), bps, hex(salt)],
  });

type MakerHashCall = "checkOffer" | "settle" | "claimBond" | "claimMakerBond";

export const encodeMakerHash = (fn: MakerHashCall, maker: string, orderHash: string): Hex =>
  encodeFunctionData({ abi: BOOK_V2_ABI, functionName: fn, args: [hex(maker), hex(orderHash)] });

export const encodeCommitmentFor = (bidder: string, bps: number, salt: string): Hex =>
  encodeFunctionData({ abi: BOOK_V2_ABI, functionName: "commitmentFor", args: [hex(bidder), bps, hex(salt)] });

export const encodeCreateRoom = (inviteRoot: string, name: string): Hex =>
  encodeFunctionData({ abi: FACTORY_ABI, functionName: "create", args: [hex(inviteRoot), name] });

// --- the Auction struct ---------------------------------------------------------------

/** One v2 auction as the chain holds it, with the window end derived as v1's reader does. */
export type V2Auction = {
  router: string;
  tokenIn: string;
  commitEnd: number;
  revealEnd: number;
  exclusiveBlocks: number;
  /** Derived: `revealEnd + exclusiveBlocks`, the last block the winner alone may fill in. */
  exclusiveEnd: number;
  reserveBps: number;
  maxBps: number;
  /** uint128 values as decimal strings: they can exceed Number.MAX_SAFE_INTEGER. */
  bond: string;
  makerBond: string;
  bestBidder: string | null;
  bestBps: number;
  secondBps: number;
  committedCount: number;
  filledBy: string | null;
  filled: boolean;
  settled: boolean;
  winnerForfeited: boolean;
  makerDefaulted: boolean;
  makerBondClaimed: boolean;
  offerToken: string | null;
  /** 0 is a plain commit-reveal round: no ciphertext, every bidder reveals their own. */
  tlockRound: number;
  minOffer: string;
  /** 0 when opened directly by the maker, else the 1-based place in the maker's queue. */
  queueIndex: number;
};

const ZERO_ADDR = "0x0000000000000000000000000000000000000000";
const orNull = (a: string): string | null => (a.toLowerCase() === ZERO_ADDR ? null : a);

/** `auctions(maker, orderHash)`'s return data, or null for a round never opened. */
export function decodeAuctionV2(data: string | null | undefined): V2Auction | null {
  if (!data || data === "0x") return null;
  const a = decodeFunctionResult({ abi: BOOK_V2_ABI, functionName: "auctions", data: hex(data) });
  if (a.commitEnd === 0) return null; // never opened: the struct is all zeros
  return {
    router: a.router,
    tokenIn: a.tokenIn,
    commitEnd: a.commitEnd,
    revealEnd: a.revealEnd,
    exclusiveBlocks: a.exclusiveBlocks,
    exclusiveEnd: a.revealEnd + a.exclusiveBlocks,
    reserveBps: a.reserveBps,
    maxBps: a.maxBps,
    bond: a.bond.toString(),
    makerBond: a.makerBond.toString(),
    bestBidder: orNull(a.best),
    bestBps: a.bestBps,
    secondBps: a.secondBps,
    committedCount: a.commitCount,
    filledBy: orNull(a.filledBy),
    filled: orNull(a.filledBy) !== null,
    settled: a.settled,
    winnerForfeited: a.winnerForfeited,
    makerDefaulted: a.makerDefaulted,
    makerBondClaimed: a.makerBondClaimed,
    offerToken: orNull(a.offerToken),
    tlockRound: Number(a.tlockRound),
    minOffer: a.minOffer.toString(),
    queueIndex: a.queueIndex,
  };
}

export async function readAuctionV2(
  rpc: string,
  book: string,
  maker: string,
  orderHash: string,
  at = "latest",
): Promise<V2Auction | null> {
  const data = await rpcCall(
    rpc,
    book,
    encodeFunctionData({ abi: BOOK_V2_ABI, functionName: "auctions", args: [hex(maker), hex(orderHash)] }),
    at,
  );
  return decodeAuctionV2(data);
}

export type V2OwnBid = { commitment: string; commitIdx: number; revealed: boolean; bondClaimed: boolean; committed: boolean };

export async function readBidV2(rpc: string, book: string, maker: string, orderHash: string, bidder: string): Promise<V2OwnBid> {
  const data = await rpcCall(
    rpc,
    book,
    encodeFunctionData({ abi: BOOK_V2_ABI, functionName: "bids", args: [hex(maker), hex(orderHash), hex(bidder)] }),
  );
  const b = decodeFunctionResult({ abi: BOOK_V2_ABI, functionName: "bids", data: hex(data) });
  return {
    commitment: b.commitment,
    commitIdx: b.commitIdx,
    revealed: b.revealed,
    bondClaimed: b.bondClaimed,
    committed: !/^0x0+$/.test(b.commitment),
  };
}

/** A room's immutable facts, read from the Book itself rather than trusted from a link. */
export type RoomFacts = { inviteRoot: string; isPublic: boolean; aqua: string; router: string };

export async function readRoomFacts(rpc: string, book: string): Promise<RoomFacts | null> {
  const read = async (fn: "inviteRoot" | "aqua" | "router") => {
    const data = await rpcCall(rpc, book, encodeFunctionData({ abi: BOOK_V2_ABI, functionName: fn }));
    if (!data || data === "0x") return null; // no code at that address, or not a v2 Book
    return decodeFunctionResult({ abi: BOOK_V2_ABI, functionName: fn, data: hex(data) }) as string;
  };
  const [inviteRoot, aqua, router] = await Promise.all([read("inviteRoot"), read("aqua"), read("router")]);
  if (inviteRoot === null || aqua === null || router === null) return null;
  return { inviteRoot, isPublic: /^0x0+$/.test(inviteRoot), aqua, router };
}

// --- logs ------------------------------------------------------------------------------

const TOPIC = {
  roomCreated: toEventSelector(FACTORY_ABI.find((x) => x.type === "event" && x.name === "RoomCreated")!),
  auctionOpened: toEventSelector(BOOK_V2_ABI.find((x) => x.type === "event" && x.name === "AuctionOpened")!),
} as const;

/** Scan `[from, to]` in spans the public endpoint accepts, newest span first, stopping
 *  after `maxSpans` so a page never walks a year of blocks on a visitor's connection. */
async function scan(
  rpc: string,
  address: string,
  topics: (string | null)[],
  from: number,
  to: number,
  maxSpans = 40,
): Promise<{ logs: RpcLog[]; complete: boolean; scannedFrom: number }> {
  const logs: RpcLog[] = [];
  let hi = to;
  let spans = 0;
  while (hi >= from && spans < maxSpans) {
    const lo = Math.max(from, hi - LOG_SPAN + 1);
    logs.push(...(await rpcLogs(rpc, { address, fromBlock: lo, toBlock: hi, topics })));
    hi = lo - 1;
    spans++;
  }
  return { logs, complete: hi < from, scannedFrom: hi + 1 };
}

export type ChainRoom = {
  book: string;
  creator: string;
  inviteRoot: string;
  isPublic: boolean;
  name: string;
  createdAtBlock: number;
  createdTx: string | null;
};

/**
 * Every room a factory created, from its `RoomCreated` logs: the rooms list's fallback
 * when the subgraph is off. `complete: false` means the scan stopped before the factory's
 * deploy block, and the page must say the list may be partial.
 */
export async function roomsFromFactory(
  rpc: string,
  factory: string,
  fromBlock: number | null,
): Promise<{ rooms: ChainRoom[]; head: number; complete: boolean }> {
  const head = await chainHead(rpc);
  if (head === null) throw new Error("the chain head could not be read");
  // No known floor (a fork without ?from=): one span of recent blocks, reported incomplete.
  const from = fromBlock ?? Math.max(0, head - LOG_SPAN + 1);
  const scanned = await scan(rpc, factory, [TOPIC.roomCreated], Math.max(0, from), head);
  const logs = scanned.logs;
  const complete = fromBlock !== null && scanned.complete;
  const rooms = logs.map((l) => {
    const e = decodeEventLog({ abi: FACTORY_ABI, eventName: "RoomCreated", topics: l.topics as [Hex, ...Hex[]], data: hex(l.data) });
    return {
      book: e.args.book,
      creator: e.args.creator,
      inviteRoot: e.args.inviteRoot,
      isPublic: /^0x0+$/.test(e.args.inviteRoot),
      name: e.args.name,
      createdAtBlock: Number(BigInt(l.blockNumber)),
      createdTx: l.transactionHash ?? null,
    };
  });
  rooms.sort((a, b) => a.createdAtBlock - b.createdAtBlock);
  return { rooms, head, complete };
}

/** One `AuctionOpened` in a room: both halves of the auction key, and the block it opened. */
export type OpenedRef = { maker: string; orderHash: string; openedAtBlock: number; openTx: string | null };

/** The auctions opened in a room since `fromBlock`, newest first. */
export async function auctionsOpenedIn(
  rpc: string,
  book: string,
  fromBlock: number,
  toBlock: number,
  maxSpans = 40,
): Promise<{ opened: OpenedRef[]; complete: boolean; scannedFrom: number }> {
  const { logs, complete, scannedFrom } = await scan(rpc, book, [TOPIC.auctionOpened], fromBlock, toBlock, maxSpans);
  const opened = logs.map((l) => ({
    maker: "0x" + l.topics[1].slice(26),
    orderHash: l.topics[2],
    openedAtBlock: Number(BigInt(l.blockNumber)),
    openTx: l.transactionHash ?? null,
  }));
  opened.sort((a, b) => b.openedAtBlock - a.openedAtBlock);
  return { opened, complete, scannedFrom };
}

/** One bid in a v2 round, from its logs. `ciphertext` is "0x" on a plain round. */
export type V2ChainBid = {
  bidder: string;
  commitIdx: number;
  committedAtBlock: number;
  ciphertext: string;
  bps: number | null;
  /** Who sent the reveal: the bidder, or someone who opened the timelock for them. */
  revealedBy: string | null;
  commitTx: string | null;
  revealTx: string | null;
};

export type V2RoundLogs = {
  bids: V2ChainBid[];
  makerDefault: { reason: number; observed: string; required: string; tx: string | null } | null;
  makerBondClaim: { to: string; amount: string; slashed: boolean; tx: string | null } | null;
  settleTx: string | null;
  openedBy: { opener: string; tip: string } | null;
};

/** Everything one round's logs say, over its block range. ~135 blocks: one getLogs. */
export async function roundLogsV2(
  rpc: string,
  book: string,
  orderHash: string,
  fromBlock: number,
  toBlock: number,
): Promise<V2RoundLogs> {
  const logs = await rpcLogs(rpc, { address: book, fromBlock, toBlock, topics: [null, null, orderHash] });
  const out: V2RoundLogs = { bids: [], makerDefault: null, makerBondClaim: null, settleTx: null, openedBy: null };
  const byBidder = new Map<string, V2ChainBid>();
  for (const l of logs) {
    let e;
    try {
      e = decodeEventLog({ abi: BOOK_V2_ABI, topics: l.topics as [Hex, ...Hex[]], data: hex(l.data) });
    } catch {
      continue; // an event this fragment does not carry (fills, claims): not needed here
    }
    const tx = l.transactionHash ?? null;
    switch (e.eventName) {
      case "BidCommitted": {
        const k = e.args.bidder.toLowerCase();
        if (!byBidder.has(k)) {
          byBidder.set(k, {
            bidder: e.args.bidder,
            commitIdx: e.args.commitIdx,
            committedAtBlock: Number(BigInt(l.blockNumber)),
            ciphertext: e.args.ciphertext,
            bps: null,
            revealedBy: null,
            commitTx: tx,
            revealTx: null,
          });
        }
        break;
      }
      case "BidRevealed": {
        const b = byBidder.get(e.args.bidder.toLowerCase());
        if (b) {
          b.bps = e.args.bps;
          b.revealedBy = e.args.revealedBy;
          b.revealTx = tx;
        }
        break;
      }
      case "MakerDefaulted":
        out.makerDefault = { reason: e.args.reason, observed: e.args.observed.toString(), required: e.args.required.toString(), tx };
        break;
      case "MakerBondClaimed":
        out.makerBondClaim = { to: e.args.to, amount: e.args.amount.toString(), slashed: e.args.slashed, tx };
        break;
      case "AuctionSettled":
        out.settleTx = tx;
        break;
      case "QueuedRoundOpened":
        out.openedBy = { opener: e.args.opener, tip: e.args.tip.toString() };
        break;
    }
  }
  out.bids = [...byBidder.values()].sort((a, b) => a.commitIdx - b.commitIdx);
  return out;
}

/** `MakerDefaulted.reason`, as a sentence (docs/design/v2.md §3.6). */
export function makerDefaultReason(reason: number): string {
  switch (reason) {
    case 1:
      return "the order was not shipped to Aqua, or had been docked";
    case 2:
      return "the order's declared balance on Aqua was below the promised depth";
    case 3:
      return "the maker's wallet held less than the promised depth";
    case 4:
      return "the maker's allowance to Aqua was below the promised depth";
    default:
      return `reason code ${reason}, which this page does not know`;
  }
}

export { blockRef };

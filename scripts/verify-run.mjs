#!/usr/bin/env node
// INDEPENDENT VERIFICATION OF AN AUCTION RUN, FROM THE LOGS ALONE.
//
//   node scripts/verify-run.mjs --rpc http://127.0.0.1:8545 --from 51176300
//   node scripts/verify-run.mjs --from 50965408     # mainnet, via BASE_RPC_URL or the public node
//
// WHY THIS EXISTS. Every other check in this repository verifies one implementation
// against its own intent: the Solidity tests check the Book against the spec, the JS tests
// check recommendReserve against a table, matchstick checks the mapping against fixtures.
// None of them catches the failure this project is most exposed to, which is THREE
// IMPLEMENTATIONS OF ONE RULE DRIFTING APART. The clearing rule lives in
// GlasshouseBook.sol:229, is transliterated in subgraph/src/helpers.ts, and is
// transliterated AGAIN in web/lib/reserve-window.ts -- whose own header calls that out as a
// live risk. A judge reading a receipt is reading the third copy.
//
// So this reads what the contract actually emitted, re-derives the outcome from the raw
// reveals WITHOUT consulting any of the three, and then asks whether each of them agrees.
// A disagreement is reported as a disagreement -- the same rule the page follows for
// settlementMatchesDerivation, applied to the toolchain rather than to one auction.
//
// It reads logs and nothing else: no key, no wallet, no write. Safe against mainnet. The
// point of running it against a fork first is that a rehearsal you cannot verify is not a
// rehearsal.

import { readFileSync, writeFileSync } from "node:fs";
import { pathToFileURL } from "node:url";
import {
  concat,
  createPublicClient,
  decodeFunctionData,
  encodePacked,
  http,
  keccak256,
  parseEventLogs,
} from "viem";
import { base } from "viem/chains";

const argv = process.argv.slice(2);
const arg = (name, fallback) => {
  const i = argv.indexOf("--" + name);
  return i >= 0 && argv[i + 1] ? argv[i + 1] : fallback;
};
// Every value of a flag that may repeat. `--book` does: the legacy v1 Book beside a
// factory's rooms, or several rooms named by hand.
const args = (name) => argv.flatMap((v, i) => (v === "--" + name && argv[i + 1] ? [argv[i + 1]] : []));

const DEPLOYMENTS = JSON.parse(
  readFileSync(new URL("../config/deployments.json", import.meta.url), "utf8"),
).base;
const V1_BOOK = DEPLOYMENTS.v1.book;

const RPC = arg("rpc", process.env.BASE_RPC_URL ?? "https://mainnet.base.org");
// WHICH BOOKS. `--factory` discovers every room from the factory's RoomCreated logs (v2.md
// 8.2); `--book` adds a Book by hand and may repeat, which is how the legacy v1 Book joins a
// factory's rooms. With neither, the default is the v1 Book alone, exactly as before rooms
// existed, so `verify-run.mjs --from 50965408` still verifies what it always verified.
const FACTORY = arg("factory", null);
const BOOKS = args("book").length > 0 ? args("book") : FACTORY ? [] : [V1_BOOK];
const BOOK = BOOKS[0] ?? null;
const FROM = BigInt(arg("from", "50965408"));
const TO = arg("to", null);
const OUT = arg("out", null);
// --emit writes the result where the SITE can read it, which is the whole point of having
// it. A judge will not open a terminal, and this script is the strongest evidence the
// project has; leaving it behind a CLI meant the evidence existed and nobody saw it.
const EMIT = argv.includes("--emit");
const CHUNK = 9_000n;

const loadAbi = (name) =>
  JSON.parse(readFileSync(new URL(`../subgraph/abis/${name}.json`, import.meta.url), "utf8"));
// TWO BOOK ABIS, DECODED BY ADDRESS. Six of the v2 events share a name with a v1 event and
// differ in signature, so the topic0 differs and a v1 ABI silently drops them. Each Book's
// logs are decoded with its own version's ABI, never with a union of both.
const bookAbi = loadAbi("GlasshouseBook");
const bookV2Abi = loadAbi("GlasshouseBookV2");
const factoryAbi = loadAbi("GlasshouseBookFactory");

/**
 * The subgraph's Auction id for a (book, maker, orderHash): Book ++ keccak256(maker ++
 * orderHash), lowercase hex. The same construction as `auctionId` in
 * subgraph/src/helpers.ts; the last 32 bytes are the Book's own key().
 */
export function auctionId(book, maker, orderHash) {
  return concat([book, keccak256(encodePacked(["address", "bytes32"], [maker, orderHash]))]).toLowerCase();
}

const ZERO = "0x0000000000000000000000000000000000000000";

// THREE OUTCOMES, NOT TWO.
//
// `ok: null` means the check did not run because there was nothing for it to run on -- no
// settlement to replay, no bond to account for, no row in the window. That is NOT a pass,
// and reporting it as one is how "6 of 8 passed" gets said about a chain that has never
// produced a reveal. A vacuous check is the most flattering possible result and the least
// informative, so it is printed as `n/a` with the reason it was vacuous, and it is counted
// separately in the summary.
const results = [];
const check = (name, ok, detail) => {
  results.push({ name, ok, detail });
  const tag = ok === null ? "n/a " : ok ? "pass" : "FAIL";
  console.log("  " + tag + "  " + name + "\n        " + detail);
};

// ---------------------------------------------------------------------------------
// 1. Read the logs.
// ---------------------------------------------------------------------------------

// The chunk size is NEGOTIATED, not assumed.
//
// Public RPC log caps move without notice: mainnet.base.org allowed a 10,000 block range
// when scripts/make-snapshot.mjs was written and allows 2,000 today, which is enough to
// break a hard-coded scan with an error that names the new cap and nothing else. So the
// cap is parsed out of that error and the chunk retried at it, once per shrink. An
// archive endpoint that allows more is still used at the larger size.
//
// ROOMS. With a factory, the scan runs twice: once over the factory for RoomCreated, then
// once over every Book at the same time (eth_getLogs takes an address list). Each Book's
// logs are then decoded with its own version's ABI and the two streams merged back into
// chain order, so `decoded` reads exactly as one Book's did: in (block, logIndex) order,
// each event carrying the `address` it came from and a `bookVersion` of "v1" or "v2".
//
// The return value keeps its shape, { head, decoded }, and adds `books` (address and
// version of each Book scanned) and `rooms` (each RoomCreated, oldest first). Options
// override the command line, so a caller other than the CLI can name its own Books.
export function makeClient(rpc = RPC) {
  return createPublicClient({ chain: base, transport: http(rpc, { retryCount: 3, retryDelay: 800 }) });
}

export async function readLogs(opts = {}) {
  const client = opts.client ?? makeClient(opts.rpc ?? RPC);
  const from = BigInt(opts.from ?? FROM);
  const toOpt = opts.to !== undefined ? opts.to : TO;
  const factory = opts.factory !== undefined ? opts.factory : FACTORY;
  const named = opts.books ?? BOOKS;
  const head = toOpt ? BigInt(toOpt) : await client.getBlockNumber();
  let chunk = CHUNK;

  async function scan(address) {
    const logs = [];
    for (let lo = from; lo <= head; ) {
      const hi = lo + chunk > head ? head : lo + chunk;
      try {
        logs.push(...(await client.getLogs({ address, fromBlock: lo, toBlock: hi })));
        lo = hi + 1n;
      } catch (e) {
        // "eth_getLogs is limited to a 2,000 range" and its several phrasings.
        const m = /limited to (?:a )?([\d,_]+)\s*(?:block\s*)?range/i.exec(String(e?.message ?? e));
        const allowed = m ? BigInt(m[1].replace(/[,_]/g, "")) : null;
        const next = allowed && allowed > 0n ? allowed : chunk / 2n;
        if (next >= chunk || next < 1n) throw e;
        console.log("  note   the endpoint caps eth_getLogs at " + next + " blocks; rescanning at that size");
        chunk = next;
      }
    }
    return logs;
  }

  let rooms = [];
  if (factory) {
    rooms = parseEventLogs({ abi: factoryAbi, eventName: "RoomCreated", logs: await scan(factory) }).map((e) => ({
      book: e.args.book.toLowerCase(),
      creator: e.args.creator.toLowerCase(),
      inviteRoot: e.args.inviteRoot.toLowerCase(),
      name: e.args.name,
      createdAtBlock: Number(e.blockNumber),
      tx: e.transactionHash,
    }));
  }

  const books = [];
  const seen = new Set();
  for (const r of rooms) {
    if (seen.has(r.book)) continue;
    seen.add(r.book);
    books.push({ address: r.book, version: "v2", name: r.name });
  }
  for (const b of named) {
    const address = b.toLowerCase();
    if (seen.has(address)) continue;
    seen.add(address);
    books.push({ address, version: await bookVersion(client, address), name: null });
  }
  if (books.length === 0) return { head, decoded: [], books, rooms };

  const logs = await scan(books.map((b) => b.address));
  const decoded = [];
  for (const b of books) {
    const own = logs.filter((l) => l.address.toLowerCase() === b.address);
    for (const ev of parseEventLogs({ abi: b.version === "v2" ? bookV2Abi : bookAbi, logs: own })) {
      decoded.push({ ...ev, bookVersion: b.version });
    }
  }
  decoded.sort((x, y) =>
    x.blockNumber === y.blockNumber ? x.logIndex - y.logIndex : x.blockNumber < y.blockNumber ? -1 : 1,
  );
  return { head, decoded, books, rooms };
}

// A Book named by hand is v1 if it is the deployed v1 Book, otherwise whichever ABI it
// answers: only a v2 Book has inviteRoot(). Asked of the chain, not assumed from the flag.
async function bookVersion(client, address) {
  if (address === V1_BOOK.toLowerCase()) return "v1";
  try {
    await client.readContract({ address, abi: bookV2Abi, functionName: "inviteRoot" });
    return "v2";
  } catch {
    return "v1";
  }
}

// ---------------------------------------------------------------------------------
// 2. Rebuild each auction, and INDEPENDENTLY re-derive its outcome.
//
// The top-2 walk below is the contract's own rule (GlasshouseBook.sol reveal()) applied to
// the reveals in log order. It is written out here rather than imported on purpose: a
// replay that imports the implementation it is checking is not independent.
// ---------------------------------------------------------------------------------

// KEYED BY BOOK. The same shipped order can be auctioned once per room (v2.md 6.2), so
// (maker, orderHash) alone would merge two rooms' auctions into one record and replay a
// winner from both rooms' reveals. Every record carries `book`, and `id` is
// book-maker-orderHash. An event with no `address` (a hand-built fixture) lands under
// book "" rather than being dropped.
//
// v2 FIELDS are null on a v1 record, except where the v1 Book's own behaviour gives the
// true value: a v1 reveal was always sent by the bidder, and a v1 unrevealed bond always
// went to the maker. That is the same reading the subgraph's v1 wrappers take
// (subgraph-design-v2.md 5.1).
//
// Events that name a maker's queue rather than an auction (RoundsEnqueued,
// QueuedRoundWithdrawn) are not auctions and are skipped here; rebuildQueues() reads them.
const QUEUE_ONLY = new Set(["RoundsEnqueued", "QueuedRoundWithdrawn"]);

export function rebuild(decoded) {
  const auctions = new Map();
  const get = (book, maker, orderHash) => {
    const k = book + "-" + maker.toLowerCase() + "-" + orderHash.toLowerCase();
    if (!auctions.has(k)) {
      auctions.set(k, {
        id: k,
        book,
        version: null,
        maker: maker.toLowerCase(),
        orderHash: orderHash.toLowerCase(),
        openedAtBlock: null,
        openedAtLogIndex: null,
        commitEnd: null,
        revealEnd: null,
        exclusiveBlocks: null,
        reserveBps: null,
        maxBps: null,
        bond: null,
        commits: [],
        reveals: [],
        filled: false,
        filledBy: null,
        settled: false,
        settledWinner: null,
        settledClearingBps: null,
        winnerForfeited: null,
        bondsReturned: 0,
        forfeitClaimed: false,
        unrevealedForfeited: 0,
        // --- v2 (null on a v1 record) ---
        makerBond: null,
        offerToken: null,
        minOffer: null,
        tlockRound: null,
        openedBy: null, // QueuedRoundOpened.opener for a queued round, else the maker
        openTip: null, // the tip paid to openedBy; null when opened directly
        queued: false,
        makerDefault: null, // { reason, observed, required, at }
        settledMakerDefaulted: null, // as AuctionSettled emitted it
        settledAtBlock: null,
        settledAtLogIndex: null,
        makerBondClaim: null, // { to, amount, slashed, at }
        forfeitClaims: [], // { bidder (null on v1: its event has none), amount, at }
        unrevealedForfeits: [], // { bidder, amount, recipient, at }
      });
    }
    return auctions.get(k);
  };

  const low = (x) => String(x).toLowerCase();
  for (const ev of decoded) {
    if (!ev.args || !ev.args.maker || !ev.args.orderHash) continue;
    if (QUEUE_ONLY.has(ev.eventName)) continue;
    const book = ev.address ? low(ev.address) : "";
    const a = get(book, ev.args.maker, ev.args.orderHash);
    const at = Number(ev.blockNumber);
    const logIndex = ev.logIndex === undefined || ev.logIndex === null ? null : Number(ev.logIndex);
    switch (ev.eventName) {
      case "AuctionOpened": {
        const v2 = "makerBond" in ev.args;
        a.version = ev.bookVersion ?? (v2 ? "v2" : "v1");
        a.openedAtBlock = at;
        a.openedAtLogIndex = logIndex;
        a.commitEnd = Number(ev.args.commitEnd);
        a.revealEnd = Number(ev.args.revealEnd);
        a.exclusiveBlocks = Number(ev.args.exclusiveBlocks);
        a.reserveBps = Number(ev.args.reserveBps);
        a.maxBps = Number(ev.args.maxBps);
        a.bond = ev.args.bond.toString();
        if (v2) {
          a.makerBond = ev.args.makerBond.toString();
          a.offerToken = low(ev.args.offerToken);
          a.minOffer = ev.args.minOffer.toString();
          a.tlockRound = ev.args.tlockRound.toString();
          a.openedBy = a.maker;
        }
        break;
      }
      case "QueuedRoundOpened":
        // Emitted straight after the AuctionOpened it belongs to, in the same call.
        a.queued = true;
        a.openedBy = low(ev.args.opener);
        a.openTip = ev.args.tip.toString();
        break;
      case "BidCommitted":
        a.commits.push({
          bidder: ev.args.bidder.toLowerCase(),
          commitIdx: Number(ev.args.commitIdx),
          at,
          // Byte length of the timelock ciphertext; null on v1, whose event has none.
          ciphertextBytes: "ciphertext" in ev.args ? (ev.args.ciphertext.length - 2) / 2 : null,
        });
        break;
      case "BidRevealed": {
        const bidder = ev.args.bidder.toLowerCase();
        a.reveals.push({
          bidder,
          bps: Number(ev.args.bps),
          at,
          revealedBy: "revealedBy" in ev.args ? low(ev.args.revealedBy) : bidder,
        });
        break;
      }
      case "AuctionFilled":
        a.filled = true;
        a.filledBy = ev.args.taker.toLowerCase();
        break;
      case "MakerDefaulted":
        a.makerDefault = {
          reason: Number(ev.args.reason),
          observed: ev.args.observed.toString(),
          required: ev.args.required.toString(),
          at,
        };
        break;
      case "AuctionSettled":
        a.settled = true;
        a.settledAtBlock = at;
        a.settledAtLogIndex = logIndex;
        a.settledWinner = ev.args.winner.toLowerCase();
        a.settledClearingBps = Number(ev.args.clearingBps);
        a.winnerForfeited = Boolean(ev.args.winnerForfeited);
        if ("makerDefaulted" in ev.args) a.settledMakerDefaulted = Boolean(ev.args.makerDefaulted);
        break;
      case "BondClaimed":
        a.bondsReturned++;
        break;
      case "ForfeitClaimed":
        a.forfeitClaimed = true;
        a.forfeitClaims.push({
          bidder: "bidder" in ev.args ? low(ev.args.bidder) : null,
          amount: ev.args.amount.toString(),
          at,
        });
        break;
      case "UnrevealedForfeited":
        a.unrevealedForfeited++;
        a.unrevealedForfeits.push({
          bidder: low(ev.args.bidder),
          amount: ev.args.amount.toString(),
          recipient: "recipient" in ev.args ? low(ev.args.recipient) : a.maker,
          at,
        });
        break;
      case "MakerBondClaimed":
        a.makerBondClaim = {
          to: low(ev.args.to),
          amount: ev.args.amount.toString(),
          slashed: Boolean(ev.args.slashed),
          at,
        };
        break;
    }
  }

  for (const a of auctions.values()) {
    // THE TIE-BREAK IS PART OF THE RULE, and leaving it out is how a replay produces a
    // different winner from the contract without producing a different price.
    // GlasshouseBook.sol:199 leads with `bps > a.bestBps || (bps == a.bestBps && b.commitIdx
    // < a.bestCommitIdx)` -- on an exact tie the EARLIER COMMIT wins, and commit order is
    // not reveal order, so walking the reveals with a strict `>` silently awards the tie to
    // whoever revealed first. secondBps comes out the same either way, so the symptom is a
    // wrong winner on a correct clearing price: a false REPLAY failure on a sound
    // settlement. subgraph/src/book.ts:327-331 gets this right; this now does too.
    const commitIdxOf = new Map(a.commits.map((c) => [c.bidder, c.commitIdx]));
    let best = null;
    let bestBps = 0;
    let bestCommitIdx = Infinity;
    let secondBps = 0;
    for (const r of a.reveals) {
      const idx = commitIdxOf.get(r.bidder) ?? Infinity;
      if (best === null || r.bps > bestBps || (r.bps === bestBps && idx < bestCommitIdx)) {
        if (best !== null) secondBps = bestBps;
        best = r.bidder;
        bestBps = r.bps;
        bestCommitIdx = idx;
      } else if (r.bps > secondBps) {
        secondBps = r.bps;
      }
    }
    const hasWinner = best !== null;
    const clearingBps = hasWinner ? Math.max(secondBps, a.reserveBps ?? 0) : 0;
    const winnerMarginBps = hasWinner ? bestBps - clearingBps : 0;
    const competition = a.reveals.length === 0 ? "NONE" : a.reveals.length === 1 ? "SOLE" : "CONTESTED";
    a.derived = {
      bestBidder: best,
      bestBps: hasWinner ? bestBps : 0,
      secondBps: hasWinner ? secondBps : 0,
      clearingBps,
      winnerMarginBps,
      competition,
      thin: competition === "SOLE" || (competition === "CONTESTED" && winnerMarginBps > clearingBps),
      revealedCount: a.reveals.length,
      committedCount: a.commits.length,
    };
  }
  return [...auctions.values()];
}

// ---------------------------------------------------------------------------------
// 2b. Rebuild each maker's queue (v2 rooms only).
//
// QueuedRoundOpened does not say WHICH entry it opened, so the index is recovered by
// replaying the contract's own rule, GlasshouseBookV2._nextQueued: the first entry at or
// after the head that is neither opened nor withdrawn; the head then moves past it. The
// subgraph replays the same rule (subgraph-design-v2.md 5.4), and main() compares the
// result with the queueIndex the Book stored on the auction, which is the chain's answer.
//
// A queue whose first RoundsEnqueued in range does not start at index 0 began before the
// scan, and the replay cannot know its earlier entries: it is marked `partial` and its
// replayed indices are not trusted.
// ---------------------------------------------------------------------------------

export function rebuildQueues(decoded) {
  const queues = new Map();
  const get = (book, maker) => {
    const k = book + "-" + maker;
    if (!queues.has(k)) {
      queues.set(k, { book, maker, entries: new Map(), opens: [], partial: false, head: 0, problems: [] });
    }
    return queues.get(k);
  };
  for (const ev of decoded) {
    if (!ev.args || !ev.args.maker) continue;
    const book = ev.address ? String(ev.address).toLowerCase() : "";
    const maker = String(ev.args.maker).toLowerCase();
    const at = Number(ev.blockNumber);
    const logIndex = ev.logIndex === undefined || ev.logIndex === null ? null : Number(ev.logIndex);
    if (ev.eventName === "RoundsEnqueued") {
      const q = get(book, maker);
      const fromIndex = Number(ev.args.fromIndex);
      if (q.entries.size === 0 && fromIndex > 0) {
        q.partial = true;
        q.head = fromIndex;
      } else if (q.entries.size > 0 && fromIndex !== Math.max(...q.entries.keys()) + 1) {
        q.problems.push("RoundsEnqueued fromIndex " + fromIndex + " does not follow the entries already seen");
      }
      for (let i = 0; i < Number(ev.args.count); i++) {
        q.entries.set(fromIndex + i, {
          index: fromIndex + i,
          status: "QUEUED",
          enqueuedAt: at,
          enqueuedTx: ev.transactionHash ?? null,
          fromIndex,
          orderHash: null,
        });
      }
    } else if (ev.eventName === "QueuedRoundWithdrawn") {
      const q = get(book, maker);
      const e = q.entries.get(Number(ev.args.index));
      if (e) {
        e.status = "WITHDRAWN";
        e.orderHash = String(ev.args.orderHash).toLowerCase();
      }
    } else if (ev.eventName === "QueuedRoundOpened") {
      const q = get(book, maker);
      let i = q.head;
      while (q.entries.has(i) && q.entries.get(i).status !== "QUEUED") i++;
      const e = q.entries.get(i);
      let index = null;
      if (e) {
        e.status = "OPENED";
        e.orderHash = String(ev.args.orderHash).toLowerCase();
        index = i;
        q.head = i + 1;
      } else if (!q.partial) {
        q.problems.push("QueuedRoundOpened for " + String(ev.args.orderHash).slice(0, 10) + "… with no queued entry left");
      }
      q.opens.push({
        index: q.partial ? null : index,
        orderHash: String(ev.args.orderHash).toLowerCase(),
        opener: String(ev.args.opener).toLowerCase(),
        tip: ev.args.tip.toString(),
        at,
        logIndex,
      });
    }
  }
  return [...queues.values()];
}

// ---------------------------------------------------------------------------------
// 2c. The v2 checks, as pure functions of the rebuilt records and of facts main() read
// from the chain, so the tests can drive them with recorded or synthetic logs.
// Each returns { ok, detail } under the same three-valued rule as every other check.
// ---------------------------------------------------------------------------------

const short10 = (h) => String(h).slice(0, 10) + "…";
const isZero = (x) => !x || /^0x0*$/.test(x);
const before = (b1, i1, b2, i2) => b1 < b2 || (b1 === b2 && (i1 ?? -1) < (i2 ?? -1));

/**
 * ROOMS: every RoomCreated Book has code, and its inviteRoot() is the root the event
 * announced. `facts` = { code: Map(book -> bool), inviteRoot: Map(book -> bytes32|null),
 * count: factory.count() or null }.
 */
export function checkRooms(rooms, facts) {
  if (rooms.length === 0) {
    return { ok: null, detail: "n/a: the factory emitted no RoomCreated in this range, so there is no room to check." };
  }
  const bad = [];
  for (const r of rooms) {
    if (!facts.code.get(r.book)) bad.push(short10(r.book) + " has no code");
    const root = facts.inviteRoot.get(r.book);
    if (root === null || root === undefined) bad.push(short10(r.book) + " did not answer inviteRoot()");
    else if (root.toLowerCase() !== r.inviteRoot) {
      bad.push(short10(r.book) + " inviteRoot() " + short10(root) + " but RoomCreated said " + short10(r.inviteRoot));
    }
  }
  // A range that starts after the factory's first room would verify only some rooms; that
  // is said as a failure, because a pass would claim rooms nobody looked at.
  if (facts.count !== null && facts.count !== undefined && facts.count !== rooms.length) {
    bad.push(
      "the factory reports " + facts.count + " room(s) but " + rooms.length +
        " RoomCreated are in this range; start --from at the factory's deploy block",
    );
  }
  const names = rooms.map((r) => short10(r.book) + " \"" + r.name + "\" root " + (isZero(r.inviteRoot) ? "0 (public)" : short10(r.inviteRoot)));
  return bad.length === 0
    ? { ok: true, detail: rooms.length + " room(s) from RoomCreated, each with code and an inviteRoot() equal to the event's: " + names.join("; ") + "." }
    : { ok: false, detail: bad.join("; ") };
}

/**
 * REVEALED_BY: a reveal sent by someone other than the bidder must be on a timelocked
 * round whose commit carried a ciphertext. The salt is in no event, so the commitment
 * cannot be re-derived here: this is the weaker check the chain allows, and says so.
 */
export function checkRevealedBy(auctions) {
  const third = [];
  const bad = [];
  for (const a of auctions) {
    if (a.version !== "v2") continue;
    for (const r of a.reveals) {
      if (r.revealedBy === r.bidder) continue;
      third.push(r);
      const commit = a.commits.find((c) => c.bidder === r.bidder);
      if (a.tlockRound === null || a.tlockRound === "0") {
        bad.push(short10(a.orderHash) + " " + short10(r.bidder) + " revealed by " + short10(r.revealedBy) + " on a round with tlockRound 0");
      } else if (!commit || !commit.ciphertextBytes) {
        bad.push(short10(a.orderHash) + " " + short10(r.bidder) + " revealed by " + short10(r.revealedBy) + " but its commit carried no ciphertext");
      }
    }
  }
  if (third.length === 0) {
    return { ok: null, detail: "n/a: every reveal in this range was sent by its own bidder, so revealFor was not exercised." };
  }
  return bad.length === 0
    ? {
        ok: true,
        detail:
          third.length + " reveal(s) were sent by someone other than the bidder, each on a timelocked round whose " +
          "commit carried a ciphertext. The weaker check the chain allows: the salt is in no event, so the " +
          "commitment is not re-derived here; the contract accepted the reveal, and the bid was sealed with a timelock.",
      }
    : { ok: false, detail: bad.join("; ") };
}

/**
 * MAKER_BOND: on every v2 round, settle's makerDefaulted equals "a MakerDefaulted was
 * emitted"; a default lies inside the winner's window, on a bonded round with a winner; the
 * maker bond goes to the winner (slashed) iff the maker defaulted, else to the maker, for
 * the full amount; a slash never sits beside a ForfeitClaimed or winnerForfeited; and every
 * UnrevealedForfeited pays the winner when the maker defaulted (D-v2-3) and burns the bond
 * otherwise. Never the maker: a maker who collected it would get its withheld shills back.
 */
const BURN = "0x000000000000000000000000000000000000dead";

export function checkMakerBond(auctions) {
  const v2 = auctions.filter((a) => a.version === "v2");
  const bonded = v2.filter((a) => a.makerBond !== null && a.makerBond !== "0");
  const withForfeits = v2.filter((a) => a.unrevealedForfeits.length > 0);
  if (bonded.length === 0 && withForfeits.length === 0) {
    return { ok: null, detail: "n/a: no v2 round in this range has a maker bond or an unrevealed forfeit, so there is nothing to route." };
  }
  const bad = [];
  let returned = 0;
  let slashed = 0;
  let held = 0;
  let defaults = 0;
  for (const a of v2) {
    const id = short10(a.orderHash);
    const defaulted = a.makerDefault !== null;
    if (defaulted) defaults++;
    if (a.settled && a.settledMakerDefaulted !== defaulted) {
      bad.push(id + " settle emitted makerDefaulted " + a.settledMakerDefaulted + " but " + (defaulted ? "a" : "no") + " MakerDefaulted was emitted");
    }
    if (defaulted) {
      if (a.makerBond === "0") bad.push(id + " MakerDefaulted on a round with no maker bond");
      const lo = a.revealEnd;
      const hi = a.revealEnd + a.exclusiveBlocks;
      if (!(a.makerDefault.at > lo && a.makerDefault.at <= hi)) {
        bad.push(id + " MakerDefaulted at block " + a.makerDefault.at + ", outside the window " + (lo + 1) + ".." + hi);
      }
      if (a.derived.bestBidder === null) bad.push(id + " MakerDefaulted on a round with no winner");
      if (a.winnerForfeited) bad.push(id + " winnerForfeited and makerDefaulted both set");
      if (a.forfeitClaims.length > 0) bad.push(id + " a ForfeitClaimed beside a maker default");
    }
    const winner = a.settledWinner && !isZero(a.settledWinner) ? a.settledWinner : a.derived.bestBidder;
    if (a.makerBondClaim) {
      const c = a.makerBondClaim;
      const want = defaulted ? winner : a.maker;
      if (c.slashed !== defaulted) bad.push(id + " MakerBondClaimed slashed " + c.slashed + " but makerDefaulted " + defaulted);
      if (c.to !== want) bad.push(id + " maker bond went to " + short10(c.to) + ", should go to " + short10(want));
      if (c.amount !== a.makerBond) bad.push(id + " maker bond claimed " + c.amount + " of " + a.makerBond);
      if (c.slashed) slashed++;
      else returned++;
    } else if (a.makerBond !== null && a.makerBond !== "0") {
      held++;
    }
    for (const f of a.unrevealedForfeits) {
      const want = defaulted ? winner : BURN;
      if (f.recipient !== want) {
        bad.push(
          id + " unrevealed bond of " + short10(f.bidder) + " went to " + short10(f.recipient) +
            ", should go to " + (defaulted ? "the winner " + short10(want) + " (D-v2-3)" : "the burn address " + short10(want)),
        );
      }
    }
  }
  const forfeits = withForfeits.reduce((n, a) => n + a.unrevealedForfeits.length, 0);
  return bad.length === 0
    ? {
        ok: true,
        detail:
          bonded.length + " bonded round(s): " + defaults + " maker default(s), " + slashed + " bond(s) slashed to the winner, " +
          returned + " returned to the maker, " + held + " still held. Each default sits inside the winner's window and matches " +
          "settle's flag, and no slash sits beside a winner forfeit. " + forfeits + " unrevealed forfeit(s), each burned, " +
          "or paid to the winner where the maker defaulted (D-v2-3).",
      }
    : { ok: false, detail: bad.join("; ") };
}

/**
 * QUEUE: every QueuedRoundOpened is at or after its entry's notBefore, opens the order the
 * maker enqueued at that index, comes after the previous queued round of the same maker
 * settled, and matches the queueIndex the Book stored. `facts` = { entry: Map(book-maker-index
 * -> { notBefore, orderHash } | null), storedIndex: Map(book-maker-orderHash -> 1-based) }.
 */
export function checkQueue(queues, auctions, facts) {
  const opens = queues.flatMap((q) => q.opens.map((o) => ({ q, o })));
  if (opens.length === 0) {
    return { ok: null, detail: "n/a: no queued round was opened in this range, so openNext was not exercised." };
  }
  const byKey = new Map(auctions.map((a) => [a.book + "-" + a.maker + "-" + a.orderHash, a]));
  const bad = [];
  const unknown = [];
  let checked = 0;
  for (const q of queues) {
    q.problems.forEach((p) => bad.push(short10(q.book) + " " + p));
    let prev = null;
    for (const o of q.opens) {
      const id = short10(o.orderHash);
      const stored = facts.storedIndex.get(q.book + "-" + q.maker + "-" + o.orderHash);
      const index = stored !== undefined && stored !== null ? stored - 1 : o.index;
      if (o.index !== null && stored !== undefined && stored !== null && stored - 1 !== o.index) {
        bad.push(id + " replayed as queueIndex " + (o.index + 1) + " but the Book stored queueIndex " + stored);
      }
      const entry = index === null ? null : facts.entry.get(q.book + "-" + q.maker + "-" + index);
      if (!entry) {
        unknown.push(id + " (entry " + (index ?? "?") + " not readable)");
      } else {
        checked++;
        if (o.at < entry.notBefore) bad.push(id + " opened at block " + o.at + ", before its notBefore " + entry.notBefore);
        if (entry.orderHash && entry.orderHash !== o.orderHash) {
          bad.push(id + " opened at entry " + index + ", which the maker enqueued for " + short10(entry.orderHash));
        }
      }
      if (prev) {
        const p = byKey.get(q.book + "-" + q.maker + "-" + prev.orderHash);
        if (!p || !p.settled || !before(p.settledAtBlock, p.settledAtLogIndex, o.at, o.logIndex)) {
          bad.push(id + " opened at block " + o.at + " before the previous queued round " + short10(prev.orderHash) + " settled");
        }
      }
      prev = o;
    }
  }
  if (bad.length > 0) return { ok: false, detail: bad.join("; ") };
  if (checked === 0) {
    return { ok: null, detail: "n/a: " + opens.length + " queued opening(s), but no entry's notBefore was readable: " + unknown.join("; ") };
  }
  return {
    ok: true,
    detail:
      opens.length + " queued opening(s) across " + queues.filter((q) => q.opens.length).length + " queue(s): each at or after " +
      "its entry's notBefore, for the order enqueued at that index, after the previous queued round settled, and at the " +
      "queueIndex the Book stored." + (unknown.length ? " Not readable: " + unknown.join("; ") + "." : ""),
  };
}

// The chain facts the v2 checks need beyond the logs, read at `head` so the answer is as
// of the same block as the scan. Every read is a view; nothing is sent.
async function runV2Checks(client, { head, decoded, books, rooms, auctions }) {
  const out = [];
  const at = { blockNumber: head };

  // ROOMS
  if (FACTORY) {
    const code = new Map();
    const inviteRoot = new Map();
    for (const r of rooms) {
      const c = await client.getCode({ address: r.book, ...at }).catch(() => null);
      code.set(r.book, Boolean(c && c !== "0x"));
      inviteRoot.set(
        r.book,
        await client.readContract({ address: r.book, abi: bookV2Abi, functionName: "inviteRoot", ...at }).catch(() => null),
      );
    }
    const count = await client
      .readContract({ address: FACTORY, abi: factoryAbi, functionName: "count", ...at })
      .then(Number)
      .catch(() => null);
    out.push(["ROOMS", checkRooms(rooms, { code, inviteRoot, count })]);
  } else {
    out.push(["ROOMS", { ok: null, detail: "n/a: no --factory given, so there is no RoomCreated to check a Book against." }]);
  }

  const v2Books = new Set(books.filter((b) => b.version === "v2").map((b) => b.address));
  const v2Auctions = auctions.filter((a) => v2Books.has(a.book));
  out.push(["REVEALED_BY", checkRevealedBy(v2Auctions)]);
  out.push(["MAKER_BOND", checkMakerBond(v2Auctions)]);

  // QUEUE. notBefore is not in any event. It is read from the enqueue call itself when the
  // maker called the Book directly, and otherwise from queued(maker, index) at the end of
  // the enqueue block; an entry enqueued and opened in one block reads back as zeros there,
  // and is reported as not readable rather than guessed.
  const queues = rebuildQueues(decoded.filter((e) => v2Books.has(String(e.address).toLowerCase())));
  const storedIndex = new Map();
  const entry = new Map();
  const txCache = new Map();
  for (const q of queues) {
    for (const o of q.opens) {
      const a = await client
        .readContract({ address: q.book, abi: bookV2Abi, functionName: "auctions", args: [q.maker, o.orderHash], ...at })
        .catch(() => null);
      const stored = a ? Number(a.queueIndex) : null;
      storedIndex.set(q.book + "-" + q.maker + "-" + o.orderHash, stored);
      const index = stored ? stored - 1 : o.index;
      if (index === null) continue;
      const e = q.entries.get(index);
      let fact = null;
      if (e && e.enqueuedTx) {
        if (!txCache.has(e.enqueuedTx)) txCache.set(e.enqueuedTx, await client.getTransaction({ hash: e.enqueuedTx }).catch(() => null));
        const tx = txCache.get(e.enqueuedTx);
        if (tx && tx.to && tx.to.toLowerCase() === q.book && tx.from.toLowerCase() === q.maker) {
          try {
            const call = decodeFunctionData({ abi: bookV2Abi, data: tx.input });
            const r = call.functionName === "enqueue" ? call.args[0][index - e.fromIndex] : null;
            if (r) fact = { notBefore: Number(r.notBefore), orderHash: r.orderHash.toLowerCase(), from: "calldata" };
          } catch {
            /* not a direct enqueue call; fall through to the view */
          }
        }
      }
      if (!fact && e) {
        const r = await client
          .readContract({ address: q.book, abi: bookV2Abi, functionName: "queued", args: [q.maker, BigInt(index)], blockNumber: BigInt(e.enqueuedAt) })
          .catch(() => null);
        if (r && Number(r.params.commitBlocks) !== 0) {
          fact = { notBefore: Number(r.notBefore), orderHash: r.orderHash.toLowerCase(), from: "view" };
        }
      }
      entry.set(q.book + "-" + q.maker + "-" + index, fact);
    }
  }
  out.push(["QUEUE", checkQueue(queues, v2Auctions, { entry, storedIndex })]);
  return out;
}

// ---------------------------------------------------------------------------------
// 3. The checks.
// ---------------------------------------------------------------------------------

async function main() {
  console.log("\n  verify-run\n  " + "-".repeat(70));
  console.log("  rpc    " + RPC);
  if (FACTORY) console.log("  factory " + FACTORY);
  for (const b of BOOKS) console.log("  book   " + b);

  const client = makeClient(RPC);
  const { head, decoded, books, rooms } = await readLogs({ client });
  for (const r of rooms) console.log("  room   " + r.book + '  "' + r.name + '" (RoomCreated at ' + r.createdAtBlock + ")");
  const auctions = rebuild(decoded);
  // The v2 checks run when a v2 Book is in scope, and are left out entirely otherwise, so a
  // v1-only run prints exactly the checks it printed before rooms existed.
  const anyV2 = books.some((b) => b.version === "v2");
  console.log("  range  " + FROM + " .. " + head);
  console.log("  found  " + decoded.length + " log(s), " + auctions.length + " auction(s)\n");

  if (auctions.length === 0 && rooms.length === 0) {
    console.log("  nothing to verify in this range.\n");
    return;
  }

  // --- LIFECYCLE ------------------------------------------------------------------
  const complete = auctions.filter(
    (a) => a.openedAtBlock !== null && a.commits.length > 0 && a.reveals.length > 0 && a.settled,
  );
  const totals =
    auctions.length +
    " opened, " +
    auctions.reduce((n, a) => n + a.commits.length, 0) +
    " commits, " +
    auctions.reduce((n, a) => n + a.reveals.length, 0) +
    " reveals, " +
    auctions.filter((a) => a.filled).length +
    " fills, " +
    auctions.filter((a) => a.settled).length +
    " settlements";
  check(
    "LIFECYCLE",
    complete.length > 0,
    complete.length > 0
      ? complete.length +
          " of " +
          auctions.length +
          " auction(s) ran open -> commit -> reveal -> settle. Totals: " +
          totals +
          "."
      : "no auction in this range got past commit. Totals: " + totals + ".",
  );

  // --- REPLAY ---------------------------------------------------------------------
  const settled = auctions.filter((a) => a.settled);
  const mismatches = settled.filter(
    (a) =>
      (a.derived.bestBidder ?? ZERO) !== a.settledWinner ||
      a.derived.clearingBps !== a.settledClearingBps,
  );
  check(
    "REPLAY",
    settled.length > 0 && mismatches.length === 0,
    settled.length === 0
      ? "no settlement in this range to replay. This is the check that has never run against mainnet."
      : mismatches.length === 0
        ? settled.length +
          " settlement(s) re-derived from the raw reveals match what settle() emitted, winner and clearing price both. e.g. " +
          settled[0].derived.clearingBps +
          " bps to " +
          String(settled[0].settledWinner).slice(0, 10) +
          "…"
        : mismatches.length +
          " of " +
          settled.length +
          " settlement(s) DISAGREE with the replay: " +
          mismatches
            .map(
              (a) =>
                a.orderHash.slice(0, 10) +
                "… emitted " +
                a.settledClearingBps +
                " bps to " +
                String(a.settledWinner).slice(0, 10) +
                "…, replay says " +
                a.derived.clearingBps +
                " bps to " +
                String(a.derived.bestBidder ?? "nobody").slice(0, 10) +
                "…",
            )
            .join("; "),
  );

  // --- WHICH TERM SET THE PRICE ---------------------------------------------------
  //
  // This replaces a check that could not fail. It used to recompute
  // `max(reserveBps, secondBps)` and compare it to the value this file had just assigned
  // from that same expression -- a tautology that passed on a chain with zero reveals and
  // told nobody anything.
  //
  // The question worth asking is the one the product claims: WAS THE PRICE SET BY THE
  // RUNNER-UP, or by the reserve? A second-price auction whose clearing price is always the
  // reserve has never demonstrated the thing that makes it a second-price auction. So this
  // reports the split, and passes only when the chain has actually shown the runner-up arm
  // (`secondBps > reserveBps`) at least once.
  const withWinner = settled.filter((a) => a.derived.bestBidder !== null);
  const bySecond = withWinner.filter((a) => a.derived.secondBps > (a.reserveBps ?? 0));
  const byReserve = withWinner.filter((a) => a.derived.secondBps <= (a.reserveBps ?? 0));
  check(
    "PRICE_SET_BY",
    withWinner.length === 0 ? null : bySecond.length > 0,
    withWinner.length === 0
      ? "n/a: no settled auction has a winner in this range, so no price was set by anything."
      : bySecond.length > 0
        ? bySecond.length +
          " of " +
          withWinner.length +
          " settled auction(s) cleared at the RUNNER-UP's bid, which is the second-price claim actually happening. " +
          byReserve.length +
          " cleared at the reserve. " +
          withWinner
            .map((a) => "reserve " + a.reserveBps + " / second " + a.derived.secondBps + " -> " + a.derived.clearingBps)
            .slice(0, 3)
            .join("; ")
        : "every one of the " +
          withWinner.length +
          " settled auction(s) cleared at the RESERVE, not at a runner-up bid: " +
          withWinner
            .map((a) => "reserve " + a.reserveBps + " / second " + a.derived.secondBps + " -> " + a.derived.clearingBps)
            .join("; ") +
          ". The second-price arm (secondBps > reserveBps) has not been exercised here, so this run does not demonstrate it.",
  );

  // --- THE SITE'S OWN DERIVATION vs THIS ONE --------------------------------------
  const { reserveWindow } = await import("../web/lib/reserve-window.ts");
  const { recommendReserve } = await import("../web/lib/reserve-rule.ts");

  const asBoardRows = auctions.map((a, i) => ({
    round: i,
    orderHash: a.orderHash,
    maker: a.maker,
    openedAtBlock: a.openedAtBlock,
    commitEnd: a.commitEnd,
    revealEnd: a.revealEnd,
    exclusiveEnd: (a.revealEnd ?? 0) + (a.exclusiveBlocks ?? 0),
    reserveBps: a.reserveBps,
    maxBps: a.maxBps,
    committedCount: a.derived.committedCount,
    revealedCount: a.derived.revealedCount,
    bestBidder: a.derived.bestBidder,
    bestBps: a.derived.bestBps,
    secondBps: a.derived.secondBps,
    clearingBps: a.derived.clearingBps,
    filled: a.filled,
    filledBy: a.filledBy,
    settled: a.settled,
    winnerForfeited: a.winnerForfeited ?? false,
    settlementMatchesDerivation: null,
    bids: [],
  }));

  const win = reserveWindow(asBoardRows, Number(head));
  const byRound = new Map(auctions.map((a, i) => [i, a]));
  const siteDisagrees = [];
  for (const row of win.rows) {
    const mine = byRound.get(row.round);
    if (!mine) continue;
    if (row.competition !== mine.derived.competition) {
      siteDisagrees.push("round " + row.round + " competition " + row.competition + " vs " + mine.derived.competition);
    }
    if (row.thin !== mine.derived.thin) {
      siteDisagrees.push("round " + row.round + " thin " + row.thin + " vs " + mine.derived.thin);
    }
    if (row.winnerMarginBps !== mine.derived.winnerMarginBps) {
      siteDisagrees.push("round " + row.round + " margin " + row.winnerMarginBps + " vs " + mine.derived.winnerMarginBps);
    }
    // NOT compared against our own derived clearing price, because that would be a
    // tautology and was one until this was written. reserveWindow() computes
    // `max(secondBps, reserveBps)` from the rows we hand it -- and we build those rows from
    // OUR `max(secondBps, reserveBps)`. Same formula, same inputs, so the two can never
    // disagree and a "pass" would mean nothing. It is the same trap CLEARING_RULE fell into
    // and this file already documents at PRICE_SET_BY.
    //
    // The independent number is the one the CONTRACT emitted at settle. Comparing the page's
    // clearing price against AuctionSettled.clearingBps is a real check, because that value
    // came from Solidity rather than from any JavaScript in this repository.
    if (mine.settled && row.clearingBps !== mine.settledClearingBps) {
      siteDisagrees.push(
        "round " + row.round + " clearing " + row.clearingBps + " vs " + mine.settledClearingBps + " emitted by settle()",
      );
    }
  }
  const checkedAgainstChain = win.rows.filter((r) => byRound.get(r.round)?.settled).length;
  check(
    "SITE_DERIVATION",
    siteDisagrees.length === 0,
    siteDisagrees.length === 0
      ? "web/lib/reserve-window.ts agrees with this replay on competition class, thinness and " +
          "winner margin over " +
          win.rows.length +
          " row(s) past their reveal window, and its clearing price matches the value settle() " +
          "EMITTED on " +
          checkedAgainstChain +
          " settled round(s)" +
          (checkedAgainstChain === 0
            ? " -- none here, so the clearing price was not checked against the chain at all."
            : ".") +
          " " +
          win.unreadable +
          " row(s) dropped as unreadable."
      : "the page's derivation disagrees: " + siteDisagrees.join("; "),
  );

  // --- TRANSLITERATION DRIFT ------------------------------------------------------
  // The mapping is AssemblyScript and cannot be imported here, so this guard is textual:
  // the two classify/isThin rules must still say the same thing. It is what the header of
  // web/lib/reserve-window.ts warns about, turned into a check rather than a comment.
  const mapping = readFileSync(new URL("../subgraph/src/helpers.ts", import.meta.url), "utf8");
  const page = readFileSync(new URL("../web/lib/reserve-window.ts", import.meta.url), "utf8");
  const drift = [];
  const hasClassify = (src) => /revealedCount\s*===?\s*0/.test(src) && /revealedCount\s*===?\s*1/.test(src);
  if (!hasClassify(mapping)) drift.push("classify()'s two thresholds not found in subgraph/src/helpers.ts");
  if (!hasClassify(page)) drift.push("classify()'s two thresholds not found in web/lib/reserve-window.ts");
  const thinArm = /winnerMarginBps\s*>\s*clearingBps/;
  if (thinArm.test(mapping) !== thinArm.test(page)) {
    drift.push("isThin()'s contested arm differs between the mapping and the page");
  }
  check(
    "TRANSLITERATION",
    drift.length === 0,
    drift.length === 0
      ? "subgraph/src/helpers.ts and web/lib/reserve-window.ts still express the same classify()/isThin() rule. A textual guard, not a proof -- the real fix is for the page to read the index instead of re-deriving."
      : drift.join("; "),
  );

  // --- PHASE ----------------------------------------------------------------------
  const { phase } = await import("../web/lib/phase.ts");
  const phaseOf = (a) =>
    phase(
      {
        commitEnd: a.commitEnd,
        revealEnd: a.revealEnd,
        exclusiveEnd: (a.revealEnd ?? 0) + (a.exclusiveBlocks ?? 0),
        bestBidder: a.derived.bestBidder,
      },
      Number(head),
    );
  const settledButNotOpen = auctions.filter((a) => a.settled && phaseOf(a) !== "open");
  check(
    "PHASE",
    settled.length === 0 ? null : settledButNotOpen.length === 0,
    settled.length === 0
      ? "n/a: nothing is settled in this range. Note this check is weak even when it runs -- settle() requires n > exclusiveEnd, so a settled auction reads as open at any later head almost by construction. " +
          auctions.map((a) => a.orderHash.slice(0, 10) + "… " + phaseOf(a)).slice(0, 3).join(", ")
      : settledButNotOpen.length === 0
        ? 'every settled auction reads as phase "open" at block ' +
          head +
          ", which is what settle() requires (n > exclusiveEnd) -- near-tautological, and kept only to catch a boundary regression in web/lib/phase.ts. " +
          auctions.map((a) => a.orderHash.slice(0, 10) + "… " + phaseOf(a)).slice(0, 3).join(", ")
        : settledButNotOpen.length +
          " auction(s) are settled but do not read as open -- settle() should have been impossible for them.",
  );

  // --- RESERVE RULE ---------------------------------------------------------------
  // PER ROOM. A reserve is set per room (ReserveControl is keyed Book ++ maker in the v2
  // subgraph), so the window the rule reads is one room's rows, never a mix. With one Book
  // this is the single run it always was, and prints the same line.
  const recLine = (rows) => {
    const rec = recommendReserve(rows);
    return {
      ok: Boolean(rec) && typeof rec.bps === "number",
      text:
        "recommendReserve() over " + rows.length + " settled row(s): " + rec.bps + " bps, band " + rec.band[0] + "-" +
        rec.band[1] + ", reason " + rec.reason,
    };
  };
  const bookOfRound = (round) => byRound.get(round)?.book;
  const roomsWithRows = [...new Set(win.rows.map((r) => bookOfRound(r.round)))];
  const perRoom =
    roomsWithRows.length <= 1
      ? [{ book: null, ...recLine(win.rows) }]
      : roomsWithRows.map((b) => ({ book: b, ...recLine(win.rows.filter((r) => bookOfRound(r.round) === b)) }));
  check(
    "RESERVE_RULE",
    win.rows.length === 0 ? null : perRoom.every((p) => p.ok),
    win.rows.length === 0
      ? "n/a: no auction in this range is past its reveal window, so the rule ran over an empty window and returned its floor by definition. That is not evidence the rule works."
      : perRoom.map((p) => (p.book ? "room " + p.book.slice(0, 10) + "… " : "") + p.text).join("; ") +
      ". A heuristic splitting a known-safe floor from a known-unsafe ceiling, not an optimal reserve.",
  );

  // --- BONDS ----------------------------------------------------------------------
  const bondRows = auctions.map((a) => ({
    id: a.orderHash.slice(0, 10),
    committed: a.derived.committedCount,
    revealed: a.derived.revealedCount,
    unrevealed: a.derived.committedCount - a.derived.revealedCount,
    returned: a.bondsReturned,
    forfeited: a.unrevealedForfeited,
  }));
  const overClaimed = bondRows.filter((r) => r.returned + r.forfeited > r.committed);
  const anyBond = auctions.some((a) => BigInt(a.bond ?? "0") > 0n);
  const anyClaim = bondRows.some((r) => r.returned + r.forfeited > 0);
  check(
    "BONDS",
    !anyBond && !anyClaim ? null : overClaimed.length === 0,
    !anyBond && !anyClaim
      ? "n/a: every auction in this range was opened with bond = 0 and nothing was ever claimed, so there is no bond accounting to check. claimBond/claimForfeit/claimUnrevealed are unexercised here."
      : overClaimed.length === 0
      ? "bond dispositions never exceed commitments. " +
          bondRows
            .map(
              (r) =>
                r.id +
                "… " +
                r.committed +
                " committed / " +
                r.revealed +
                " revealed / " +
                r.returned +
                " returned / " +
                r.forfeited +
                " forfeited",
            )
            .join("; ")
      : overClaimed.length + " auction(s) claimed more bonds than were committed.",
  );

  // --- v2: ROOMS, REVEALED_BY, MAKER_BOND, QUEUE ------------------------------------
  if (anyV2) {
    const v2Checks = await runV2Checks(client, { head, decoded, books, rooms, auctions });
    for (const [name, r] of v2Checks) check(name, r.ok, r.detail);
  }

  // ---------------------------------------------------------------------------------
  // The summary never folds n/a into passed. "6 of 8 passed" about a chain with no reveals
  // is the exact shape of overstatement this project refuses everywhere else.
  const failed = results.filter((r) => r.ok === false);
  const skipped = results.filter((r) => r.ok === null);
  const passed = results.filter((r) => r.ok === true);
  console.log("\n  " + "-".repeat(70));
  console.log(
    "  " +
      passed.length +
      " passed, " +
      failed.length +
      " failed, " +
      skipped.length +
      " not applicable, of " +
      results.length +
      " checks at block " +
      head,
  );
  if (skipped.length > 0) {
    console.log("  not applicable: " + skipped.map((r) => r.name).join(", ") + " -- see each line above for why.");
  }
  console.log("");

  // The same artifact pattern as scripts/make-snapshot.mjs: a generated file in site/data/
  // assigning a global, copied into the app by web/scripts/sync-assets.mjs. It is a
  // SNAPSHOT OF A RUN, never a live claim -- it carries the block it was taken at and the
  // RPC it asked, and the panel that renders it says both.
  if (EMIT) {
    const emitPath = new URL("../site/data/verification.js", import.meta.url);
    const payload = {
      generatedAt: new Date().toISOString(),
      rpc: RPC.replace(/\/\/[^@]*@/, "//"),
      book: BOOK ?? books[0]?.address ?? null,
      ...(anyV2 || FACTORY ? { factory: FACTORY, books } : {}),
      fromBlock: FROM.toString(),
      head: head.toString(),
      auctions: auctions.length,
      logs: decoded.length,
      passed: results.filter((r) => r.ok === true).length,
      failed: results.filter((r) => r.ok === false).length,
      notApplicable: results.filter((r) => r.ok === null).length,
      checks: results,
    };
    const header = [
      "// GENERATED by scripts/verify-run.mjs --emit. Do not edit.",
      "//",
      "// The output of one run of the independent verifier, so the site can show what it",
      "// found without a reader having to run it themselves. It is a SNAPSHOT OF A RUN and",
      "// never a live check: the block it was taken at is in the payload, and the panel that",
      "// renders it prints that block rather than the chain head.",
      "",
    ].join("\n");
    writeFileSync(
      emitPath,
      header + `window.GLASSHOUSE_VERIFICATION = ${JSON.stringify(payload, null, 2)};\n`,
      "utf8",
    );
    console.log("  emitted site/data/verification.js (block " + head + ")\n");
  }

  if (OUT) {
    writeFileSync(
      OUT,
      JSON.stringify(
        {
          rpc: RPC,
          book: BOOK ?? books[0]?.address ?? null,
          factory: FACTORY,
          books,
          rooms,
          from: FROM.toString(),
          head: head.toString(),
          checks: results,
          auctions,
        },
        (_k, v) => (typeof v === "bigint" ? v.toString() : v),
        2,
      ),
      "utf8",
    );
    console.log("  evidence bundle written to " + OUT + "\n");
  }
  if (failed.length > 0) process.exitCode = 1;
}

// RUN ONLY WHEN INVOKED DIRECTLY.
//
// `readLogs` and `rebuild` are exported so a second checker can reuse THIS derivation
// instead of writing a fourth copy of the clearing rule. The whole value of this file is
// that its derivation imports none of the three implementations, and that value is lost
// the moment someone re-types it in order to compare against it.
//
// Without the guard, importing either function would run the entire CLI as a side effect:
// the full log scan, every check, and an exit code set on the importing process.
if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) {
  main().catch((e) => {
    console.error("\n  verify-run failed to complete: " + (e?.message ?? e) + "\n");
    process.exitCode = 2;
  });
}

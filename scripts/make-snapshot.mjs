#!/usr/bin/env node
// Build site/data/snapshot.js -- the page's cold fallback -- from the Book's own logs.
//
// WHAT THIS IS AND IS NOT. The page's data source is the subgraph (subgraph-design
// section 8.2). This is the third rung of the precedence ladder in ui-spec section 5.1:
// live -> cache -> snapshot, each labelled with its own tag. The snapshot exists so a
// judge who opens the page with no network, or before the subgraph is published, still
// sees real indexed history rather than an empty page or a spinner. It is never presented
// as live data; the page tags it SOURCE - SNAPSHOT IN REPO - AS OF BLOCK N.
//
// It reads the CHAIN rather than the subgraph on purpose: a query URL carries either a
// Studio account id or a Gateway API key, and neither may live in this repository -- and
// this script's output is committed. Reading logs directly needs no credential at all, and
// the shapes below match the Q1 fields exactly, so swapping the source later changes nothing
// on the page.
//
//   node scripts/make-snapshot.mjs
//
// Deliberately NOT a substitute for the subgraph: it computes only what a log stream
// plainly says. Everything the subgraph derives -- competition class, thinness, the
// reserve window -- stays the subgraph's job.

import { writeFileSync, mkdirSync, existsSync } from "node:fs";
import { readFileSync } from "node:fs";
import { pathToFileURL } from "node:url";

import { readLogs } from "./verify-run.mjs";

const DEPLOYMENTS = JSON.parse(readFileSync(new URL("../config/deployments.json", import.meta.url), "utf8")).base;
const BOOK = DEPLOYMENTS.v1.book;
const DEPLOY_BLOCK = BigInt(DEPLOYMENTS.v1.deployBlock);
// The v2 factory, once it exists. A zero address is deployments.json's placeholder for
// "not deployed yet", and scanning it would find nothing, so it is skipped rather than
// asked about.
const FACTORY = /^0x0*$/.test(DEPLOYMENTS.v2.factory) ? null : DEPLOYMENTS.v2.factory;
const OUT = new URL("../site/data/snapshot.js", import.meta.url);

// eth_getLogs NEEDS ITS OWN ENDPOINT, not the shared fallback in lib/chain.ts.
//
// That fallback is tuned for reads and newHeads subscriptions and is wrong for log
// scans, which this script found the hard way by producing an empty snapshot for a Book
// that demonstrably has events. Checked each one directly:
//   base-rpc.publicnode.com  -32602  archive requests require a personal token
//   base.drpc.org            temporary internal error
//   1rpc.io/base             -32602  eth_getLogs is limited to a 0-50 block range
//   base.meowrpc.com         -32000  eth_getLogs is not supported
//   mainnet.base.org         works, capped at a block range it does not promise to keep
//
// So this uses Base's own endpoint. THE CAP IS NOT A CONSTANT: it was 10,000 blocks when
// this list was written, 2,000 later, and 500 on 2026-10-08. The scan is verify-run's
// readLogs(), which renegotiates the chunk down from whatever the endpoint reports, and
// which also discovers the factory's rooms and decodes each Book with its own ABI.
// BASE_RPC_URL overrides the endpoint for anyone with an archive provider.
const LOGS_RPC = process.env.BASE_RPC_URL ?? "https://mainnet.base.org";

const short = (a) => `${a.slice(0, 6)}…${a.slice(-4)}`;

// Which keeper round an order hash belongs to, or null for the pre-keeper auctions. A
// manifest is per Book (each order's hook names its Book), so a hash is looked up only in
// the manifest for the Book it was auctioned on. config/rounds-v2.json joins once the v2
// keeper writes it.
const MANIFESTS = ["../config/rounds.json", "../config/rounds-v2.json"]
  .map((p) => new URL(p, import.meta.url))
  .filter((u) => existsSync(u))
  .map((u) => JSON.parse(readFileSync(u, "utf8")));
const ROUND_TABLE = MANIFESTS[0];
export const roundOf = (book, hash, manifests = MANIFESTS) =>
  manifests
    .find((m) => m.book.toLowerCase() === book.toLowerCase())
    ?.rounds.find((r) => r.orderHash.toLowerCase() === hash.toLowerCase())?.round ?? null;

/**
 * The rooms the snapshot lists: the legacy v1 Book first, then every RoomCreated. The
 * legacy room's label is ours, the same one the subgraph gives it (subgraph-design-v2.md 4).
 */
export function snapshotRooms(rooms, legacyBook = BOOK, legacyBlock = Number(DEPLOY_BLOCK)) {
  return [
    {
      book: legacyBook.toLowerCase(),
      name: "Glasshouse v1",
      isLegacy: true,
      isPublic: true,
      inviteRoot: "0x" + "0".repeat(64),
      createdAtBlock: legacyBlock,
    },
    ...rooms.map((r) => ({
      book: r.book,
      name: r.name,
      isLegacy: false,
      isPublic: /^0x0*$/.test(r.inviteRoot),
      inviteRoot: r.inviteRoot,
      createdAtBlock: r.createdAtBlock,
    })),
  ];
}

/**
 * Fold decoded Book logs (verify-run's readLogs shape: each event carries `address`) into
 * the snapshot's auction records, newest first. Pure, so the tests can drive it. Keyed by
 * Book as well as (maker, orderHash): the same order can be auctioned once per room.
 */
export function foldAuctions(decoded, { manifests = MANIFESTS, log = console } = {}) {
  const auctions = new Map();

  const key = (book, maker, orderHash) => `${book}-${maker.toLowerCase()}-${orderHash.toLowerCase()}`;
  const get = (book, maker, orderHash) => {
    const k = key(book, maker, orderHash);
    if (!auctions.has(k)) {
      auctions.set(k, {
        id: k,
        // The room the auction ran in. Every consumer that builds an auction key, an id or
        // a contract call needs it once there is more than one Book.
        book,
        // Matched against the precomputed round table so both data paths carry the same
        // fields. A historic auction predating the keeper has no round; null, not
        // undefined, so a consumer can tell "no round" from "field missing".
        round: roundOf(book, orderHash, manifests),
        maker: maker.toLowerCase(),
        orderHash: orderHash.toLowerCase(),
        openedAtBlock: null,
        commitEnd: null,
        revealEnd: null,
        exclusiveEnd: null,
        reserveBps: null,
        maxBps: null,
        bond: null,
        committedCount: 0,
        revealedCount: 0,
        bestBidder: null,
        bestBps: null,
        secondBps: null,
        clearingBps: null,
        filled: false,
        filledBy: null,
        amountIn: null,
        amountOut: null,
        settled: false,
        settledAtBlock: null,
        winnerForfeited: null,
        // The same independent-replay check the subgraph runs. Null until settled.
        settlementMatchesDerivation: null,
        settledWinner: null,
        settledClearingBps: null,
        bids: [],
      });
    }
    return auctions.get(k);
  };

  for (const e of decoded) {
    // Queue events name a maker's queue, not an auction (RoundsEnqueued has no order hash;
    // QueuedRoundWithdrawn's never opened), so they are not auctions here either.
    if (!e.args?.maker || !e.args?.orderHash || e.eventName === "QueuedRoundWithdrawn") continue;
    const a = get(String(e.address ?? "").toLowerCase(), e.args.maker, e.args.orderHash);
    const n = Number(e.blockNumber);
    switch (e.eventName) {
      case "AuctionOpened":
        a.openedAtBlock = n;
        a.commitEnd = Number(e.args.commitEnd);
        a.revealEnd = Number(e.args.revealEnd);
        a.exclusiveEnd = Number(e.args.revealEnd) + Number(e.args.exclusiveBlocks);
        a.reserveBps = Number(e.args.reserveBps);
        a.maxBps = Number(e.args.maxBps);
        a.bond = e.args.bond.toString();
        break;
      case "BidCommitted":
        a.committedCount += 1;
        a.bids.push({ bidder: e.args.bidder.toLowerCase(), commitIdx: a.bids.length, committedAtBlock: n, bps: null });
        break;
      case "BidRevealed": {
        a.revealedCount += 1;
        const bid = a.bids.find((b) => b.bidder === e.args.bidder.toLowerCase());
        if (bid) bid.bps = Number(e.args.bps);
        // Replay of the contract's own top-2 rule, the same one the mapping runs.
        const bps = Number(e.args.bps);
        if (a.bestBps === null || bps > a.bestBps) {
          a.secondBps = a.bestBps;
          a.bestBps = bps;
          a.bestBidder = e.args.bidder.toLowerCase();
        } else if (a.secondBps === null || bps > a.secondBps) {
          a.secondBps = bps;
        }
        a.clearingBps = Math.max(a.secondBps ?? 0, a.reserveBps ?? 0);
        break;
      }
      case "AuctionFilled":
        a.filled = true;
        a.filledBy = e.args.taker.toLowerCase();
        a.amountIn = e.args.amountIn.toString();
        a.amountOut = e.args.amountOut.toString();
        break;
      case "AuctionSettled": {
        a.settled = true;
        a.settledAtBlock = n;
        a.winnerForfeited = e.args.winnerForfeited;
        a.settledWinner = e.args.winner.toLowerCase();
        a.settledClearingBps = Number(e.args.clearingBps);

        // INDEPENDENT REPLAY, not a read-back.
        //
        // The emitted values are NOT copied over the derived ones. The point is that
        // this file computed the winner and clearing price itself, from the raw reveals,
        // using the contract's own top-2 rule -- so comparing them is a real check and
        // not a tautology. Same check the subgraph mapping runs (subgraph/src/book.ts:503).
        // A disagreement is left visible, never patched over.
        const derivedWinner = a.bestBidder ?? "0x0000000000000000000000000000000000000000";
        const derivedClearing = a.bestBidder ? (a.clearingBps ?? 0) : 0;
        a.settlementMatchesDerivation =
          derivedWinner.toLowerCase() === a.settledWinner && derivedClearing === a.settledClearingBps;
        if (!a.settlementMatchesDerivation) {
          log.error(
            `  MISMATCH on ${a.orderHash}: emitted ${a.settledWinner} at ${a.settledClearingBps} bps, ` +
            `derived ${derivedWinner} at ${derivedClearing} bps`,
          );
        }
        break;
      }
      default:
        break;
    }
  }

  return [...auctions.values()].sort((x, y) => (y.openedAtBlock ?? 0) - (x.openedAtBlock ?? 0));
}

async function main() {
  console.log(`  scanning ${BOOK}${FACTORY ? ` and the rooms of factory ${FACTORY}` : ""} from ${DEPLOY_BLOCK}`);
  const { head, decoded, rooms } = await readLogs({
    rpc: LOGS_RPC,
    from: DEPLOY_BLOCK,
    to: null,
    factory: FACTORY,
    books: [BOOK],
  });
  console.log(`  ${decoded.length} log(s), ${rooms.length} room(s) from the factory, head ${head}`);

  const list = foldAuctions(decoded);
  for (const a of list) {
    console.log(
      `  auction ${short(a.book)} ${short(a.orderHash)}  opened ${a.openedAtBlock}  commits ${a.committedCount}  ` +
      `reveals ${a.revealedCount}  filled ${a.filled}  settled ${a.settled}` +
      (a.settlementMatchesDerivation === null ? "" : `  replay=${a.settlementMatchesDerivation ? "matches" : "MISMATCH"}`),
    );
  }

  const snapshot = {
    producedAt: new Date().toISOString(),
    producedBy: "scripts/make-snapshot.mjs, from GlasshouseBook logs on Base",
    head: Number(head),
    // The legacy Book, kept where the page has always read it. Every auction now carries
    // its own `book`, and `rooms` lists every Book the snapshot covers.
    book: BOOK,
    rooms: snapshotRooms(rooms),
    auctions: list,
  };

  mkdirSync(new URL("../site/data/", import.meta.url), { recursive: true });
  writeFileSync(
    OUT,
    "// GENERATED by scripts/make-snapshot.mjs. Do not edit.\n" +
      "//\n" +
      "// The page's COLD FALLBACK: what renders when the subgraph cannot be reached and\n" +
      "// nothing is cached. It is labelled as a snapshot wherever it is shown, never as live\n" +
      "// data. A .js file rather than .json on purpose -- fetch() of a sibling file fails\n" +
      "// under file://, and a judge opening index.html directly is a case that has to work.\n" +
      `window.GLASSHOUSE_SNAPSHOT = ${JSON.stringify(snapshot, null, 2)};\n`,
    "utf8",
  );
  console.log(`\n  wrote ${OUT.pathname} at block ${head} with ${list.length} auction(s)`);

  // THE ROUND MANIFEST: which order hashes exist, so the page can ask the chain directly.
  //
  // The page reads the chain for a live phase rather than the subgraph, because an indexer
  // is a block or two behind a card that counts down in blocks (web/lib/chain.js). The Book
  // exposes
  // auctions(maker, orderHash) as a view, so the page can read every round over plain
  // eth_call -- but only if it knows which hashes to ask about, and those are
  // deterministic and precomputed rather than discoverable. Hence this.
  const rounds = ROUND_TABLE;
  const manifest = {
    maker: rounds.maker,
    book: rounds.book,
    rounds: rounds.rounds.map((r) => ({ round: r.round, orderHash: r.orderHash })),
  };
  writeFileSync(
    new URL("../site/data/rounds.js", import.meta.url),
    "// GENERATED by scripts/make-snapshot.mjs from config/rounds.json. Do not edit.\n" +
      "// Order hashes only: the page reads each round's live state from the chain.\n" +
      `window.GLASSHOUSE_ROUNDS = ${JSON.stringify(manifest)};\n`,
    "utf8",
  );
  console.log(`  wrote site/data/rounds.js with ${manifest.rounds.length} round hashes\n`);
}

// Run only when invoked directly, so the tests can import foldAuctions() and snapshotRooms().
if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) {
  main().catch((e) => {
    console.error(e);
    process.exitCode = 1;
  });
}

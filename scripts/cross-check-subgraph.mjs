#!/usr/bin/env node
// DOES THE PUBLISHED INDEX AGREE WITH AN INDEPENDENT REPLAY OF THE CHAIN?
//
//   GRAPH_API_KEY=... node scripts/cross-check-subgraph.mjs --id <v2 subgraph id> --factory <addr> --book <v1 Book>
//   node scripts/cross-check-subgraph.mjs --url http://127.0.0.1:8000/subgraphs/name/glasshouse --factory <addr>
//
// WHAT THIS IS FOR. `subgraph/src/book.ts` is an AssemblyScript reimplementation of the
// contract's clearing rule, and until now the only thing guarding it against drift was
// verify-run's TRANSLITERATION check -- a REGEX over two source files, which its own
// output calls "a textual guard, not a proof". Two files can express the same rule in
// text and still disagree on data.
//
// So this compares OUTPUTS instead of source. It re-derives every auction from the Book's
// raw logs, asks the deployed subgraph what it thinks about the same auctions, and diffs
// them field by field.
//
// THE DERIVATION IS IMPORTED FROM verify-run, NOT REWRITTEN. That file's entire value is
// that its replay imports none of the three implementations it checks; re-typing the top-2
// walk here would produce a fourth copy and quietly turn this into a test of whether two
// copies of one mistake match. `readLogs` and `rebuild` are exported for exactly this.
//
// ROOMS (v2.md 8.3). The same (maker, orderHash) can be auctioned once per room, so an
// auction is matched by the subgraph's own id, Book ++ keccak256(maker ++ orderHash)
// (`auctionId` in subgraph/src/helpers.ts, rebuilt by verify-run's `auctionId`), never by
// orderHash alone. That id covers the legacy v1 room too (subgraph-design-v2.md 3). Which
// Books are replayed is verify-run's choice, from the same flags: `--factory` for every
// room, `--book` (repeatable) for the legacy Book or a room by hand. An indexed auction in
// a room that was not replayed is not compared, and is counted, not hidden.
//
// It needs the schema 2.0.0 deployment. The v0.9 deployment has no `room` field and is
// refused with a message saying so, rather than half-compared.
//
// WHAT IT CANNOT TELL YOU. Both sides read the same chain, so this catches a mapping that
// computes the wrong thing -- not a chain that emitted the wrong thing. That question is
// verify-run's REPLAY check, which compares the derivation against what `settle()`
// actually emitted. The two are complementary and neither replaces the other.

import { pathToFileURL } from "node:url";

import { auctionId, readLogs, rebuild } from "./verify-run.mjs";

const argv = process.argv.slice(2);
const arg = (name, fallback) => {
  const i = argv.indexOf("--" + name);
  return i >= 0 && argv[i + 1] ? argv[i + 1] : fallback;
};

const SUBGRAPH_ID = arg("id", process.env.GLASSHOUSE_SUBGRAPH_ID ?? "FPQdiZTAnR8ac6grgAF2x49bWqwDh87RzqUgQxAvoY2y");
// --url points at any GraphQL endpoint directly (a local graph-node, a Studio query URL)
// and needs no Gateway key; without it the Gateway is asked for --id.
const URL_OVERRIDE = arg("url", null);
const GATEWAY = URL_OVERRIDE ?? `https://gateway.thegraph.com/api/subgraphs/id/${SUBGRAPH_ID}`;

export const META_QUERY = `{ _meta { block { number } hasIndexingErrors } }`;

// One page of auctions, every page pinned to the block _meta reported first, so a page
// fetched after the indexer moved cannot mix two heads. Paged by id because a factory can
// hold more than 1000 auctions across its rooms.
export const PAGE_QUERY = `query Page($block: Int!, $last: Bytes!) {
  auctions(first: 1000, orderBy: id, orderDirection: asc, where: { id_gt: $last }, block: { number: $block }) {
    id
    room { id isLegacy }
    orderHash
    openedAtBlock
    reserveBps
    committedCount
    revealedCount
    bestBidder { id }
    bestBps
    secondBps
    clearingBps
    winnerMarginBps
    competition
    thin
    filled
    filledBy { id }
    settled
    settledClearingBps
    winnerForfeited
    settlementMatchesDerivation
    makerBond
    tlockRound
    makerDefaulted
    makerBondStatus
    bids(first: 1000) { bidder { id } revealedBy }
  }
}`;

// What the replay says the subgraph's makerBondStatus must be: null with no maker bond
// (the enum has no "none", subgraph-design-v2.md 2), else HELD until claimed.
function makerBondStatusOf(a) {
  if (a.makerBond === null || a.makerBond === "0") return null;
  if (!a.makerBondClaim) return "HELD";
  return a.makerBondClaim.slashed ? "SLASHED_TO_WINNER" : "RETURNED";
}

// Who revealed whose bid, as one comparable string. A v1 reveal was always the bidder's
// own; the replay and the mapping both record it so.
const revealPairs = (pairs) =>
  pairs
    .map(([bidder, by]) => bidder + ">" + by)
    .sort()
    .join(",");

/**
 * The fields worth comparing, and how to read each side.
 *
 * Only fields BOTH sides genuinely compute are here. The subgraph stores plenty the replay
 * does not derive (timestamps, token entities, USD-free aggregates), and comparing those
 * would be comparing the index against itself.
 */
export const FIELDS = [
  ["room", (a) => a.book, (g) => (g.room ? g.room.id.toLowerCase() : null)],
  ["committedCount", (a) => a.derived.committedCount, (g) => g.committedCount],
  ["revealedCount", (a) => a.derived.revealedCount, (g) => g.revealedCount],
  ["bestBidder", (a) => a.derived.bestBidder, (g) => (g.bestBidder ? g.bestBidder.id.toLowerCase() : null)],
  ["bestBps", (a) => a.derived.bestBps, (g) => g.bestBps],
  ["secondBps", (a) => a.derived.secondBps, (g) => g.secondBps],
  ["clearingBps", (a) => a.derived.clearingBps, (g) => g.clearingBps],
  ["winnerMarginBps", (a) => a.derived.winnerMarginBps, (g) => g.winnerMarginBps],
  ["competition", (a) => a.derived.competition, (g) => g.competition],
  ["thin", (a) => a.derived.thin, (g) => g.thin],
  ["reserveBps", (a) => a.reserveBps, (g) => g.reserveBps],
  ["openedAtBlock", (a) => a.openedAtBlock, (g) => Number(g.openedAtBlock)],
  ["filled", (a) => a.filled, (g) => g.filled],
  ["filledBy", (a) => a.filledBy, (g) => (g.filledBy ? g.filledBy.id.toLowerCase() : null)],
  ["settled", (a) => a.settled, (g) => g.settled],
  ["winnerForfeited", (a) => a.winnerForfeited ?? false, (g) => g.winnerForfeited],
  // v2. A legacy-room auction reads 0 / false / null on both sides.
  ["makerBond", (a) => a.makerBond ?? "0", (g) => String(g.makerBond)],
  ["tlockRound", (a) => a.tlockRound ?? "0", (g) => String(g.tlockRound)],
  ["makerDefaulted", (a) => a.makerDefault !== null, (g) => g.makerDefaulted],
  ["makerBondStatus", makerBondStatusOf, (g) => g.makerBondStatus ?? null],
  [
    "revealedBy",
    (a) => revealPairs(a.reveals.map((r) => [r.bidder, r.revealedBy])),
    (g) =>
      revealPairs(
        (g.bids ?? []).filter((b) => b.revealedBy).map((b) => [b.bidder.id.toLowerCase(), b.revealedBy.toLowerCase()]),
      ),
  ],
];

const same = (x, y) => (x === null || x === undefined ? y === null || y === undefined : x === y);
const show = (v) => (v === null || v === undefined || v === "" ? "-" : String(v));

async function post(fetchImpl, url, key, query, variables) {
  const headers = { "content-type": "application/json" };
  if (key) headers.Authorization = `Bearer ${key}`;
  const res = await fetchImpl(url, { method: "POST", headers, body: JSON.stringify({ query, variables }) });
  const body = await res.json();
  if (body.errors) {
    const text = JSON.stringify(body.errors);
    if (/room|makerBond|makerDefaulted|revealedBy/.test(text) && /field|Type/i.test(text)) {
      throw new Error(
        "this deployment predates schema 2.0.0 (no rooms): " + text.slice(0, 200) +
          ". Pass --id or --url for the v2 subgraph.",
      );
    }
    throw new Error("gateway: " + text);
  }
  if (!body.data) throw new Error("gateway returned no data: " + JSON.stringify(body).slice(0, 300));
  return body.data;
}

/**
 * Every indexed auction, every page at one block. `fetchImpl` is injectable so the tests
 * can answer with recorded responses instead of a network.
 */
export async function fetchIndexed({ fetchImpl = fetch, url = GATEWAY, key = process.env.GRAPH_API_KEY } = {}) {
  if (!key && url.startsWith("https://gateway.thegraph.com")) {
    throw new Error(
      "GRAPH_API_KEY is not set. Create a Gateway API key in Subgraph Studio, restricted to " +
        "this subgraph, and export it. The index is public but the Gateway is not free. " +
        "Or pass --url for an endpoint that needs no key.",
    );
  }
  const meta = (await post(fetchImpl, url, key, META_QUERY))._meta;
  const auctions = [];
  for (let last = "0x"; ; ) {
    const page = (await post(fetchImpl, url, key, PAGE_QUERY, { block: Number(meta.block.number), last })).auctions;
    auctions.push(...page);
    if (page.length < 1000) break;
    last = page[page.length - 1].id;
  }
  return { _meta: meta, auctions };
}

/**
 * The comparison itself, pure: the replayed records against the indexed ones. Returns the
 * counts and every disagreement; main() prints them.
 */
export function compare(replayed, data) {
  const indexed = new Map(data.auctions.map((g) => [g.id.toLowerCase(), g]));
  const indexBlock = Number(data._meta.block.number);
  const replayedBooks = new Set(replayed.map((a) => a.book));
  let compared = 0;
  let behind = 0;
  const disagreements = [];
  const rows = [];

  for (const a of replayed) {
    const id = auctionId(a.book, a.maker, a.orderHash);
    const g = indexed.get(id);
    const where = { id, book: a.book, orderHash: a.orderHash };

    // THE INDEXER BEING BEHIND IS NOT A DISAGREEMENT. An auction the chain has and the
    // index has not reached yet is the normal state of any indexer, and counting it as a
    // mismatch would make this fail loudest exactly when it has least to say.
    if (!g) {
      if (a.openedAtBlock !== null && a.openedAtBlock > indexBlock) {
        behind++;
        continue;
      }
      disagreements.push({
        ...where,
        field: "(entity)",
        replay: "present, opened at " + a.openedAtBlock,
        index: "MISSING, though the index has passed that block",
      });
      continue;
    }

    compared++;
    let bad = 0;
    for (const [name, fromReplay, fromIndex] of FIELDS) {
      const mine = fromReplay(a);
      const theirs = fromIndex(g);
      if (!same(mine, theirs)) {
        bad++;
        disagreements.push({ ...where, field: name, replay: show(mine), index: show(theirs) });
      }
    }

    // The subgraph's OWN replay, which is a different claim from ours agreeing with it:
    // this is the mapping checking itself against what settle() emitted. False is a real
    // failure; null on a settled auction means the mapping never ran the check at all.
    if (a.settled && g.settlementMatchesDerivation !== true) {
      bad++;
      disagreements.push({
        ...where,
        field: "settlementMatchesDerivation",
        replay: "settled, so the mapping should have checked",
        index: g.settlementMatchesDerivation === null ? "null (never checked)" : "false (mapping disagrees with settle())",
      });
    }
    rows.push({ a, g, bad });
  }

  // Indexed auctions in rooms this run did not replay: reported, not compared. An indexed
  // auction in a replayed room that the replay lacks IS a disagreement: the index has an
  // auction the chain's logs do not.
  const replayedIds = new Set(replayed.map((a) => auctionId(a.book, a.maker, a.orderHash)));
  let otherRooms = 0;
  for (const g of data.auctions) {
    if (replayedIds.has(g.id.toLowerCase())) continue;
    const book = g.room ? g.room.id.toLowerCase() : null;
    if (!book || !replayedBooks.has(book)) {
      otherRooms++;
      continue;
    }
    disagreements.push({
      id: g.id.toLowerCase(),
      book,
      orderHash: g.orderHash.toLowerCase(),
      field: "(entity)",
      replay: "MISSING from the logs of this room",
      index: "present, opened at " + g.openedAtBlock,
    });
  }

  return { compared, behind, otherRooms, disagreements, rows, fieldCount: compared * FIELDS.length };
}

async function main() {
  console.log("\n  cross-check-subgraph\n  " + "-".repeat(70));
  console.log("  subgraph  " + (URL_OVERRIDE ?? SUBGRAPH_ID));

  const [{ head, decoded, books }, data] = await Promise.all([readLogs(), fetchIndexed()]);
  const replayed = rebuild(decoded);
  const result = compare(replayed, data);

  console.log("  chain     head " + head + ", " + replayed.length + " auction(s) replayed from " + books.length + " Book(s)");
  console.log("  index     block " + data._meta.block.number + ", " + data.auctions.length + " auction(s) indexed");
  console.log("  " + "-".repeat(70) + "\n");

  if (data._meta.hasIndexingErrors) {
    console.log("  WARNING the subgraph reports hasIndexingErrors: true. Anything below is suspect.\n");
  }

  const short = (h) => h.slice(0, 10) + "…";
  for (const { a, bad } of result.rows) {
    console.log(
      `  ${bad === 0 ? "agree" : "DIFFER"}  ${short(a.book)} ${short(a.orderHash)}  opened ${a.openedAtBlock}  ` +
        `${a.derived.competition.toLowerCase()}, ${a.derived.revealedCount}/${a.derived.committedCount} revealed, ` +
        `clearing ${a.derived.clearingBps} bps${a.filled ? ", filled" : ""}` +
        (bad ? `  -- ${bad} field(s) differ` : ""),
    );
  }

  const { disagreements, compared, behind, otherRooms, fieldCount } = result;
  if (disagreements.length) {
    console.log("\n  DISAGREEMENTS");
    for (const d of disagreements) {
      console.log(`    ${short(d.book ?? "")} ${short(d.orderHash)}  ${d.field}`);
      console.log(`        replay  ${d.replay}`);
      console.log(`        index   ${d.index}`);
    }
  }

  console.log("\n  " + "-".repeat(70));
  if (disagreements.length === 0) {
    console.log(
      `  AGREE on ${fieldCount} field comparison(s) across ${compared} auction(s)` +
        (behind ? `, with ${behind} not yet indexed` : "") +
        (otherRooms ? `; ${otherRooms} indexed auction(s) in rooms not replayed here were not compared` : "") +
        ".",
    );
    console.log("  Both sides read the same chain, so this checks the MAPPING, not the chain.");
    console.log("  Whether the chain itself is right is verify-run's REPLAY check.");
  } else {
    console.log(`  ${disagreements.length} DISAGREEMENT(S) over ${compared} auction(s).`);
    console.log("  The index and an independent replay of the same logs do not match.");
  }
  console.log("  " + "-".repeat(70) + "\n");

  if (disagreements.length) process.exitCode = 1;
}

// Run only when invoked directly, so the tests can import compare() and fetchIndexed().
if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) {
  main().catch((e) => {
    console.error("\n  cross-check failed to complete: " + (e?.message ?? e) + "\n");
    process.exitCode = 2;
  });
}

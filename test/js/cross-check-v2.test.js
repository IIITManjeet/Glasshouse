import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

import { auctionId, rebuild } from "../../scripts/verify-run.mjs";
import { compare, fetchIndexed, FIELDS, META_QUERY, PAGE_QUERY } from "../../scripts/cross-check-subgraph.mjs";

/**
 * THE CROSS-CHECK ACROSS ROOMS, WITHOUT A GRAPH-NODE.
 *
 * No v2 subgraph is deployed yet, and running graph-node locally is not part of this
 * build, so these tests stand in for a live run: the replay side is rebuilt from synthetic
 * logs exactly as verify-run rebuilds real ones, and the index side is a GraphQL response
 * written by hand in the shape subgraph/schema.graphql (2.0.0) gives it -- the shape
 * PAGE_QUERY asks for, with BigInt as strings and Bytes as lowercase hex. The last test
 * checks every field PAGE_QUERY selects against the schema file itself, so a query that
 * the real index would reject cannot pass here.
 *
 * The case that matters most: one order hash auctioned in THREE rooms, the legacy v1 Book
 * among them. Keyed by orderHash alone, as the v0.9 script was, all three collapse into one
 * entry and two of them are compared against the wrong auction.
 */

const V1 = "0xc4ea91fe700918220423ac307c6b1c59650ffbfe";
const ROOM_A = "0x00000000000000000000000000000000000000a1";
const ROOM_B = "0x00000000000000000000000000000000000000b2";
const ROOM_X = "0x00000000000000000000000000000000000000cc";
const MAKER = "0xeebf737f92c8f0d9070f35a7d9baf416923becdf";
const A = "0x70997970c51812dc3a010c7d01b50e0d17dc79c8";
const B = "0x3c44cdddb6a900fa2b585dd299e03d12fa4293bc";
const KEEPER = "0x90f79bf6eb2c4f870365e785982e1f101e93b906";
const H1 = "0x" + "11".repeat(32);
const H2 = "0x" + "22".repeat(32);
const ZERO = "0x0000000000000000000000000000000000000000";
const CT = "0x" + "ab".repeat(160);

let seq = 0;
const ev = (eventName, address, block, args) => ({ eventName, address, blockNumber: BigInt(block), logIndex: seq++, args });
const m = { maker: MAKER, orderHash: H1 };
const v1Open = { ...m, router: ZERO, tokenIn: ZERO, commitEnd: 130n, revealEnd: 160n, exclusiveBlocks: 15n, reserveBps: 50, maxBps: 500, bond: 20n };
const v2Open = (block) => ({
  ...m, router: ZERO, tokenIn: ZERO, commitEnd: BigInt(block + 30), revealEnd: BigInt(block + 60), exclusiveBlocks: 15n,
  reserveBps: 50, maxBps: 500, bond: 20n, makerBond: 5n, offerToken: ZERO, minOffer: 1n, tlockRound: 32572490n,
});

/** The chain: H1 in the legacy room, in room A (sealed, maker defaults), in room B (open). */
function chain() {
  return [
    // legacy: A alone reveals 300, B never reveals; settles at the reserve.
    ev("AuctionOpened", V1, 100, v1Open),
    ev("BidCommitted", V1, 101, { ...m, bidder: A, commitIdx: 0n }),
    ev("BidCommitted", V1, 102, { ...m, bidder: B, commitIdx: 1n }),
    ev("BidRevealed", V1, 131, { ...m, bidder: A, bps: 300, bond: 20n }),
    ev("AuctionSettled", V1, 180, { ...m, winner: A, clearingBps: 50, winnerForfeited: false }),
    // room A: sealed bids, a keeper reveals both, the maker defaults, the winner takes the bond.
    ev("AuctionOpened", ROOM_A, 200, v2Open(200)),
    ev("BidCommitted", ROOM_A, 201, { ...m, bidder: A, commitIdx: 0n, ciphertext: CT }),
    ev("BidCommitted", ROOM_A, 202, { ...m, bidder: B, commitIdx: 1n, ciphertext: CT }),
    ev("BidRevealed", ROOM_A, 231, { ...m, bidder: A, bps: 400, revealedBy: KEEPER }),
    ev("BidRevealed", ROOM_A, 232, { ...m, bidder: B, bps: 250, revealedBy: KEEPER }),
    ev("MakerDefaulted", ROOM_A, 262, { ...m, reason: 1, observed: 0n, required: 1n }),
    ev("AuctionSettled", ROOM_A, 276, { ...m, winner: A, clearingBps: 250, winnerForfeited: false, makerDefaulted: true }),
    ev("MakerBondClaimed", ROOM_A, 277, { ...m, to: A, amount: 5n, slashed: true }),
    // room B: B alone, self-revealed, not settled; the maker bond is still held.
    ev("AuctionOpened", ROOM_B, 300, v2Open(300)),
    ev("BidCommitted", ROOM_B, 301, { ...m, bidder: B, commitIdx: 0n, ciphertext: CT }),
    ev("BidRevealed", ROOM_B, 331, { ...m, bidder: B, bps: 450, revealedBy: B }),
  ];
}

const base = {
  orderHash: H1, reserveBps: 50, filled: false, filledBy: null, winnerForfeited: false, settledClearingBps: null,
};
/** The index's answer for the same three auctions, as the v2 schema shapes it. */
function indexed() {
  return {
    _meta: { block: { number: 400 }, hasIndexingErrors: false },
    auctions: [
      {
        ...base, id: auctionId(V1, MAKER, H1), room: { id: V1, isLegacy: true }, openedAtBlock: "100",
        committedCount: 2, revealedCount: 1, bestBidder: { id: A }, bestBps: 300, secondBps: 0, clearingBps: 50,
        winnerMarginBps: 250, competition: "SOLE", thin: true, settled: true, settledClearingBps: 50,
        settlementMatchesDerivation: true, makerBond: "0", tlockRound: "0", makerDefaulted: false, makerBondStatus: null,
        bids: [{ bidder: { id: A }, revealedBy: A }, { bidder: { id: B }, revealedBy: null }],
      },
      {
        ...base, id: auctionId(ROOM_A, MAKER, H1), room: { id: ROOM_A, isLegacy: false }, openedAtBlock: "200",
        committedCount: 2, revealedCount: 2, bestBidder: { id: A }, bestBps: 400, secondBps: 250, clearingBps: 250,
        winnerMarginBps: 150, competition: "CONTESTED", thin: false, settled: true, settledClearingBps: 250,
        settlementMatchesDerivation: true, makerBond: "5", tlockRound: "32572490", makerDefaulted: true,
        makerBondStatus: "SLASHED_TO_WINNER",
        bids: [{ bidder: { id: A }, revealedBy: KEEPER }, { bidder: { id: B }, revealedBy: KEEPER }],
      },
      {
        ...base, id: auctionId(ROOM_B, MAKER, H1), room: { id: ROOM_B, isLegacy: false }, openedAtBlock: "300",
        committedCount: 1, revealedCount: 1, bestBidder: { id: B }, bestBps: 450, secondBps: 0, clearingBps: 50,
        winnerMarginBps: 400, competition: "SOLE", thin: true, settled: false, settlementMatchesDerivation: null,
        makerBond: "5", tlockRound: "32572490", makerDefaulted: false, makerBondStatus: "HELD",
        bids: [{ bidder: { id: B }, revealedBy: B }],
      },
    ],
  };
}

test("the same order hash in three rooms, the legacy room among them, agrees field by field", () => {
  const r = compare(rebuild(chain()), indexed());
  assert.deepEqual(r.disagreements, []);
  assert.equal(r.compared, 3);
  assert.equal(r.fieldCount, 3 * FIELDS.length);
});

test("a wrong maker-bond status in one room is reported against that room only", () => {
  const data = indexed();
  data.auctions[1].makerBondStatus = "RETURNED";
  const r = compare(rebuild(chain()), data);
  assert.equal(r.disagreements.length, 1);
  const [d] = r.disagreements;
  assert.equal(d.book, ROOM_A);
  assert.equal(d.field, "makerBondStatus");
  assert.equal(d.replay, "SLASHED_TO_WINNER");
  assert.equal(d.index, "RETURNED");
});

test("revealedBy, makerDefaulted and the room are compared, not assumed", () => {
  const data = indexed();
  data.auctions[1].bids[0].revealedBy = A; // index says A revealed herself; the chain says the keeper did
  data.auctions[1].makerDefaulted = false;
  data.auctions[2].room.id = ROOM_X;
  const fields = compare(rebuild(chain()), data).disagreements.map((d) => d.field).sort();
  assert.deepEqual(fields, ["makerDefaulted", "revealedBy", "room"]);
});

test("an auction the index lacks is behind if it opened after the index's block, missing if before", () => {
  const behind = indexed();
  behind._meta.block.number = 250;
  behind.auctions.pop(); // room B opened at 300, after the index's 250
  const r = compare(rebuild(chain()), behind);
  assert.equal(r.behind, 1);
  assert.deepEqual(r.disagreements, []);

  const missing = indexed();
  missing.auctions.pop();
  const r2 = compare(rebuild(chain()), missing);
  assert.equal(r2.disagreements.length, 1);
  assert.equal(r2.disagreements[0].field, "(entity)");
  assert.equal(r2.disagreements[0].book, ROOM_B);
});

test("indexed auctions in rooms not replayed are counted; a phantom in a replayed room is a disagreement", () => {
  const data = indexed();
  data.auctions.push({ ...data.auctions[2], id: auctionId(ROOM_X, MAKER, H1), room: { id: ROOM_X, isLegacy: false } });
  data.auctions.push({ ...data.auctions[2], id: auctionId(ROOM_B, MAKER, H2), orderHash: H2 });
  const r = compare(rebuild(chain()), data);
  assert.equal(r.otherRooms, 1);
  assert.equal(r.disagreements.length, 1);
  assert.equal(r.disagreements[0].replay, "MISSING from the logs of this room");
});

test("a settled auction whose mapping never ran its own replay is a disagreement", () => {
  const data = indexed();
  data.auctions[0].settlementMatchesDerivation = null;
  const r = compare(rebuild(chain()), data);
  assert.equal(r.disagreements.length, 1);
  assert.equal(r.disagreements[0].field, "settlementMatchesDerivation");
});

// ---------------------------------------------------------------------------------
// fetchIndexed: paging, one block for every page, and the pre-rooms deployment refused
// ---------------------------------------------------------------------------------

const respond = (body) => ({ json: async () => body });

test("fetchIndexed pages by id and pins every page to the block _meta reported", async () => {
  const calls = [];
  const fake = async (_url, init) => {
    const { query, variables } = JSON.parse(init.body);
    calls.push({ query, variables });
    if (query === META_QUERY) return respond({ data: { _meta: { block: { number: 777 }, hasIndexingErrors: false } } });
    const n = variables.last === "0x" ? 1000 : 3;
    const auctions = Array.from({ length: n }, (_, i) => ({ id: "0x" + (variables.last === "0x" ? i : 5000 + i).toString(16).padStart(104, "0") }));
    return respond({ data: { auctions } });
  };
  const data = await fetchIndexed({ fetchImpl: fake, url: "http://local/graphql", key: null });
  assert.equal(data.auctions.length, 1003);
  assert.equal(data._meta.block.number, 777);
  const pages = calls.filter((c) => c.query === PAGE_QUERY);
  assert.equal(pages.length, 2);
  assert.ok(pages.every((p) => p.variables.block === 777), "every page at the same block");
  assert.equal(pages[1].variables.last, data.auctions[999].id, "the second page starts after the first's last id");
});

test("the v0.9 deployment, which has no rooms, is refused by name", async () => {
  const fake = async (_url, init) => {
    const { query } = JSON.parse(init.body);
    if (query === META_QUERY) return respond({ data: { _meta: { block: { number: 1 }, hasIndexingErrors: false } } });
    return respond({ errors: [{ message: 'Type `Auction` has no field `room`' }] });
  };
  await assert.rejects(fetchIndexed({ fetchImpl: fake, url: "http://local/graphql", key: null }), /predates schema 2\.0\.0/);
});

test("the Gateway without a key is refused before any request", async () => {
  await assert.rejects(
    // An empty key, not undefined: undefined falls back to GRAPH_API_KEY from the environment.
    fetchIndexed({ fetchImpl: async () => assert.fail("no request"), url: "https://gateway.thegraph.com/api/x", key: "" }),
    /GRAPH_API_KEY/,
  );
});

// ---------------------------------------------------------------------------------
// PAGE_QUERY against the schema file
// ---------------------------------------------------------------------------------

/** Field names of one entity type in subgraph/schema.graphql. */
function typeFields(schema, name) {
  const m = new RegExp(`type ${name} @entity[^{]*\\{([\\s\\S]*?)\\n\\}`).exec(schema);
  assert.ok(m, `type ${name} in the schema`);
  return new Set([...m[1].matchAll(/^\s*([A-Za-z_]\w*)\s*(?:\([^)]*\))?\s*:/gm)].map((x) => x[1]));
}

/** The fields directly under `auctions(...) {`: PAGE_QUERY puts one per line, indented 4. */
function auctionSelection(query) {
  return query
    .split("\n")
    .filter((l) => /^ {4}[A-Za-z_]/.test(l))
    .map((l) => l.trim().split(/[\s({]/)[0]);
}

test("every field PAGE_QUERY selects exists in subgraph/schema.graphql", () => {
  const schema = readFileSync(new URL("../../subgraph/schema.graphql", import.meta.url), "utf8");
  const auction = typeFields(schema, "Auction");
  const asked = auctionSelection(PAGE_QUERY);
  assert.ok(asked.length >= 20, "parsed the selection: " + asked.join(","));
  for (const f of asked) assert.ok(auction.has(f), `Auction.${f} is not in the schema`);

  const roomFields = typeFields(schema, "Room");
  for (const f of ["id", "isLegacy"]) assert.ok(roomFields.has(f), `Room.${f}`);
  const bidFields = typeFields(schema, "Bid");
  for (const f of ["bidder", "revealedBy"]) assert.ok(bidFields.has(f), `Bid.${f}`);
  assert.match(PAGE_QUERY, /room \{ id isLegacy \}/);
  assert.match(PAGE_QUERY, /bids\(first: 1000\) \{ bidder \{ id \} revealedBy \}/);
});

import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { encodePacked, keccak256 } from "viem";

import {
  auctionId,
  checkMakerBond,
  checkQueue,
  checkRevealedBy,
  checkRooms,
  rebuild,
  rebuildQueues,
} from "../../scripts/verify-run.mjs";

/**
 * THE VERIFIER'S v2 REBUILD, ON SYNTHETIC LOGS.
 *
 * Every event below is shaped like viem's parseEventLogs output for the frozen ABIs in
 * subgraph/abis/: `address` is the Book it came from, `args` the decoded parameters. Each
 * test builds the smallest stream that exercises one rule, and most pair a stream the rule
 * must accept with the one-field change it must refuse. A check that cannot fail on bad
 * data is the failure this file exists to prevent.
 */

const V1 = "0xc4ea91fe700918220423ac307c6b1c59650ffbfe";
const ROOM_A = "0x00000000000000000000000000000000000000a1";
const ROOM_B = "0x00000000000000000000000000000000000000b2";
const MAKER = "0xeebf737f92c8f0d9070f35a7d9baf416923becdf";
const A = "0x70997970c51812dc3a010c7d01b50e0d17dc79c8";
const B = "0x3c44cdddb6a900fa2b585dd299e03d12fa4293bc";
const C = "0x90f79bf6eb2c4f870365e785982e1f101e93b906";
const KEEPER = "0x15d34aaf54267db7d7c367839aaf71a00a2c6a65";
const H1 = "0x" + "11".repeat(32);
const H2 = "0x" + "22".repeat(32);
const H3 = "0x" + "33".repeat(32);
const ZERO = "0x0000000000000000000000000000000000000000";
const CT = "0x" + "ab".repeat(160);

let seq = 0;
const ev = (eventName, address, block, args, logIndex = seq++) => ({
  eventName,
  address,
  blockNumber: BigInt(block),
  logIndex,
  transactionHash: "0x" + String(block).padStart(64, "0"),
  args,
});

// A v2 round: open at 100, commits 101-130, reveals 131-160, exclusive window 161-175.
function v2Open(book, hash, { makerBond = 5n, tlockRound = 32572490n, block = 100 } = {}) {
  return ev("AuctionOpened", book, block, {
    maker: MAKER, orderHash: hash, router: ZERO, tokenIn: ZERO,
    commitEnd: BigInt(block + 30), revealEnd: BigInt(block + 60), exclusiveBlocks: 15n,
    reserveBps: 50, maxBps: 500, bond: 20n,
    makerBond, offerToken: "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913", minOffer: 1000000n, tlockRound,
  });
}
const commit = (book, hash, bidder, idx, block, ciphertext = CT) =>
  ev("BidCommitted", book, block, { maker: MAKER, orderHash: hash, bidder, commitIdx: idx, ciphertext });
const reveal = (book, hash, bidder, bps, block, revealedBy = bidder) =>
  ev("BidRevealed", book, block, { maker: MAKER, orderHash: hash, bidder, bps, revealedBy });
const settle = (book, hash, winner, clearingBps, block, makerDefaulted = false, winnerForfeited = false) =>
  ev("AuctionSettled", book, block, { maker: MAKER, orderHash: hash, winner, clearingBps, winnerForfeited, makerDefaulted });
const makerDefaulted = (book, hash, block) =>
  ev("MakerDefaulted", book, block, { maker: MAKER, orderHash: hash, reason: 1, observed: 0n, required: 1000000n });
const makerBondClaimed = (book, hash, to, slashed, block, amount = 5n) =>
  ev("MakerBondClaimed", book, block, { maker: MAKER, orderHash: hash, to, amount, slashed });
const unrevealed = (book, hash, bidder, recipient, block) =>
  ev("UnrevealedForfeited", book, block, { maker: MAKER, orderHash: hash, bidder, amount: 20n, recipient });

/** Two bidders, sealed, both opened by a keeper; A wins at 400 over B's 250. */
function contestedRound(book, hash, block = 100) {
  return [
    v2Open(book, hash, { block }),
    commit(book, hash, A, 0n, block + 1),
    commit(book, hash, B, 1n, block + 2),
    reveal(book, hash, A, 400, block + 31, KEEPER),
    reveal(book, hash, B, 250, block + 32, KEEPER),
  ];
}

// ---------------------------------------------------------------------------------
// rebuild(): keyed by Book, v2 fields carried, v1 unchanged
// ---------------------------------------------------------------------------------

test("one (maker, orderHash) in two rooms is two auctions, each with its own book", () => {
  // Same order hash on two Books: the replay must not pool their reveals. If it did, B's
  // 450 in room B would displace A's 400 in room A, and room A's REPLAY would fail against
  // a perfectly sound settle().
  const decoded = [
    ...contestedRound(ROOM_A, H1),
    v2Open(ROOM_B, H1),
    commit(ROOM_B, H1, B, 0n, 101),
    reveal(ROOM_B, H1, B, 450, 131),
  ];
  const out = rebuild(decoded);
  assert.equal(out.length, 2);
  const a = out.find((x) => x.book === ROOM_A);
  const b = out.find((x) => x.book === ROOM_B);
  assert.equal(a.id, ROOM_A + "-" + MAKER + "-" + H1);
  assert.equal(a.derived.bestBidder, A);
  assert.equal(a.derived.clearingBps, 250);
  assert.equal(b.derived.bestBidder, B);
  assert.equal(b.derived.competition, "SOLE");
});

test("a v2 open carries the maker bond, offer, timelock round and opener", () => {
  const [a] = rebuild(contestedRound(ROOM_A, H1));
  assert.equal(a.version, "v2");
  assert.equal(a.makerBond, "5");
  assert.equal(a.minOffer, "1000000");
  assert.equal(a.tlockRound, "32572490");
  assert.equal(a.offerToken, "0x833589fcd6edb6e08f4c7c32d4f71b54bda02913");
  assert.equal(a.openedBy, MAKER, "a direct open is the maker's");
  assert.equal(a.openTip, null);
  assert.equal(a.commits[0].ciphertextBytes, 160);
  assert.equal(a.reveals[0].revealedBy, KEEPER);
});

test("a queued open records its opener and tip, and queue events make no phantom auction", () => {
  const decoded = [
    ev("RoundsEnqueued", ROOM_A, 90, { maker: MAKER, fromIndex: 0n, count: 2n }),
    ev("QueuedRoundWithdrawn", ROOM_A, 95, { maker: MAKER, index: 1n, orderHash: H2 }),
    v2Open(ROOM_A, H1),
    ev("QueuedRoundOpened", ROOM_A, 100, { maker: MAKER, orderHash: H1, opener: KEEPER, tip: 7n }),
  ];
  const out = rebuild(decoded);
  assert.equal(out.length, 1, "the withdrawn H2 never opened, so it is not an auction");
  assert.equal(out[0].queued, true);
  assert.equal(out[0].openedBy, KEEPER);
  assert.equal(out[0].openTip, "7");
});

test("a v1 stream rebuilds as before, with the v1 Book's true values in the v2 fields", () => {
  const decoded = [
    ev("AuctionOpened", V1, 100, {
      maker: MAKER, orderHash: H1, router: ZERO, tokenIn: ZERO, commitEnd: 130n, revealEnd: 160n,
      exclusiveBlocks: 15n, reserveBps: 50, maxBps: 500, bond: 20n,
    }),
    ev("BidCommitted", V1, 101, { maker: MAKER, orderHash: H1, bidder: A, commitIdx: 0n }),
    ev("BidCommitted", V1, 102, { maker: MAKER, orderHash: H1, bidder: B, commitIdx: 1n }),
    ev("BidRevealed", V1, 131, { maker: MAKER, orderHash: H1, bidder: A, bps: 300, bond: 20n }),
    ev("AuctionSettled", V1, 180, { maker: MAKER, orderHash: H1, winner: A, clearingBps: 50, winnerForfeited: false }),
    ev("UnrevealedForfeited", V1, 181, { maker: MAKER, orderHash: H1, bidder: B, amount: 20n }),
    ev("ForfeitClaimed", V1, 182, { maker: MAKER, orderHash: H1, amount: 20n }),
  ];
  const [a] = rebuild(decoded);
  assert.equal(a.book, V1);
  assert.equal(a.version, "v1");
  assert.equal(a.makerBond, null);
  assert.equal(a.tlockRound, null);
  assert.equal(a.settledMakerDefaulted, null, "v1's settle emits no such flag");
  assert.equal(a.commits[0].ciphertextBytes, null);
  assert.equal(a.reveals[0].revealedBy, A, "v1 reveal() reads msg.sender, so the bidder revealed");
  assert.equal(a.unrevealedForfeits[0].recipient, MAKER, "v1 paid every unrevealed bond to the maker");
  assert.equal(a.unrevealedForfeited, 1);
  assert.equal(a.forfeitClaimed, true);
  assert.equal(a.forfeitClaims[0].bidder, null, "v1's ForfeitClaimed names no bidder");
  assert.equal(a.derived.clearingBps, 50);
  // None of the v2 checks applies to a v1 record.
  assert.equal(checkMakerBond([a]).ok, null);
  assert.equal(checkRevealedBy([a]).ok, null);
});

test("auctionId is the subgraph's Book ++ keccak256(maker ++ orderHash)", () => {
  const key = keccak256(encodePacked(["address", "bytes32"], [MAKER, H1]));
  assert.equal(auctionId(ROOM_A, MAKER, H1), (ROOM_A + key.slice(2)).toLowerCase());
  assert.equal(auctionId(ROOM_A, MAKER, H1).length, 2 + 52 * 2, "52 bytes");
  assert.notEqual(auctionId(ROOM_A, MAKER, H1), auctionId(ROOM_B, MAKER, H1));
});

// ---------------------------------------------------------------------------------
// REVEALED_BY
// ---------------------------------------------------------------------------------

test("REVEALED_BY: a keeper's reveal on a sealed round passes, and says what it cannot check", () => {
  const r = checkRevealedBy(rebuild(contestedRound(ROOM_A, H1)));
  assert.equal(r.ok, true);
  assert.match(r.detail, /2 reveal\(s\)/);
  assert.match(r.detail, /weaker check/);
});

test("REVEALED_BY: a stranger's reveal on a round with no timelock fails", () => {
  const decoded = [
    v2Open(ROOM_A, H1, { tlockRound: 0n }),
    commit(ROOM_A, H1, A, 0n, 101, "0x"),
    reveal(ROOM_A, H1, A, 400, 131, KEEPER),
  ];
  const r = checkRevealedBy(rebuild(decoded));
  assert.equal(r.ok, false);
  assert.match(r.detail, /tlockRound 0/);
});

test("REVEALED_BY: a stranger's reveal of a commit with no ciphertext fails", () => {
  const decoded = [v2Open(ROOM_A, H1), commit(ROOM_A, H1, A, 0n, 101, "0x"), reveal(ROOM_A, H1, A, 400, 131, KEEPER)];
  const r = checkRevealedBy(rebuild(decoded));
  assert.equal(r.ok, false);
  assert.match(r.detail, /no ciphertext/);
});

test("REVEALED_BY: self-reveals only is n/a, not a pass", () => {
  const decoded = [v2Open(ROOM_A, H1), commit(ROOM_A, H1, A, 0n, 101), reveal(ROOM_A, H1, A, 400, 131)];
  assert.equal(checkRevealedBy(rebuild(decoded)).ok, null);
});

// ---------------------------------------------------------------------------------
// MAKER_BOND, including D-v2-3
// ---------------------------------------------------------------------------------

test("MAKER_BOND: an honest round returns the bond to the maker", () => {
  const decoded = [
    ...contestedRound(ROOM_A, H1),
    settle(ROOM_A, H1, A, 250, 176),
    makerBondClaimed(ROOM_A, H1, MAKER, false, 177),
  ];
  const r = checkMakerBond(rebuild(decoded));
  assert.equal(r.ok, true, r.detail);
  assert.match(r.detail, /1 returned to the maker/);
});

test("MAKER_BOND: a default slashes the bond to the winner, and unrevealed bonds follow it (D-v2-3)", () => {
  const decoded = [
    ...contestedRound(ROOM_A, H1),
    commit(ROOM_A, H1, C, 2n, 103),
    makerDefaulted(ROOM_A, H1, 162),
    settle(ROOM_A, H1, A, 250, 176, true),
    makerBondClaimed(ROOM_A, H1, A, true, 177),
    unrevealed(ROOM_A, H1, C, A, 178),
  ];
  const r = checkMakerBond(rebuild(decoded));
  assert.equal(r.ok, true, r.detail);
  assert.match(r.detail, /1 bond\(s\) slashed to the winner/);
  assert.match(r.detail, /D-v2-3/);
});

test("MAKER_BOND: an unrevealed bond paid to a defaulting maker fails (D-v2-3)", () => {
  const decoded = [
    ...contestedRound(ROOM_A, H1),
    commit(ROOM_A, H1, C, 2n, 103),
    makerDefaulted(ROOM_A, H1, 162),
    settle(ROOM_A, H1, A, 250, 176, true),
    unrevealed(ROOM_A, H1, C, MAKER, 178),
  ];
  const r = checkMakerBond(rebuild(decoded));
  assert.equal(r.ok, false);
  assert.match(r.detail, /should go to the winner/);
});

test("MAKER_BOND: an unrevealed bond is burned on an honest round, and paid to the maker fails", () => {
  const BURN = "0x000000000000000000000000000000000000dead";
  const burned = checkMakerBond(rebuild([
    ...contestedRound(ROOM_A, H1),
    commit(ROOM_A, H1, C, 2n, 103),
    settle(ROOM_A, H1, A, 250, 176),
    unrevealed(ROOM_A, H1, C, BURN, 178),
  ]));
  assert.equal(burned.ok, true, burned.detail);
  assert.match(burned.detail, /each burned/);

  const toMaker = checkMakerBond(rebuild([
    ...contestedRound(ROOM_A, H1),
    commit(ROOM_A, H1, C, 2n, 103),
    settle(ROOM_A, H1, A, 250, 176),
    unrevealed(ROOM_A, H1, C, MAKER, 178),
  ]));
  assert.equal(toMaker.ok, false);
  assert.match(toMaker.detail, /should go to the burn address/);
});

test("MAKER_BOND: a slash with no default, or a return despite one, fails", () => {
  const slashedHonest = [
    ...contestedRound(ROOM_A, H1),
    settle(ROOM_A, H1, A, 250, 176),
    makerBondClaimed(ROOM_A, H1, A, true, 177),
  ];
  assert.equal(checkMakerBond(rebuild(slashedHonest)).ok, false);

  const returnedDespite = [
    ...contestedRound(ROOM_A, H1),
    makerDefaulted(ROOM_A, H1, 162),
    settle(ROOM_A, H1, A, 250, 176, true),
    makerBondClaimed(ROOM_A, H1, MAKER, false, 177),
  ];
  assert.equal(checkMakerBond(rebuild(returnedDespite)).ok, false);
});

test("MAKER_BOND: settle's flag must match whether a MakerDefaulted was emitted", () => {
  const decoded = [...contestedRound(ROOM_A, H1), settle(ROOM_A, H1, A, 250, 176, true)];
  const r = checkMakerBond(rebuild(decoded));
  assert.equal(r.ok, false);
  assert.match(r.detail, /settle emitted makerDefaulted true but no MakerDefaulted/);
});

test("MAKER_BOND: a default outside the winner's window fails", () => {
  // revealEnd is 160 and the window 161..175. checkOffer cannot run at 160 or at 176.
  for (const at of [160, 176]) {
    const decoded = [...contestedRound(ROOM_A, H1), makerDefaulted(ROOM_A, H1, at)];
    const r = checkMakerBond(rebuild(decoded));
    assert.equal(r.ok, false, "block " + at);
    assert.match(r.detail, /outside the window 161\.\.175/);
  }
});

test("MAKER_BOND: a slash beside a winner forfeit fails", () => {
  const decoded = [
    ...contestedRound(ROOM_A, H1),
    makerDefaulted(ROOM_A, H1, 162),
    settle(ROOM_A, H1, A, 250, 176, true, true),
    ev("ForfeitClaimed", ROOM_A, 177, { maker: MAKER, orderHash: H1, bidder: A, amount: 20n }),
  ];
  const r = checkMakerBond(rebuild(decoded));
  assert.equal(r.ok, false);
  assert.match(r.detail, /winnerForfeited and makerDefaulted/);
  assert.match(r.detail, /ForfeitClaimed beside a maker default/);
});

// ---------------------------------------------------------------------------------
// QUEUE
// ---------------------------------------------------------------------------------

/** Three entries, the middle one withdrawn; entries 0 and 2 open in turn. */
function queueStream({ secondOpenAt = 200, settleFirstAt = 190 } = {}) {
  return [
    ev("RoundsEnqueued", ROOM_A, 90, { maker: MAKER, fromIndex: 0n, count: 3n }),
    ev("QueuedRoundWithdrawn", ROOM_A, 91, { maker: MAKER, index: 1n, orderHash: H2 }),
    v2Open(ROOM_A, H1),
    ev("QueuedRoundOpened", ROOM_A, 100, { maker: MAKER, orderHash: H1, opener: KEEPER, tip: 0n }),
    settle(ROOM_A, H1, ZERO, 0, settleFirstAt),
    v2Open(ROOM_A, H3, { block: secondOpenAt }),
    ev("QueuedRoundOpened", ROOM_A, secondOpenAt, { maker: MAKER, orderHash: H3, opener: KEEPER, tip: 0n }),
  ];
}
const k = (i) => ROOM_A + "-" + MAKER + "-" + i;
const facts = (entries, stored = { [H1]: 1, [H3]: 3 }) => ({
  entry: new Map(Object.entries(entries).map(([i, e]) => [k(i), e])),
  storedIndex: new Map(Object.entries(stored).map(([h, v]) => [ROOM_A + "-" + MAKER + "-" + h, v])),
});
const GOOD = { 0: { notBefore: 100, orderHash: H1 }, 2: { notBefore: 200, orderHash: H3 } };

test("rebuildQueues replays _nextQueued: the withdrawn entry is skipped", () => {
  const [q] = rebuildQueues(queueStream());
  assert.deepEqual(q.opens.map((o) => o.index), [0, 2]);
  assert.equal(q.entries.get(1).status, "WITHDRAWN");
  assert.equal(q.head, 3);
  assert.equal(q.partial, false);
});

test("QUEUE: openings at notBefore, in order, after the previous settle, pass", () => {
  const decoded = queueStream();
  const r = checkQueue(rebuildQueues(decoded), rebuild(decoded), facts(GOOD));
  assert.equal(r.ok, true, r.detail);
  assert.match(r.detail, /2 queued opening\(s\)/);
});

test("QUEUE: an opening before its notBefore fails", () => {
  const decoded = queueStream();
  const early = { ...GOOD, 2: { notBefore: 201, orderHash: H3 } };
  const r = checkQueue(rebuildQueues(decoded), rebuild(decoded), facts(early));
  assert.equal(r.ok, false);
  assert.match(r.detail, /before its notBefore 201/);
});

test("QUEUE: an opening before the previous queued round settled fails", () => {
  const decoded = queueStream({ settleFirstAt: 210 });
  const r = checkQueue(rebuildQueues(decoded), rebuild(decoded), facts(GOOD));
  assert.equal(r.ok, false);
  assert.match(r.detail, /before the previous queued round/);
});

test("QUEUE: settleAndOpenNext in one transaction counts as after the settle", () => {
  // Same block: the settle log comes first, then AuctionOpened and QueuedRoundOpened.
  const decoded = queueStream({ settleFirstAt: 200 });
  const r = checkQueue(rebuildQueues(decoded), rebuild(decoded), facts(GOOD));
  assert.equal(r.ok, true, r.detail);
});

test("QUEUE: the replayed index must equal the queueIndex the Book stored", () => {
  const decoded = queueStream();
  const r = checkQueue(rebuildQueues(decoded), rebuild(decoded), facts(GOOD, { [H1]: 1, [H3]: 2 }));
  assert.equal(r.ok, false);
  assert.match(r.detail, /replayed as queueIndex 3 but the Book stored queueIndex 2/);
});

test("QUEUE: opening an order other than the one enqueued at that index fails", () => {
  const decoded = queueStream();
  const swapped = { ...GOOD, 2: { notBefore: 200, orderHash: H2 } };
  const r = checkQueue(rebuildQueues(decoded), rebuild(decoded), facts(swapped));
  assert.equal(r.ok, false);
  assert.match(r.detail, /which the maker enqueued for/);
});

test("QUEUE: nothing opened from a queue is n/a", () => {
  const decoded = [ev("RoundsEnqueued", ROOM_A, 90, { maker: MAKER, fromIndex: 0n, count: 1n })];
  assert.equal(checkQueue(rebuildQueues(decoded), [], facts({})).ok, null);
});

test("QUEUE: a queue that began before the scan is marked partial, not mis-indexed", () => {
  const decoded = [
    ev("RoundsEnqueued", ROOM_A, 90, { maker: MAKER, fromIndex: 4n, count: 1n }),
    v2Open(ROOM_A, H1),
    ev("QueuedRoundOpened", ROOM_A, 100, { maker: MAKER, orderHash: H1, opener: KEEPER, tip: 0n }),
  ];
  const [q] = rebuildQueues(decoded);
  assert.equal(q.partial, true);
  assert.equal(q.opens[0].index, null, "the replay does not guess");
  // With the Book's stored queueIndex the entry is still found and checked.
  const r = checkQueue([q], rebuild(decoded), facts({ 4: { notBefore: 100, orderHash: H1 } }, { [H1]: 5 }));
  assert.equal(r.ok, true, r.detail);
});

// ---------------------------------------------------------------------------------
// ROOMS
// ---------------------------------------------------------------------------------

const room = (book, inviteRoot = "0x" + "0".repeat(64), name = "Glasshouse") => ({
  book, creator: MAKER, inviteRoot, name, createdAtBlock: 10,
});

test("ROOMS: every room with code and the announced root passes", () => {
  const rooms = [room(ROOM_A), room(ROOM_B, "0x" + "ee".repeat(32), "friends")];
  const r = checkRooms(rooms, {
    code: new Map([[ROOM_A, true], [ROOM_B, true]]),
    inviteRoot: new Map([[ROOM_A, rooms[0].inviteRoot], [ROOM_B, rooms[1].inviteRoot]]),
    count: 2,
  });
  assert.equal(r.ok, true, r.detail);
  assert.match(r.detail, /0 \(public\)/);
});

test("ROOMS: a root that differs from the event, a Book with no code, or missing rooms fail", () => {
  const rooms = [room(ROOM_A)];
  const base = { code: new Map([[ROOM_A, true]]), inviteRoot: new Map([[ROOM_A, rooms[0].inviteRoot]]), count: 1 };
  assert.equal(checkRooms(rooms, { ...base, inviteRoot: new Map([[ROOM_A, "0x" + "ee".repeat(32)]]) }).ok, false);
  assert.equal(checkRooms(rooms, { ...base, code: new Map([[ROOM_A, false]]) }).ok, false);
  const missing = checkRooms(rooms, { ...base, count: 3 });
  assert.equal(missing.ok, false);
  assert.match(missing.detail, /factory reports 3 room\(s\) but 1/);
  assert.equal(checkRooms([], base).ok, null);
});

// ---------------------------------------------------------------------------------
// RECORDED: the Phase 7 fork rehearsal's own logs (test/js/vectors/v2-fork-rehearsal.json)
// ---------------------------------------------------------------------------------

/**
 * Real events emitted by the v2 Book on a local anvil fork of Base, decoded with the frozen
 * ABI and stored with the chain facts verify-run read at the same head. Three queued
 * rounds, every bid sealed and opened by a keeper with revealFor, two fills by the winner,
 * and one maker default whose bond the winner collected. The synthetic tests above pin each
 * rule; these pin that the rules hold on what the contract really emits.
 */
function recorded() {
  const j = JSON.parse(readFileSync(new URL("./vectors/v2-fork-rehearsal.json", import.meta.url), "utf8"));
  const map = (o) => new Map(Object.entries(o));
  return {
    ...j,
    roomFacts: { code: map(j.facts.code), inviteRoot: map(j.facts.inviteRoot), count: j.facts.count },
    queueFacts: { entry: map(j.facts.entry), storedIndex: map(j.facts.storedIndex) },
  };
}

test("recorded fork run: every v2 check passes on what the Book emitted", () => {
  const r = recorded();
  const auctions = rebuild(r.decoded);
  assert.equal(auctions.length, 3);
  assert.ok(auctions.every((a) => a.book === r.rooms[0].book && a.version === "v2" && a.queued));
  for (const a of auctions) {
    assert.equal(a.derived.bestBidder, a.settledWinner, "replayed winner is settle()'s");
    assert.equal(a.derived.clearingBps, a.settledClearingBps, "replayed price is settle()'s");
  }
  const defaulted = auctions.filter((a) => a.makerDefault);
  assert.equal(defaulted.length, 1, "round 2's dock inside the window");
  assert.equal(defaulted[0].makerBondClaim.to, defaulted[0].settledWinner);

  for (const [name, res] of [
    ["ROOMS", checkRooms(r.rooms, r.roomFacts)],
    ["REVEALED_BY", checkRevealedBy(auctions)],
    ["MAKER_BOND", checkMakerBond(auctions)],
    ["QUEUE", checkQueue(rebuildQueues(r.decoded), auctions, r.queueFacts)],
  ]) {
    assert.equal(res.ok, true, name + ": " + res.detail);
  }
});

test("recorded fork run: the maker bond routed to the maker instead fails", () => {
  const r = recorded();
  const tampered = r.decoded.map((e) =>
    e.eventName === "MakerBondClaimed" && e.args.slashed
      ? { ...e, args: { ...e.args, to: e.args.maker, slashed: false } }
      : e,
  );
  assert.equal(checkMakerBond(rebuild(tampered)).ok, false);
});

test("recorded fork run: a queued round opened before its notBefore fails", () => {
  const r = recorded();
  const entry = new Map(r.queueFacts.entry);
  const [k0, e0] = [...entry][1];
  entry.set(k0, { ...e0, notBefore: e0.notBefore + 1_000 });
  const res = checkQueue(rebuildQueues(r.decoded), rebuild(r.decoded), { ...r.queueFacts, entry });
  assert.equal(res.ok, false);
  assert.match(res.detail, /before its notBefore/);
});

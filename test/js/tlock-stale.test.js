import { test } from "node:test";
import assert from "node:assert/strict";

import { BASE_BLOCK_SECONDS, TlockError, roundAt, timeOfRound, tlockStaleness } from "../../web/lib/tlock.ts";

/**
 * D-v2-13: A QUEUED ROUND'S DRAND ROUND CAN BE PUBLIC BEFORE ITS COMMITS CLOSE.
 *
 * `tlockRound` is fixed at `enqueue`, from when the maker expected `openNext`. A round
 * opened late keeps it, so the beacon can come out while bids are still being taken, and
 * every ciphertext sealed to it is readable as it lands. tlockStaleness() is the one check
 * the keeper and the site both run before sealing; these pin its boundary and the case
 * that motivated it.
 */

const M = 12; // config/drand.json margins.advocated.M
const C = 30; // advocated commitBlocks

test("the boundary: published exactly at commitEnd's timestamp is stale", () => {
  const round = 32_600_000;
  const at = timeOfRound(round);
  // commitEnd is block 1000; a ref 10 blocks earlier puts commitEnd at `at` exactly.
  const ref = { number: 990, timestamp: at - 10 * BASE_BLOCK_SECONDS };
  const r = tlockStaleness(round, 1000, ref);
  assert.equal(r.commitEndAt, at);
  assert.equal(r.publishedAt, at);
  assert.equal(r.margin, 0);
  assert.equal(r.stale, true, "at commitEnd is already too late: a commit in that block is readable");
});

test("the boundary: published one second after commitEnd's timestamp is sealable", () => {
  const round = 32_600_000;
  const at = timeOfRound(round);
  const ref = { number: 990, timestamp: at - 1 - 10 * BASE_BLOCK_SECONDS };
  const r = tlockStaleness(round, 1000, ref);
  assert.equal(r.commitEndAt, at - 1);
  assert.equal(r.margin, 1);
  assert.equal(r.stale, false);
});

test("published before commitEnd is stale, by however much", () => {
  const round = 32_600_000;
  const at = timeOfRound(round);
  const r = tlockStaleness(round, 1000n, { number: 1000n, timestamp: BigInt(at + 70) });
  assert.equal(r.margin, -70);
  assert.equal(r.stale, true);
});

test("§4.3: the answer does not depend on which block the caller measured from", () => {
  // Block number to timestamp is exact on Base, so the opening block, the head, or
  // commitEnd itself all give the same commitEnd timestamp.
  const openBlock = 51_000_000;
  const openTs = 1_790_000_001;
  const commitEnd = openBlock + C;
  const round = roundAt(openTs + 2 * (C + 1) + M);
  const answers = [0, 7, C, C + 5].map((d) =>
    tlockStaleness(round, commitEnd, { number: openBlock + d, timestamp: openTs + 2 * d }),
  );
  for (const a of answers) assert.deepEqual(a, answers[0]);
  assert.equal(answers[0].commitEndAt, openTs + 2 * C);
});

/**
 * The case that raised D-v2-13. The keeper enqueues with tlockRound = roundAt(T + M), T the
 * predicted timestamp of commitEnd + 1 for an open AT notBefore (§4.3). Opened on time the
 * bid is sealed past commitEnd; opened L blocks late, every block costs 2 s of the margin,
 * and somewhere around L = M / 2 the round goes stale.
 */
function queuedRound({ notBefore, refBlock, refTs, margin = M }) {
  const T = refTs + 2 * (notBefore + C + 1 - refBlock);
  return roundAt(T + margin);
}

test("a queued round opened at notBefore keeps its bids sealed", () => {
  const refBlock = 51_865_661;
  const refTs = 1_790_519_001;
  const notBefore = refBlock + 40;
  const tlockRound = queuedRound({ notBefore, refBlock, refTs });
  const openTs = refTs + 2 * (notBefore - refBlock);
  const r = tlockStaleness(tlockRound, notBefore + C, { number: notBefore, timestamp: openTs });
  assert.equal(r.stale, false);
  // roundAt(T + M) publishes in (T + M - 3, T + M], T = commitEnd + 2 s, so the margin
  // past commitEnd is in (M - 1, M + 2].
  assert.ok(r.margin > M - 1 && r.margin <= M + 2, `margin ${r.margin}`);
});

test("a queued round opened late goes stale, and the keeper must not seal to it", () => {
  const refBlock = 51_865_661;
  const refTs = 1_790_519_001;
  const notBefore = refBlock + 40;
  const tlockRound = queuedRound({ notBefore, refBlock, refTs });

  const verdicts = [];
  for (let late = 0; late <= 12; late++) {
    const openBlock = notBefore + late;
    const openTs = refTs + 2 * (openBlock - refBlock);
    verdicts.push(tlockStaleness(tlockRound, openBlock + C, { number: openBlock, timestamp: openTs }));
  }
  // Monotone: each block late takes exactly 2 s off the margin.
  for (let i = 1; i < verdicts.length; i++) assert.equal(verdicts[i].margin, verdicts[i - 1].margin - 2);
  // Never stale on time, always stale ten blocks late (the Phase 2 rehearsal saw 70 s late).
  assert.equal(verdicts[0].stale, false);
  assert.equal(verdicts[10].stale, true);
  // And the switch happens exactly where the margin reaches zero, not a block either side.
  const firstStale = verdicts.findIndex((v) => v.stale);
  assert.ok(verdicts[firstStale].margin <= 0 && verdicts[firstStale - 1].margin > 0);
  assert.ok(firstStale >= 6 && firstStale <= 7, `went stale ${firstStale} blocks late with M = ${M}`);
});

test("bad input is refused, not guessed at", () => {
  const ref = { number: 1, timestamp: 1_790_000_000 };
  assert.throws(() => tlockStaleness(0, 10, ref), TlockError, "round 0 means no timelock; there is nothing to check");
  assert.throws(() => tlockStaleness(32_600_000, -1, ref), TlockError);
  assert.throws(() => tlockStaleness(32_600_000, 10, { number: 1, timestamp: Number.NaN }), TlockError);
  assert.throws(() => tlockStaleness(32_600_000, 10, ref, 0), TlockError);
});

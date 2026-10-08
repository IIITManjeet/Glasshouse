import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { randomBytes } from "node:crypto";

import { CIPHERTEXT_LEN, TlockError, decrypt, encrypt, roundAt, timeOfRound, tlockStaleness } from "../../web/lib/tlock.ts";
import {
  bidsToOpen,
  bpsOfSalt,
  commitmentOf,
  openSealedBids,
  roundSpan,
  saltFor,
  scheduleBatch,
  sealBid,
} from "../../scripts/lib/keeper-v2.ts";
import { waitForDrandRound } from "../../scripts/lib/chain.ts";

/**
 * THE v2 KEEPER, THE PARTS THAT NEED NO CHAIN.
 *
 * The keeper's fork session (docs/archive/) shows the whole loop once. These pin the
 * decisions inside it so a change cannot quietly break them between rehearsals: the
 * schedule a batch is enqueued with, the D-v2-13 fallback, which bids the keeper opens,
 * and that one bad ciphertext does not stop it opening the rest.
 *
 * Decryption here is real: salts are sealed with web/lib/tlock.ts to quicknet round
 * 1,000,000 and opened with that round's real signature from the interop vectors.
 */

const vectors = JSON.parse(readFileSync(new URL("./vectors/tlock-js.json", import.meta.url), "utf8"));
const ROUND = 1_000_000;
const SIG = Uint8Array.from(Buffer.from(vectors.signatures[String(ROUND)], "hex"));
const OTHER_SIG = Uint8Array.from(Buffer.from(vectors.signatures[String(ROUND + 1)], "hex"));

const A = "0x00000000000000000000000000000000000000a1";
const B = "0x00000000000000000000000000000000000000b2";
const C = "0x00000000000000000000000000000000000000c3";
const D = "0x00000000000000000000000000000000000000d4";
const hex = (u8) => "0x" + Buffer.from(u8).toString("hex");

const W = { commitBlocks: 30, revealBlocks: 30, exclusiveBlocks: 15 };

// --- salt ---------------------------------------------------------------------------------

test("the salt carries the bid in its top three bytes (§4.4)", () => {
  const r = randomBytes(29);
  const salt = saltFor(400, r);
  assert.equal(salt.length, 66);
  assert.equal(bpsOfSalt(salt), 400);
  assert.equal(salt.slice(8), Buffer.from(r).toString("hex"));
  assert.throws(() => saltFor(1 << 24, r));
  assert.throws(() => saltFor(400, randomBytes(28)));
});

// --- schedule ------------------------------------------------------------------------------

test("a batch is spaced by the round span plus the pause, each sealed past its commitEnd", () => {
  const ref = { number: 1000, timestamp: 1_790_000_000 };
  const slots = scheduleBatch({ ref, firstNotBefore: 1003, count: 4, windows: W, pauseBlocks: 12, marginSeconds: 12 });
  assert.equal(roundSpan(W), 76);
  assert.deepEqual(slots.map((s) => s.notBefore), [1003, 1091, 1179, 1267]);
  for (const s of slots) {
    // Opened exactly at notBefore, every round keeps its bids sealed past commitEnd.
    const openTs = ref.timestamp + 2 * (s.notBefore - ref.number);
    const v = tlockStaleness(s.tlockRound, s.notBefore + W.commitBlocks, { number: s.notBefore, timestamp: openTs });
    assert.equal(v.stale, false);
    assert.equal(v.commitEndAt, s.commitEndAt);
    assert.ok(v.margin > 0 && v.margin <= 14, `margin ${v.margin}`);
    // §4.3's rule, literally: roundAt(timestamp(commitEnd + 1) + M).
    assert.equal(s.tlockRound, roundAt(openTs + 2 * (W.commitBlocks + 1) + 12));
  }
});

test("the pause is the slack that stops one late round making the next one stale", () => {
  const ref = { number: 1000, timestamp: 1_790_000_000 };
  const late = 10;
  for (const [pause, nextStale] of [[0, true], [12, false]]) {
    const [first, second] = scheduleBatch({ ref, firstNotBefore: 1003, count: 2, windows: W, pauseBlocks: pause, marginSeconds: 12 });
    // Round 1 opens `late` blocks late, so it settles `late` blocks late, and round 2 cannot
    // open before that.
    const firstOpen = first.notBefore + late;
    const secondOpen = Math.max(second.notBefore, firstOpen + roundSpan(W));
    const ts = (n) => ref.timestamp + 2 * (n - ref.number);
    assert.equal(tlockStaleness(first.tlockRound, firstOpen + 30, { number: firstOpen, timestamp: ts(firstOpen) }).stale, true);
    assert.equal(
      tlockStaleness(second.tlockRound, secondOpen + 30, { number: secondOpen, timestamp: ts(secondOpen) }).stale,
      nextStale,
      `pause ${pause}`,
    );
  }
});

test("a schedule that could not keep bids sealed is refused", () => {
  const ref = { number: 1000, timestamp: 1_790_000_000 };
  assert.throws(() => scheduleBatch({ ref, firstNotBefore: 1000, count: 1, windows: W, marginSeconds: 12 }));
  assert.throws(() => scheduleBatch({ ref, firstNotBefore: 1001, count: 1, windows: W, marginSeconds: 2 }));
});

// --- D-v2-13 fallback ----------------------------------------------------------------------

test("D-v2-13: a stale round gets 160 random bytes, and nothing is encrypted to it", () => {
  const salt = saltFor(150, randomBytes(29));
  const tlockRound = 32_600_000;
  const at = timeOfRound(tlockRound);
  let encrypted = 0;
  const enc = (r, p) => (encrypted++, encrypt(r, p));

  // Published exactly at commitEnd: stale.
  const stale = sealBid({ tlockRound, commitEnd: 100, ref: { number: 100, timestamp: at }, salt, encrypt: enc, randomBytes });
  assert.equal(stale.sealed, false);
  assert.equal(stale.ciphertext.length, CIPHERTEXT_LEN);
  assert.equal(stale.staleness.margin, 0);
  assert.equal(encrypted, 0, "the salt must never be sealed to a public round");

  // One second later: sealed, and it really opens to the salt with the round's signature.
  const fresh = sealBid({ tlockRound: ROUND, commitEnd: 100, ref: { number: 100, timestamp: timeOfRound(ROUND) - 1 }, salt, encrypt: enc, randomBytes });
  assert.equal(fresh.sealed, true);
  assert.equal(encrypted, 1);
  assert.equal(hex(decrypt(SIG, fresh.ciphertext)), salt);
});

test("D-v2-13: a queued round opened late falls back; opened on time it seals", () => {
  const ref = { number: 5000, timestamp: 1_790_000_000 };
  const [slot] = scheduleBatch({ ref, firstNotBefore: 5003, count: 1, windows: W, marginSeconds: 12 });
  const salt = saltFor(150, randomBytes(29));
  const at = (late) => {
    const open = slot.notBefore + late;
    return sealBid({
      tlockRound: slot.tlockRound, commitEnd: open + W.commitBlocks,
      ref: { number: open, timestamp: ref.timestamp + 2 * (open - ref.number) },
      salt, encrypt: () => new Uint8Array(CIPHERTEXT_LEN), randomBytes,
    });
  };
  assert.equal(at(0).sealed, true);
  assert.equal(at(1).sealed, true);
  assert.equal(at(10).sealed, false);
});

// --- which bids to open ---------------------------------------------------------------------

test("only unrevealed bids with a ciphertext are opened, once each, in commit order", () => {
  const ct = "0x" + "11".repeat(160);
  const committed = [
    { bidder: B, commitIdx: 1, ciphertext: ct },
    { bidder: A, commitIdx: 0, ciphertext: ct },
    { bidder: C, commitIdx: 2, ciphertext: "0x" }, // a round without a timelock
    { bidder: D, commitIdx: 3, ciphertext: ct }, // already revealed by someone
    { bidder: B, commitIdx: 1, ciphertext: ct }, // the same log seen twice (overlapping ranges)
  ];
  const onChain = new Map([
    [A, { commitment: "0x01", revealed: false }],
    [B, { commitment: "0x02", revealed: false }],
    [D, { commitment: "0x04", revealed: true }],
  ]);
  const out = bidsToOpen(committed, onChain);
  assert.deepEqual(out.map((b) => b.bidder), [A, B]);
});

test("one bad ciphertext does not stop the others being opened", () => {
  const good = [
    { bidder: A, bps: 400 },
    { bidder: C, bps: 250 },
  ].map(({ bidder, bps }) => ({ bidder, bps, salt: saltFor(bps, randomBytes(29)) }));
  const committed = [
    { bidder: A, commitIdx: 0, ciphertext: hex(encrypt(ROUND, good[0].salt)) },
    { bidder: B, commitIdx: 1, ciphertext: hex(randomBytes(160)) }, // D-v2-13 fallback, or garbage
    { bidder: C, commitIdx: 2, ciphertext: hex(encrypt(ROUND, good[1].salt)) },
    { bidder: D, commitIdx: 3, ciphertext: hex(encrypt(ROUND + 1, good[0].salt)) }, // the wrong round
  ];
  const onChain = new Map([
    [A, { commitment: commitmentOf(A, 400, good[0].salt), revealed: false }],
    [B, { commitment: "0x" + "ab".repeat(32), revealed: false }],
    [C, { commitment: commitmentOf(C, 250, good[1].salt), revealed: false }],
    [D, { commitment: "0x" + "cd".repeat(32), revealed: false }],
  ]);
  const { opened, skipped } = openSealedBids({
    signature: SIG, bids: bidsToOpen(committed, onChain), onChain, reserveBps: 50, maxBps: 500, decrypt,
  });
  assert.deepEqual(opened, [
    { bidder: A, bps: 400, salt: good[0].salt },
    { bidder: C, bps: 250, salt: good[1].salt },
  ]);
  assert.deepEqual(skipped.map((s) => s.bidder), [B, D]);
  for (const s of skipped) assert.match(s.reason, /does not decrypt/);
});

test("a plaintext that opens but would not pass revealFor is skipped, not sent", () => {
  const inRange = saltFor(300, randomBytes(29));
  const outOfRange = saltFor(9000, randomBytes(29));
  const committed = [
    { bidder: A, commitIdx: 0, ciphertext: hex(encrypt(ROUND, inRange)) }, // wrong commitment on chain
    { bidder: B, commitIdx: 1, ciphertext: hex(encrypt(ROUND, outOfRange)) },
  ];
  const onChain = new Map([
    [A, { commitment: commitmentOf(B, 300, inRange), revealed: false }], // bound to another bidder
    [B, { commitment: commitmentOf(B, 9000, outOfRange), revealed: false }],
  ]);
  const { opened, skipped } = openSealedBids({ signature: SIG, bids: committed, onChain, reserveBps: 50, maxBps: 500, decrypt });
  assert.equal(opened.length, 0);
  assert.match(skipped[0].reason, /does not match the commitment/);
  assert.match(skipped[1].reason, /outside 50\.\.500/);
});

test("a decrypt that throws something unexpected is still contained", () => {
  const { opened, skipped } = openSealedBids({
    signature: OTHER_SIG,
    bids: [{ bidder: A, commitIdx: 0, ciphertext: "0x" + "00".repeat(160) }],
    onChain: new Map(),
    reserveBps: 50, maxBps: 500,
    decrypt: () => { throw new TypeError("boom"); },
  });
  assert.equal(opened.length, 0);
  assert.match(skipped[0].reason, /boom/);
});

// --- waiting for the beacon --------------------------------------------------------------------

function fakeClock(start) {
  let t = start;
  return { now: () => t, sleep: async (ms) => { t += ms; } };
}

test("waitForDrandRound sleeps until the round is due, then polls through 425s", async () => {
  const round = 32_600_000;
  const clock = fakeClock(timeOfRound(round) * 1000 - 9_000);
  let asks = 0;
  const sig = await waitForDrandRound(round, {
    ...clock, pollMs: 1000, deadline: clock.now() + 60_000, log: () => {},
    fetchSignature: async (r) => {
      assert.equal(r, round);
      assert.ok(clock.now() >= timeOfRound(round) * 1000, "asked before the round was due");
      if (++asks < 3) throw new TlockError("unavailable", "HTTP 425");
      return SIG;
    },
  });
  assert.equal(sig, SIG);
  assert.equal(asks, 3);
});

test("waitForDrandRound gives up at the deadline with the mirrors' error", async () => {
  const round = 32_600_000;
  const clock = fakeClock(timeOfRound(round) * 1000);
  await assert.rejects(
    waitForDrandRound(round, {
      ...clock, pollMs: 1000, deadline: clock.now() + 5_000, log: () => {},
      fetchSignature: async () => { throw new TlockError("unavailable", "no mirror"); },
    }),
    (e) => e instanceof TlockError && e.code === "unavailable",
  );
  assert.ok(clock.now() <= timeOfRound(round) * 1000 + 5_000);
});

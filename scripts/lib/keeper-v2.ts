import { roundAt, type BlockRef } from "../../web/lib/tlock.ts";

/**
 * THE v2 KEEPER'S DECISIONS, WITHOUT A CHAIN.
 *
 * scripts/keeper.ts sends transactions; this file decides what they carry. Everything here
 * is pure (randomness and crypto are passed in), so test/js/keeper-v2.test.js can pin the
 * parts that would otherwise only be exercised by a fork run: the schedule a batch is
 * enqueued with, the D-v2-13 fallback, which bids the keeper opens, and that one bad
 * ciphertext cannot stop it opening the rest.
 */

// --- sealing and opening, shared with the site --------------------------------------------
//
// saltFor, bpsOfSalt, commitmentOf, sealBid, bidsToOpen and openSealedBids moved to
// web/lib/sealing.ts (Phase 6) so the site and the keeper use one copy.
export {
  saltFor,
  bpsOfSalt,
  commitmentOf,
  sealBid,
  bidsToOpen,
  openSealedBids,
  type Sealed,
  type Committed,
  type OnChainBid,
  type Opened,
  type Skipped,
} from "../../web/lib/sealing.ts";

// --- the batch schedule (§3.2, §4.3, §8.1) ---------------------------------------------

export type Windows = { commitBlocks: number; revealBlocks: number; exclusiveBlocks: number };

/** Blocks from one queued round's open to the first block its successor may open in:
 *  `settle` needs `block > revealEnd + exclusiveBlocks`. */
export const roundSpan = (w: Windows): number => w.commitBlocks + w.revealBlocks + w.exclusiveBlocks + 1;

export type Slot = { notBefore: number; tlockRound: number; commitEndAt: number };

/**
 * When each round of a batch opens and which drand round its bids are sealed to.
 *
 * Round i may open at `firstNotBefore + i * (roundSpan + pauseBlocks)`. Its `tlockRound` is
 * §4.3's `roundAt(T + M)`, with `T = timestamp(commitEnd + 1)` predicted from `ref` for an
 * open exactly at `notBefore` -- which is why the keeper opens at `notBefore` (D-v2-13),
 * and why `pauseBlocks` is also the slack that keeps one late round from making the next
 * one late too.
 */
export function scheduleBatch({
  ref,
  firstNotBefore,
  count,
  windows,
  pauseBlocks = 0,
  marginSeconds,
  blockSeconds = 2,
}: {
  ref: BlockRef;
  firstNotBefore: number;
  count: number;
  windows: Windows;
  pauseBlocks?: number;
  marginSeconds: number;
  blockSeconds?: number;
}): Slot[] {
  const refNumber = Number(ref.number);
  const refTs = Number(ref.timestamp);
  if (firstNotBefore <= refNumber) throw new Error(`the first round must open after block ${refNumber}, not at ${firstNotBefore}`);
  if (marginSeconds < 3) throw new Error(`a margin under one drand period (3 s) can publish before commitEnd on an on-time chain (§4.3)`);
  const step = roundSpan(windows) + pauseBlocks;
  return Array.from({ length: count }, (_, i) => {
    const notBefore = firstNotBefore + i * step;
    const commitEnd = notBefore + windows.commitBlocks;
    const T = refTs + blockSeconds * (commitEnd + 1 - refNumber);
    return { notBefore, tlockRound: roundAt(T + marginSeconds), commitEndAt: T - blockSeconds };
  });
}


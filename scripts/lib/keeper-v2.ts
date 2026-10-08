import { encodePacked, keccak256, toHex, type Hex } from "viem";

import { CIPHERTEXT_LEN, roundAt, tlockStaleness, type BlockRef, type TlockStaleness } from "../../web/lib/tlock.ts";

/**
 * THE v2 KEEPER'S DECISIONS, WITHOUT A CHAIN.
 *
 * scripts/keeper.ts sends transactions; this file decides what they carry. Everything here
 * is pure (randomness and crypto are passed in), so test/js/keeper-v2.test.js can pin the
 * parts that would otherwise only be exercised by a fork run: the schedule a batch is
 * enqueued with, the D-v2-13 fallback, which bids the keeper opens, and that one bad
 * ciphertext cannot stop it opening the rest.
 */

// --- the salt carries the bid (docs/design/v2.md §4.4) -------------------------------------

/** `salt = bps << 232 | 29 random bytes`: the timelock plaintext is the salt alone, and a
 *  decryptor reads `bps` back from its top three bytes. */
export function saltFor(bps: number, random29: Uint8Array): Hex {
  if (!Number.isInteger(bps) || bps < 0 || bps >= 1 << 24) throw new Error(`bps must fit in three bytes, not ${bps}`);
  if (random29.length !== 29) throw new Error(`a salt needs 29 random bytes, not ${random29.length}`);
  return (toHex(bps, { size: 3 }) + toHex(random29).slice(2)) as Hex;
}

/** The bid a salt carries. */
export function bpsOfSalt(salt: Hex | Uint8Array): number {
  const h = typeof salt === "string" ? salt.replace(/^0x/, "") : Array.from(salt, (b) => b.toString(16).padStart(2, "0")).join("");
  if (h.length !== 64) throw new Error(`a salt is 32 bytes, not ${h.length / 2}`);
  return parseInt(h.slice(0, 6), 16);
}

/** `keccak256(abi.encodePacked(bidder, bps, salt))`, the Book's `commitmentFor`. The keeper
 *  still takes its own commitment from the contract; this is for checking a decrypted
 *  plaintext against the commitment on chain without a round trip per bid. */
export function commitmentOf(bidder: Hex, bps: number, salt: Hex): Hex {
  return keccak256(encodePacked(["address", "uint24", "bytes32"], [bidder, bps, salt]));
}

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

// --- sealing the house bid, with the D-v2-13 fallback ----------------------------------------

export type Sealed = {
  /** 160 bytes for `commit`, either way. */
  ciphertext: Uint8Array;
  /** False when the round was stale and `ciphertext` is random: nobody can open it, so the
   *  bidder must reveal it themselves. */
  sealed: boolean;
  staleness: TlockStaleness;
};

/**
 * The ciphertext a bid commits with. When the auction's drand round is published at or
 * before `commitEnd` (D-v2-13, `tlockStaleness`), the salt is NOT encrypted: anyone could
 * read it as it lands. 160 random bytes go in its place so `commit`'s length check passes,
 * and the caller must self-reveal. `encrypt` is not called at all in that case.
 */
export function sealBid({
  tlockRound,
  commitEnd,
  ref,
  salt,
  encrypt,
  randomBytes,
  blockSeconds = 2,
}: {
  tlockRound: number;
  commitEnd: number | bigint;
  ref: BlockRef;
  salt: Hex;
  encrypt: (round: number, plaintext32: Hex) => Uint8Array;
  randomBytes: (n: number) => Uint8Array;
  blockSeconds?: number;
}): Sealed {
  const staleness = tlockStaleness(tlockRound, commitEnd, ref, blockSeconds);
  if (staleness.stale) {
    const ciphertext = randomBytes(CIPHERTEXT_LEN);
    if (ciphertext.length !== CIPHERTEXT_LEN) throw new Error(`randomBytes returned ${ciphertext.length} bytes`);
    return { ciphertext, sealed: false, staleness };
  }
  const ciphertext = encrypt(tlockRound, salt);
  if (ciphertext.length !== CIPHERTEXT_LEN) throw new Error(`encrypt returned ${ciphertext.length} bytes, not ${CIPHERTEXT_LEN}`);
  return { ciphertext, sealed: true, staleness };
}

// --- which bids the keeper opens ------------------------------------------------------------

export type Committed = { bidder: Hex; commitIdx: number; ciphertext: Hex };
export type OnChainBid = { commitment: Hex; revealed: boolean };

/**
 * The bids worth decrypting: every `BidCommitted` of the round that carries a ciphertext and
 * is not revealed yet, once per bidder, in commit order. `onChain` is the Book's `bids()`
 * view per bidder (lower-cased address); a bidder missing from it is treated as unrevealed.
 */
export function bidsToOpen(committed: readonly Committed[], onChain: ReadonlyMap<string, OnChainBid>): Committed[] {
  const seen = new Set<string>();
  return [...committed]
    .sort((a, b) => a.commitIdx - b.commitIdx)
    .filter((c) => {
      const k = c.bidder.toLowerCase();
      if (seen.has(k)) return false;
      seen.add(k);
      if (!c.ciphertext || c.ciphertext === "0x") return false; // no timelock on this bid
      return !onChain.get(k)?.revealed;
    });
}

export type Opened = { bidder: Hex; bps: number; salt: Hex };
export type Skipped = { bidder: Hex; reason: string };

/**
 * Decrypt each bid with the round's verified signature and keep the ones `revealFor` will
 * accept. A ciphertext that does not open (random bytes from the D-v2-13 fallback, garbage,
 * the wrong round), a plaintext whose bid is outside `[reserveBps, maxBps]`, or one that does
 * not match the commitment on chain is skipped with a reason, never thrown: one bad bid must
 * not stop the keeper opening the others (§4.8). Those bidders self-reveal or forfeit, as in v1.
 */
export function openSealedBids({
  signature,
  bids,
  onChain,
  reserveBps,
  maxBps,
  decrypt,
}: {
  signature: Uint8Array;
  bids: readonly Committed[];
  onChain: ReadonlyMap<string, OnChainBid>;
  reserveBps: number;
  maxBps: number;
  decrypt: (signature: Uint8Array, ciphertext: Hex) => Uint8Array;
}): { opened: Opened[]; skipped: Skipped[] } {
  const opened: Opened[] = [];
  const skipped: Skipped[] = [];
  for (const b of bids) {
    let salt: Hex;
    try {
      salt = toHex(decrypt(signature, b.ciphertext));
    } catch (e) {
      skipped.push({ bidder: b.bidder, reason: `does not decrypt (${(e as Error)?.message ?? e})` });
      continue;
    }
    const bps = bpsOfSalt(salt);
    if (bps < reserveBps || bps > maxBps) {
      skipped.push({ bidder: b.bidder, reason: `decrypts to ${bps} bps, outside ${reserveBps}..${maxBps}` });
      continue;
    }
    const want = onChain.get(b.bidder.toLowerCase())?.commitment;
    if (!want || commitmentOf(b.bidder, bps, salt).toLowerCase() !== want.toLowerCase()) {
      skipped.push({ bidder: b.bidder, reason: "plaintext does not match the commitment on chain" });
      continue;
    }
    opened.push({ bidder: b.bidder, bps, salt });
  }
  return { opened, skipped };
}

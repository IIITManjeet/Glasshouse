"use client";

import { useState } from "react";
import { revealForBidder } from "@/lib/bid";
import { readBidV2 } from "@/lib/book-v2";
import { readRpc } from "@/lib/deployments";
import type { RoomAuction } from "@/lib/rooms";
import { bidsToOpen, openSealedBids, type Opened, type Skipped } from "@/lib/sealing";
import { decrypt, fetchSignature, timeOfRound } from "@/lib/tlock";
import { shortHex, useWrite } from "@/lib/useWrite";

/**
 * OPEN THE SEALED BIDS (docs/design/v2.md §4.8, §7).
 *
 * After the commit phase, once the round's drand beacon is out, anyone can decrypt every
 * sealed bid and call `revealFor`. The keeper does this for its own room; this is the same
 * action offered to any visitor -- a bidder who wants their bid opened sooner, or anyone who
 * does not want to rely on the keeper at all.
 *
 * The decryption is the keeper's, line for line: `openSealedBids` from web/lib/sealing.ts.
 * The signature is checked against drand's pinned key before it is used, so a hostile mirror
 * can only fail to help, never feed a wrong plaintext; and a plaintext is offered for
 * `revealFor` only if it matches the bidder's commitment on chain, so the button below can
 * open a bid and cannot change one.
 */
export function OpenSealedBids({ a, book, nowSeconds }: { a: RoomAuction; book: string; nowSeconds: number }) {
  const [state, setState] = useState<
    | { kind: "idle" }
    | { kind: "working" }
    | { kind: "error"; message: string }
    | { kind: "done"; opened: Opened[]; skipped: Skipped[] }
  >({ kind: "idle" });
  const [sent, setSent] = useState<Set<string>>(new Set());
  const write = useWrite<{ txHash: string }>();

  if (a.tlockRound === 0 || !a.logs) return null;
  const publishedAt = timeOfRound(a.tlockRound);
  const unrevealedSealed = a.logs.bids.filter((b) => b.bps === null && b.ciphertext !== "0x").length;
  if (unrevealedSealed === 0) return null;

  if (nowSeconds < publishedAt) {
    return (
      <p className="mt-3 text-[0.78rem] text-ink-faint">
        <span className="tnum">{unrevealedSealed}</span> sealed bid{unrevealedSealed === 1 ? "" : "s"} can be opened by
        anyone once drand round <span className="tnum">{a.tlockRound.toLocaleString("en-US")}</span> is published, in about{" "}
        <span className="tnum">{publishedAt - nowSeconds}</span> s.
      </p>
    );
  }

  async function decryptAll() {
    setState({ kind: "working" });
    try {
      const signature = await fetchSignature(a.tlockRound);
      const rpc = readRpc();
      const committed = a.logs!.bids.map((b) => ({ bidder: b.bidder as `0x${string}`, commitIdx: b.commitIdx, ciphertext: b.ciphertext as `0x${string}` }));
      const onChain = new Map<string, { commitment: `0x${string}`; revealed: boolean }>();
      for (const c of committed) {
        const b = await readBidV2(rpc, book, a.maker, a.orderHash, c.bidder);
        onChain.set(c.bidder.toLowerCase(), { commitment: b.commitment as `0x${string}`, revealed: b.revealed });
      }
      const result = openSealedBids({
        signature,
        bids: bidsToOpen(committed, onChain),
        onChain,
        reserveBps: a.reserveBps,
        maxBps: a.maxBps,
        decrypt: (sig, ct) => decrypt(sig, ct),
      });
      setState({ kind: "done", ...result });
    } catch (e) {
      setState({ kind: "error", message: String((e as Error)?.message ?? e) });
    }
  }

  async function reveal(o: Opened) {
    const r = await write.run(() => revealForBidder({ maker: a.maker, orderHash: a.orderHash, bidder: o.bidder, bps: o.bps, salt: o.salt }));
    if (r) setSent((s) => new Set(s).add(o.bidder.toLowerCase()));
  }

  return (
    <div className="mt-3">
      {state.kind === "done" ? (
        <>
          <p className="text-[0.78rem] text-ink-soft">
            Decrypted with drand round <span className="tnum">{a.tlockRound.toLocaleString("en-US")}</span>&rsquo;s signature,
            checked against the network&rsquo;s key. Each bid below matches its bidder&rsquo;s commitment on chain; opening it
            cannot change it, and the result does not depend on who opens first.
          </p>
          <ul className="mt-2 space-y-2 text-sm">
            {state.opened.map((o) => (
              <li key={o.bidder} className="flex flex-wrap items-center gap-3">
                <span className="tnum">{shortHex(o.bidder)}</span>
                <span className="tnum text-ink">{o.bps} bps</span>
                {sent.has(o.bidder.toLowerCase()) ? (
                  <span className="text-ink-faint">reveal sent</span>
                ) : (
                  <button type="button" className="btn btn-secondary" disabled={write.busy} onClick={() => reveal(o)}>
                    Open this bid
                  </button>
                )}
              </li>
            ))}
            {state.skipped.map((s) => (
              <li key={s.bidder} className="text-[0.78rem] text-ink-faint">
                <span className="tnum">{shortHex(s.bidder)}</span>: not opened, {s.reason}. Only its bidder can reveal it.
              </li>
            ))}
          </ul>
          {state.opened.length === 0 && state.skipped.length === 0 ? (
            <p className="mt-2 text-[0.78rem] text-ink-faint">Every sealed bid has already been opened.</p>
          ) : null}
        </>
      ) : (
        <button type="button" className="btn btn-secondary" disabled={state.kind === "working"} onClick={decryptAll}>
          {state.kind === "working" ? "Fetching the beacon…" : `Open the ${unrevealedSealed} sealed bid${unrevealedSealed === 1 ? "" : "s"}`}
        </button>
      )}
      {state.kind === "error" ? (
        <p role="status" className="mt-2 text-[0.78rem] text-brick">
          Could not open them: {state.message}. If no drand mirror answers, each bidder must reveal their own bid.
        </p>
      ) : null}
      {write.note ? <p role="status" className="mt-2 text-[0.78rem] text-brick">{write.note}</p> : null}
    </div>
  );
}

export default OpenSealedBids;

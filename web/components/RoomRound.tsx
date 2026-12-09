"use client";

import { useEffect, useState } from "react";
import { useAccount } from "wagmi";
import { formatUnits } from "viem";

import { OpenSealedBids } from "@/components/OpenSealedBids";
import { pendingBidInRoom, placeBidInRoom, revealBidInRoom, sendRoundCall, type PlaceBidV2Result, type SealOutcome } from "@/lib/bid";
import { makerDefaultReason } from "@/lib/book-v2";
import { V2 } from "@/lib/deployments";
import { canSettle } from "@/lib/phase";
import { livePhaseV2, type RoomAuction } from "@/lib/rooms";
import { timeOfRound } from "@/lib/tlock";
import { shortHex, txHref, useWrite } from "@/lib/useWrite";

/**
 * ONE ROUND IN A ROOM: ITS TERMS, ITS BIDS, AND THE ONE THING YOU CAN DO TO IT NOW.
 *
 * The v1 round page (`app/round/page.tsx`) and BidPanel serve the live Book on Base and are
 * left alone until v2 replaces it. This card is their v2 counterpart, smaller because the
 * timelock removes most of what BidPanel exists for: with a sealed bid nobody has to come
 * back to reveal in time, so there is no reveal-deadline strip, no secret-recovery flow on
 * the happy path. What it adds is what v2 adds: whose bid was opened by whom, the maker's
 * bond, and the offer check (docs/design/v2.md §7).
 *
 * Every number is read from the room's Book at the head block the board names, or from its
 * logs; the "What produced this" line under the board says which.
 */

const ZERO = "0x0000000000000000000000000000000000000000";

/** An amount in the round's escrow token. WETH has 18 decimals; anything else is shown in
 *  its own base units rather than guessed. */
export function amount(wei: string, token: string | null): string {
  if (token && token.toLowerCase() === V2.weth.toLowerCase()) return `${formatUnits(BigInt(wei), 18)} WETH`;
  return `${BigInt(wei).toLocaleString("en-US")} base units of ${token ? shortHex(token) : "the bond token"}`;
}

function TxLink({ tx, fork, label }: { tx: string | null; fork: boolean; label: string }) {
  if (!tx) return null;
  const href = txHref(tx, fork);
  return href ? (
    <a href={href} target="_blank" rel="noopener" className="tnum text-glass hover:underline">
      {label} ↗
    </a>
  ) : (
    <span className="tnum">{label}</span>
  );
}

function sealSentence(seal: SealOutcome): string {
  if (seal.kind === "sealed") {
    return `Sealed to drand round ${seal.tlockRound.toLocaleString("en-US")}. Anyone can open it once that round is published, ${seal.marginSeconds} s after the commit phase closes. You can still open it yourself.`;
  }
  if (seal.kind === "fallback") {
    return `Not sealed to the timelock: ${seal.reason}. Your bid is private and only this browser can reveal it, so come back in the reveal window and reveal it yourself.`;
  }
  return "This round has no timelock. Reveal it yourself in the reveal window, or the bid does not count.";
}

export function RoomRound({ a, book, head, fork }: { a: RoomAuction; book: string; head: number; fork: boolean }) {
  const { address } = useAccount();
  const me = address?.toLowerCase() ?? null;
  const ph = livePhaseV2(a, head);
  const [bps, setBps] = useState(String(Math.round((a.reserveBps + a.maxBps) / 2)));
  const [seal, setSeal] = useState<SealOutcome | null>(null);
  const [now, setNow] = useState(() => Math.floor(Date.now() / 1000));
  useEffect(() => {
    const id = setInterval(() => setNow(Math.floor(Date.now() / 1000)), 1000);
    return () => clearInterval(id);
  }, []);

  const bid = useWrite<PlaceBidV2Result>();
  const act = useWrite<{ txHash: string }>();

  const record = me ? pendingBidInRoom(a.orderHash, me) : null;
  const myLog = me && a.logs ? a.logs.bids.find((b) => b.bidder.toLowerCase() === me) : undefined;
  const iAmWinner = !!me && !!a.bestBidder && a.bestBidder.toLowerCase() === me;
  const iAmMaker = !!me && a.maker.toLowerCase() === me;
  const bonded = BigInt(a.makerBond) > BigInt(0);

  const blocksLeft =
    ph === "commit" ? a.commitEnd - head : ph === "reveal" ? a.revealEnd - head : ph === "exclusive" ? a.exclusiveEnd - head : 0;

  // --- the one action the phase allows ------------------------------------------------
  let action: React.ReactNode = null;
  if (ph === "commit") {
    if (myLog || (record && record.txHash)) {
      action = seal ? null : <p className="text-[0.78rem] text-ink-soft">Your bid is in this round{record?.sealed === false ? "; only this browser can reveal it" : ""}.</p>;
    } else {
      action = (
        <div className="flex flex-wrap items-end gap-3">
          <label className="text-sm text-ink-soft">
            Your bid, bps
            <input
              className="tnum mt-1 block w-28 border border-rule bg-raised px-2 py-1.5 text-sm text-ink"
              inputMode="numeric"
              value={bps}
              onChange={(e) => setBps(e.target.value)}
            />
          </label>
          <button
            type="button"
            className="btn btn-secondary"
            disabled={bid.busy || !me}
            onClick={async () => {
              const r = await bid.run(() => placeBidInRoom({ maker: a.maker, orderHash: a.orderHash, bps: Number(bps) }));
              if (r) setSeal(r.seal);
            }}
          >
            {bid.stage === "wallet" ? "Confirm in wallet…" : bid.stage === "sent" ? "Waiting for the block…" : "Seal bid"}
          </button>
          <span className="text-[0.74rem] text-ink-faint">
            {a.reserveBps}–{a.maxBps} bps accepted.{" "}
            {a.tlockRound ? "Sealed to the timelock: you do not need to come back to reveal." : "No timelock: you must come back to reveal."}
          </span>
        </div>
      );
    }
  } else if (ph === "reveal") {
    const mineOpen = myLog && myLog.bps === null && record;
    action = (
      <>
        {mineOpen ? (
          <button
            type="button"
            className="btn btn-secondary"
            disabled={act.busy}
            onClick={() => act.run(() => revealBidInRoom({ maker: a.maker, orderHash: a.orderHash }))}
          >
            {record!.sealed === false ? "Reveal my bid (only you can)" : "Reveal my bid now"}
          </button>
        ) : null}
        <OpenSealedBids a={a} book={book} nowSeconds={now} />
      </>
    );
  } else if (ph === "exclusive") {
    action =
      bonded && !a.filled ? (
        <div>
          <p className="text-[0.78rem] text-ink-soft">
            {a.makerDefaulted
              ? "The offer has been checked in this window and found missing; the maker bond goes to the winner at settlement."
              : `Only the winner can fill until block ${a.exclusiveEnd.toLocaleString("en-US")}. Anyone can check that the maker's offer is really there; if it is not, the maker bond goes to the winner.`}
          </p>
          {!a.makerDefaulted ? (
            <button
              type="button"
              className="btn btn-secondary mt-2"
              disabled={act.busy}
              onClick={() => act.run(() => sendRoundCall("checkOffer", { maker: a.maker, orderHash: a.orderHash }))}
            >
              Check the offer
            </button>
          ) : null}
        </div>
      ) : (
        <p className="text-[0.78rem] text-ink-soft">
          {a.filled ? "Filled." : bonded ? "" : "Unbonded maker: there is no offer check on this round."} Only the winner can fill until
          block <span className="tnum">{a.exclusiveEnd.toLocaleString("en-US")}</span>.
        </p>
      );
  } else if (canSettle(a, head)) {
    action = (
      <button
        type="button"
        className="btn btn-secondary"
        disabled={act.busy}
        onClick={() => act.run(() => sendRoundCall("settle", { maker: a.maker, orderHash: a.orderHash }))}
      >
        Settle this round
      </button>
    );
  } else if (a.settled && bonded && !a.makerBondClaimed) {
    // Who may claim: the maker, unless the maker defaulted on a round with a winner (§3.1).
    const toWinner = a.makerDefaulted && !!a.bestBidder;
    const mayClaim = toWinner ? iAmWinner : iAmMaker;
    action = mayClaim ? (
      <button
        type="button"
        className="btn btn-secondary"
        disabled={act.busy}
        onClick={() => act.run(() => sendRoundCall("claimMakerBond", { maker: a.maker, orderHash: a.orderHash }))}
      >
        Claim the maker bond
      </button>
    ) : (
      <p className="text-[0.78rem] text-ink-faint">The maker bond is waiting for the {toWinner ? "winner" : "maker"} to claim it.</p>
    );
  }

  // --- the receipt's v2 lines ----------------------------------------------------------
  const md = a.logs?.makerDefault ?? null;
  const mbc = a.logs?.makerBondClaim ?? null;
  const bondLine = !bonded
    ? "Unbonded maker: the maker escrowed nothing, so nothing could be checked or slashed."
    : !a.settled
      ? `Maker bond ${amount(a.makerBond, a.tokenIn)}, held by the Book.`
      : a.makerDefaulted && a.bestBidder
        ? `Maker bond ${amount(a.makerBond, a.tokenIn)} goes to the winner: the offer was checked in the winner's window and ${md ? makerDefaultReason(md.reason) : "found missing"}.`
        : `Maker bond ${amount(a.makerBond, a.tokenIn)} goes back to the maker: ${a.bestBidder ? "no check found the offer missing in the winner's window" : "the round had no winner"}.`;

  return (
    <article className="card">
      <header className="flex flex-wrap items-baseline justify-between gap-3">
        <h3 className="tnum text-sm text-ink">order {shortHex(a.orderHash)}</h3>
        <span className="flex items-center gap-2">
          <span className="chip">{ph === "open" ? (a.settled ? "settled" : "window over") : ph}</span>
          {blocksLeft > 0 ? <span className="tnum text-[0.78rem] text-ink-faint">{blocksLeft} blocks left</span> : null}
        </span>
      </header>

      <dl className="mt-3 grid grid-cols-2 gap-x-6 gap-y-1 text-[0.8rem] sm:grid-cols-4">
        <dt className="text-ink-faint">Maker</dt>
        <dd className="tnum">{shortHex(a.maker)}{a.logs?.openedBy && a.logs.openedBy.opener.toLowerCase() !== a.maker.toLowerCase() ? <span className="text-ink-faint"> · opened by {shortHex(a.logs.openedBy.opener)}</span> : null}</dd>
        <dt className="text-ink-faint">Bids accepted</dt>
        <dd className="tnum">{a.reserveBps}–{a.maxBps} bps</dd>
        <dt className="text-ink-faint">Bidder bond</dt>
        <dd className="tnum">{BigInt(a.bond) === BigInt(0) ? "0" : amount(a.bond, a.tokenIn)}</dd>
        <dt className="text-ink-faint">Timelock</dt>
        <dd className="tnum">
          {a.tlockRound ? `drand round ${a.tlockRound.toLocaleString("en-US")}${now >= timeOfRound(a.tlockRound) ? ", published" : ""}` : "none"}
        </dd>
      </dl>

      <div className="mt-4">
        <h4 className="text-[0.78rem] text-ink-faint">Bids</h4>
        {a.logs === null ? (
          <p className="mt-1 text-[0.78rem] text-amber">
            The round&rsquo;s logs could not be read, so its bids are not shown. That is a failed read, not an empty round:{" "}
            <span className="tnum">{a.committedCount}</span> committed, per the Book.
          </p>
        ) : a.logs.bids.length === 0 ? (
          <p className="mt-1 text-[0.78rem] text-ink-soft">No bids.</p>
        ) : (
          <ul className="mt-1 space-y-1 text-[0.8rem]">
            {a.logs.bids.map((b) => (
              <li key={b.bidder} className="flex flex-wrap items-center gap-3">
                <span className="tnum">{shortHex(b.bidder)}</span>
                {b.bps === null ? (
                  <span className="hatch inline-block h-3 w-16" aria-label="sealed" title="sealed: a bid exists and cannot be read yet" />
                ) : (
                  <span className="tnum text-ink">{b.bps} bps</span>
                )}
                {b.bps !== null && b.revealedBy && b.revealedBy.toLowerCase() !== b.bidder.toLowerCase() ? (
                  <span className="text-ink-faint">opened by {shortHex(b.revealedBy)}</span>
                ) : null}
                {b.bps === null && b.ciphertext === "0x" ? <span className="text-ink-faint">no timelock</span> : null}
                {a.bestBidder && b.bidder.toLowerCase() === a.bestBidder.toLowerCase() ? <span className="chip">{a.settled ? "winner" : "leading"}</span> : null}
                <TxLink tx={b.commitTx} fork={fork} label="commit" />
              </li>
            ))}
          </ul>
        )}
      </div>

      {a.bestBidder ? (
        <p className="mt-3 text-[0.8rem] text-ink-soft">
          Winner <span className="tnum">{shortHex(a.bestBidder)}</span> at <span className="tnum">{a.bestBps}</span> bps, clears at the
          runner-up&rsquo;s <span className="tnum">{a.clearingBps}</span> bps
          {a.filled ? <> · filled by <span className="tnum">{shortHex(a.filledBy ?? ZERO)}</span></> : a.settled ? " · no fill reported to the Book" : ""}.
        </p>
      ) : null}
      <p className="mt-1 text-[0.8rem] text-ink-soft">
        {bondLine}
        {mbc ? <> Claimed by <span className="tnum">{shortHex(mbc.to)}</span>{mbc.slashed ? " (slashed)" : ""}.</> : null}
      </p>
      {md ? (
        <p className="mt-1 text-[0.8rem] text-amber">
          Offer check failed: {makerDefaultReason(md.reason)} (saw <span className="tnum">{md.observed}</span>, needed{" "}
          <span className="tnum">{md.required}</span>). <TxLink tx={md.tx} fork={fork} label="the check" />
        </p>
      ) : null}

      {action ? <div className="mt-4">{action}</div> : null}
      {bid.result && ph === "commit" ? (
        <p className="mt-2 text-[0.74rem] text-ink-faint">
          <TxLink tx={bid.result.txHash} fork={fork} label={`commit sent · ${shortHex(bid.result.txHash)}`} />{" "}
          {bid.stage === "mined" ? "mined" : "waiting for the block"}
        </p>
      ) : null}
      {seal && bid.stage !== "idle" ? <p className="mt-2 max-w-prose text-[0.78rem] text-ink-soft">{sealSentence(seal)}</p> : null}
      {bid.note ? <p role="status" className="mt-2 text-[0.78rem] text-brick">{bid.note}</p> : null}
      {act.note ? <p role="status" className="mt-2 text-[0.78rem] text-brick">{act.note}</p> : null}
      {act.result && act.stage !== "idle" ? (
        <p className="mt-2 text-[0.74rem] text-ink-faint">
          <TxLink tx={act.result.txHash} fork={fork} label={`sent · ${shortHex(act.result.txHash)}`} />{" "}
          {act.stage === "mined" ? "mined; the board updates on its next read" : "waiting for the block"}
        </p>
      ) : null}
    </article>
  );
}

export default RoomRound;

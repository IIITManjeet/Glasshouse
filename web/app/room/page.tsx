"use client";

import { Suspense, useEffect, useMemo, useState } from "react";
import Link from "next/link";
import { useSearchParams } from "next/navigation";
import { useAccount } from "wagmi";

import { pageBand } from "@/components/PageBand";
import { Loading } from "@/components/Loading";
import { WalletBar } from "@/components/WalletBar";
import { RoomRound } from "@/components/RoomRound";
import { InviteLinks } from "@/components/InviteLink";
import { Refresh } from "@/components/Icon";
import { configure, configureProof, openRoundInRoom, resetConfigure, type OpenRoomRoundResult } from "@/lib/bid";
import { carryParams, isAddressLike, readRpc, readingFork } from "@/lib/deployments";
import { decodeProof, proofFor, storedList, verifyMember } from "@/lib/merkle";
import { ROOM_LOOKBACK_BLOCKS, useRoomBoard } from "@/lib/rooms";
import { shortHex, txHref, useWrite } from "@/lib/useWrite";

/**
 * ONE ROOM: ITS BOARD, ITS DOOR, AND WHO IS ALLOWED THROUGH IT.
 *
 * docs/design/v2.md §7 `/rooms/<book>`. Addressed by query (`/room/?book=0x…&p=…`) because the
 * site is a static export with no server to resolve a path segment; vercel.json rewrites
 * `/rooms/0x…` onto this page so the shareable invite link is the pretty one.
 *
 * MEMBERSHIP IS CHECKED HERE ONLY TO SAVE A WASTED SIGNATURE. The Book checks the proof
 * against `msg.sender` itself (`NotMember`); this page checks the same proof locally first so
 * a visitor on the wrong account is told before the wallet opens, not after. The root it
 * checks against is read from the Book, never taken from the link.
 */
function RoomView() {
  const params = useSearchParams();
  const raw = params.get("book");
  const book = isAddressLike(raw) ? raw : null;
  const board = useRoomBoard(book);
  const { address } = useAccount();
  const me = address?.toLowerCase() ?? null;
  const fork = readingFork();
  const [carry, setCarry] = useState("");
  useEffect(() => setCarry(carryParams()), []);

  // Every write on this page goes to this room's Book, over the same endpoint the board reads.
  useEffect(() => {
    if (!book) return;
    configure({ book, rpc: readRpc() });
    return () => {
      resetConfigure();
    };
  }, [book]);

  const facts = board.state === "ok" ? board.facts : null;
  const fromLink = decodeProof(params.get("p"));
  const list = facts && !facts.isPublic ? storedList(facts.inviteRoot) : null;

  const membership = useMemo(() => {
    if (!facts) return { kind: "unknown" as const };
    if (facts.isPublic) return { kind: "public" as const, proof: [] as string[] };
    if (!me) return { kind: "connect" as const };
    if (fromLink && verifyMember(facts.inviteRoot, me, fromLink)) return { kind: "member" as const, proof: fromLink, via: "link" as const };
    const own = list ? proofFor(list, me) : null;
    if (own) return { kind: "member" as const, proof: own, via: "list" as const };
    if (fromLink) return { kind: "wrong-account" as const };
    return { kind: "no-proof" as const };
  }, [facts, me, fromLink, list]);

  useEffect(() => {
    configureProof(membership.kind === "member" || membership.kind === "public" ? membership.proof : null);
  }, [membership]);

  const open = useWrite<OpenRoomRoundResult>(() => board.refresh());

  if (!book) {
    return <p className="card mt-6 text-sm text-ink-soft">This link names no room. Rooms are listed on <Link href="/rooms" className="text-glass hover:underline">/rooms</Link>.</p>;
  }
  if (board.state === "loading") {
    return <Loading className="mt-6" what="Reading the room" detail={<>Its invite root from the Book, then the rounds opened in it over the last {ROOM_LOOKBACK_BLOCKS.toLocaleString("en-US")} blocks.</>} />;
  }
  if (board.state === "not-a-room") {
    return <p className="card mt-6 text-sm text-ink-soft">{board.message} Rooms are listed on <Link href={`/rooms/${carry ? "?" + carry.slice(1) : ""}`} className="text-glass hover:underline">/rooms</Link>.</p>;
  }
  if (board.state === "error") {
    return <p className="mt-6 border border-brick bg-brick-soft px-3 py-2 text-sm text-brick">Could not read this room: {board.message}</p>;
  }

  const mayAct = membership.kind === "public" || membership.kind === "member";
  const live = board.auctions.filter((a) => !a.settled);
  const done = board.auctions.filter((a) => a.settled);

  return (
    <>
      <div className="mt-4 flex flex-wrap items-center gap-2">
        <span className="chip">{board.facts.isPublic ? "public room" : "invite-only room"}</span>
        <span className={fork ? "chip chip-warn" : "chip chip-live"}>{fork ? "local fork, not Base" : "Base mainnet"}</span>
        <span className="tnum text-[0.78rem] text-ink-faint">Book {book}</span>
      </div>

      <section className="mt-4 max-w-prose text-sm text-ink-soft">
        {membership.kind === "public" ? (
          <p>Anyone can open a round here and anyone can bid.</p>
        ) : membership.kind === "member" ? (
          <p>
            You are on this room&rsquo;s list ({membership.via === "link" ? "your invite link's proof" : "from the list this browser keeps"}, checked against the
            root the Book holds). You can open rounds and bid.
          </p>
        ) : membership.kind === "connect" ? (
          <p>Invite-only. Connect the wallet your invite was made for to open rounds or bid; anyone can read, reveal and settle.</p>
        ) : membership.kind === "wrong-account" ? (
          <p className="text-brick">
            This invite link&rsquo;s proof is not for {shortHex(me!)}. Invites are per address: switch to the account it was made for.
          </p>
        ) : (
          <p>Invite-only, and this browser has no proof for {me ? shortHex(me) : "you"}. Ask the room&rsquo;s creator for your invite link.</p>
        )}
        {!board.facts.isPublic ? (
          <p className="mt-2 text-[0.78rem] text-ink-faint">
            Only the list&rsquo;s root is on chain. Whoever holds the address list can make invites; it is not stored anywhere public.
          </p>
        ) : null}
      </section>

      <div className="mt-4">
        <WalletBar />
      </div>

      {mayAct ? (
        <section className="mt-6">
          <p className="max-w-prose text-[0.78rem] leading-snug text-ink-soft">
            A real sealed-bid round in this room, with no order behind it, so nothing can be filled. Bids are sealed to a
            drand timelock, so bidders do not have to come back to reveal. No maker bond: a bond needs an order shipped to
            Aqua, and this page ships none, so the Book would refuse one (<span className="tnum">NotShipped</span>).
          </p>
          <button
            type="button"
            className="btn btn-primary mt-3"
            disabled={open.busy || !me}
            onClick={() => open.run(() => openRoundInRoom())}
          >
            {open.stage === "wallet" ? "Confirm in wallet…" : open.stage === "sent" ? "Waiting for the block…" : "Open a round in this room"}
          </button>
          {open.result ? (
            <p className="mt-2 text-[0.74rem] text-ink-faint">
              {txHref(open.result.txHash, fork) ? (
                <a href={txHref(open.result.txHash, fork)!} target="_blank" rel="noopener" className="tnum text-glass hover:underline">
                  open sent · {shortHex(open.result.txHash)} ↗
                </a>
              ) : (
                <span className="tnum">open sent · {shortHex(open.result.txHash)}</span>
              )}{" "}
              {open.stage === "mined" ? "mined" : "waiting for the block"}
            </p>
          ) : null}
          {open.note ? <p role="status" className="mt-2 max-w-prose text-[0.78rem] text-brick">{open.note}</p> : null}
        </section>
      ) : null}

      <figure data-src={fork ? "fork" : "chain"} className="mt-8">
        <div className="flex items-center justify-between gap-3">
          <h2 className="font-display text-xl font-semibold text-ink">Rounds</h2>
          <button type="button" onClick={board.refresh} className="btn btn-tertiary">
            <Refresh />
            refresh
          </button>
        </div>
        {board.auctions.length === 0 ? (
          <p className="card mt-3 text-sm text-ink-soft">
            No round has been opened in this room in the last {ROOM_LOOKBACK_BLOCKS.toLocaleString("en-US")} blocks. That was
            read from the room&rsquo;s logs, not assumed{board.complete ? ", back to block 0" : ""}.
          </p>
        ) : (
          <div className="mt-3 space-y-4">
            {[...live, ...done].map((a) => (
              <RoomRound key={a.maker + a.orderHash} a={a} book={book} head={board.head} fork={fork} />
            ))}
          </div>
        )}
        {board.error ? <p className="mt-3 text-[0.78rem] text-amber">Some round logs could not be read: {board.error}</p> : null}
        <figcaption className="mt-3 text-[0.78rem] text-ink-faint">
          <span className="text-ink-soft">What produced this:</span> useRoomBoard() in web/lib/rooms.ts, reading this room&rsquo;s
          GlasshouseBookV2 at {shortHex(book)} directly{fork ? " on a local fork of Base, not mainnet" : " on Base"}: its AuctionOpened
          logs from block {board.scannedFrom.toLocaleString("en-US")}, then auctions(maker, orderHash) for the newest six at block{" "}
          {board.head.toLocaleString("en-US")}, and each round&rsquo;s BidCommitted, BidRevealed, MakerDefaulted, AuctionSettled and
          MakerBondClaimed logs. Clearing prices are max(second-highest revealed bid, reserve), the Book&rsquo;s own rule; the
          receipt lines restate settle&rsquo;s stored flags. Older rounds are history and belong to the subgraph.
        </figcaption>
      </figure>

      {list && !board.facts.isPublic ? (
        <details className="mt-8">
          <summary className="cursor-pointer text-sm text-ink-soft">Invite links (this browser holds the list)</summary>
          <InviteLinks book={book} members={list} carry={carry} />
        </details>
      ) : null}
    </>
  );
}

export default function RoomPage() {
  return (
    <main className="relative" style={pageBand("/art/header-round.webp")}>
      <h1 className="font-display text-3xl font-semibold text-ink">Room</h1>
      <Suspense fallback={<Loading className="mt-6" what="Reading the URL" detail="" />}>
        <RoomView />
      </Suspense>
    </main>
  );
}

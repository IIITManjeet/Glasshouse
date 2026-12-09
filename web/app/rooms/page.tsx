"use client";

import { useEffect, useState } from "react";
import Link from "next/link";

import { pageBand } from "@/components/PageBand";
import { RoomList } from "@/components/RoomList";
import { Loading } from "@/components/Loading";
import { Refresh } from "@/components/Icon";
import { carryParams } from "@/lib/deployments";
import { useRooms } from "@/lib/rooms";

/**
 * /rooms: every room the v2 factory has made (docs/design/v2.md §7).
 *
 * A room is one Book, public or invite-only. The list reads the v2 subgraph when one is
 * configured and the factory's own RoomCreated logs otherwise, and says which. Until the
 * approved deploy (D-v2-11) the factory address is a placeholder, and the page says that
 * rather than "no rooms".
 */
export default function RoomsPage() {
  const rooms = useRooms();
  const [carry, setCarry] = useState("");
  useEffect(() => setCarry(carryParams()), []);

  return (
    <main className="relative" style={pageBand("/art/header-rounds.webp")}>
      <h1 className="font-display text-3xl font-semibold text-ink">Rooms</h1>
      <p className="lede mt-3 max-w-prose text-ink-soft">
        A room is its own auction book: its own rounds, its own escrow, and optionally its own
        invite list. Anyone can make one.
      </p>

      <div className="mt-6 flex flex-wrap items-center gap-3">
        <Link href={`/rooms/new/${carry ? "?" + carry.slice(1) : ""}`} className="btn btn-primary">
          Create a room
        </Link>
        {rooms.state === "ok" || rooms.state === "error" ? (
          <button type="button" onClick={rooms.refresh} className="btn btn-secondary">
            <Refresh />
            refresh
          </button>
        ) : null}
      </div>

      {rooms.state === "not-deployed" ? (
        <p className="card mt-6 max-w-prose text-sm leading-relaxed text-ink-soft">
          Rooms are part of Glasshouse v2, which is not deployed to Base yet. It has been
          rehearsed on a fork and goes to mainnet only once that rehearsal has been read and
          approved (DECISIONS.md D-v2-11). Until then the live board runs on the v1 Book. This is
          a statement about the deployment, not a reading of an empty list.
        </p>
      ) : rooms.state === "loading" ? (
        <Loading className="mt-6" what="Reading rooms" detail={<>From the v2 subgraph if one is configured, else from the factory&rsquo;s RoomCreated logs.</>} />
      ) : rooms.state === "error" ? (
        <p className="mt-6 border border-brick bg-brick-soft px-3 py-2 text-sm text-brick">Could not read the rooms: {rooms.message}</p>
      ) : (
        <>
          {rooms.subgraphError ? (
            <p className="mt-6 border border-amber bg-amber-soft px-3 py-2 text-[0.78rem] text-amber">
              The v2 subgraph did not answer ({rooms.subgraphError}), so this list comes from the factory&rsquo;s logs instead.
            </p>
          ) : null}
          <RoomList rooms={rooms.rooms} source={rooms.source} />
        </>
      )}
    </main>
  );
}

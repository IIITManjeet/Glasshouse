"use client";

import { pageBand } from "@/components/PageBand";
import { RoomCreate } from "@/components/RoomCreate";

/** /rooms/new: make a room. The flow and its reasons are in components/RoomCreate.tsx. */
export default function NewRoomPage() {
  return (
    <main className="relative" style={pageBand("/art/header-rounds.webp")}>
      <h1 className="font-display text-3xl font-semibold text-ink">Create a room</h1>
      <p className="lede mt-3 max-w-prose text-ink-soft">
        One new Book from the factory. Invite-only rooms admit the addresses on your list to
        open rounds and bid; the list itself never goes on chain, only its root.
      </p>
      <RoomCreate />
    </main>
  );
}

"use client";

import Link from "next/link";

import { carryParams, factoryAddress, readingFork } from "@/lib/deployments";
import type { RoomRow, RoomsSource } from "@/lib/rooms";
import { shortHex } from "@/lib/useWrite";

/**
 * EVERY ROOM THE FACTORY HAS MADE.
 *
 * A room is one Book with its own escrow and, optionally, an invite list (docs/design/v2.md
 * §5). The list is deliberately plain: name, public or invite-only, who paid to create it,
 * when, and how many auctions it has had -- the last only when the subgraph is the source,
 * because the factory's logs do not count auctions and a blank is more honest than a scan
 * of every room's history on a visitor's connection.
 *
 * NOT A RANKING. subgraph-design-v2.md's refusal stands here too: a room is a private list,
 * and this table is ordered by creation, not by activity.
 */
export function RoomList({ rooms, source }: { rooms: RoomRow[]; source: RoomsSource }) {
  const fork = readingFork();
  const carry = carryParams();

  const what =
    source.kind === "subgraph"
      ? `The Room entities of the Glasshouse v2 subgraph (NEXT_PUBLIC_SUBGRAPH_V2_URL), indexed as of block ${source.indexedAt.toLocaleString("en-US")}: one row per RoomCreated event from GlasshouseBookFactory, excluding the v1 legacy room. Auction counts are Room.auctionCount, a count of AuctionOpened events in that room.`
      : `RoomCreated logs read directly from GlasshouseBookFactory ${shortHex(factoryAddress())} over eth_getLogs${fork ? " on a local fork of Base, not mainnet" : " on Base"}, as of block ${source.head.toLocaleString("en-US")}. The v2 subgraph was not configured or did not answer, so auction counts are not shown: logs do not count them.${source.complete ? "" : " The scan stopped before the factory's first block, so older rooms may be missing."}`;

  return (
    <figure data-src={source.kind === "subgraph" ? "subgraph" : fork ? "fork" : "chain"} className="mt-6">
      {rooms.length === 0 ? (
        <p className="card text-sm leading-relaxed text-ink-soft">
          The factory has made no rooms yet. That was read, not assumed: the{" "}
          {source.kind === "subgraph" ? "subgraph answered" : "factory's logs were scanned"} and
          contained none.
        </p>
      ) : (
        <div className="overflow-x-auto">
          <table className="w-full text-left text-sm">
            <thead>
              <tr className="text-ink-faint">
                <th className="py-2 pr-4 font-normal">Room</th>
                <th className="py-2 pr-4 font-normal">Access</th>
                <th className="py-2 pr-4 font-normal">Book</th>
                <th className="py-2 pr-4 font-normal">Created by</th>
                <th className="py-2 pr-4 text-right font-normal">Block</th>
                <th className="py-2 text-right font-normal">Auctions</th>
              </tr>
            </thead>
            <tbody>
              {rooms.map((r) => (
                <tr key={r.book} className="border-t border-rule">
                  <td className="py-2 pr-4">
                    <Link href={`/room/?book=${r.book}${carry}`} className="text-glass hover:underline">
                      {r.name || "(unnamed)"}
                    </Link>
                  </td>
                  <td className="py-2 pr-4">
                    <span className="chip">{r.isPublic ? "public" : "invite-only"}</span>
                  </td>
                  <td className="tnum py-2 pr-4">{shortHex(r.book)}</td>
                  <td className="tnum py-2 pr-4">{r.creator ? shortHex(r.creator) : "—"}</td>
                  <td className="tnum py-2 pr-4 text-right">{r.createdAtBlock.toLocaleString("en-US")}</td>
                  <td className="tnum py-2 text-right">{r.auctionCount === null ? "not counted" : r.auctionCount}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
      <figcaption className="mt-3 text-[0.78rem] text-ink-faint">
        <span className="text-ink-soft">What produced this:</span> {what}
      </figcaption>
    </figure>
  );
}

export default RoomList;

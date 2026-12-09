"use client";

// Rooms, for the site: the list, and one room's board.
//
// THE SAME SPLIT AS THE v1 BOARD. The subgraph answers history (every room, every auction a
// room ever had); the chain answers "what is happening right now" (the live phase, the
// countdown, who leads). Neither is a fallback for the other's job. What IS a fallback: when
// the v2 subgraph is not configured, or does not answer, the rooms list comes from the
// factory's own `RoomCreated` logs and a room's auctions from its `AuctionOpened` logs
// (docs/design/v2.md §7), so the pages work with the indexer off. The page always says which
// source it is showing.
//
// A SEPARATE SUBGRAPH URL, ON PURPOSE. NEXT_PUBLIC_SUBGRAPH_URL is the v0.9 deployment the
// live v1 board reads, whose Auction ids are `key(maker, orderHash)`. The v2 schema's ids are
// `book ++ key` and it has Room entities the old one does not. Pointing the v1 board at the
// v2 deployment is a DEPLOY.md step taken after the v2 subgraph is published; until then the
// rooms pages read NEXT_PUBLIC_SUBGRAPH_V2_URL and nothing else changes.

import { useCallback, useEffect, useRef, useState } from "react";

import {
  auctionsOpenedIn,
  readAuctionV2,
  readRoomFacts,
  roomsFromFactory,
  roundLogsV2,
  type ChainRoom,
  type RoomFacts,
  type V2Auction,
  type V2RoundLogs,
} from "./book-v2.ts";
import { chainHead } from "./chain.ts";
import { factoryAddress, isDeployed, readRpc, scanFloor } from "./deployments.ts";
import { phase as computePhase } from "./phase.ts";

const V2_URL = typeof process !== "undefined" ? process.env.NEXT_PUBLIC_SUBGRAPH_V2_URL ?? "" : "";

export const roomsSubgraphConfigured = (): boolean => V2_URL.length > 0;

/** One room in the list, whichever source produced it. */
export type RoomRow = {
  book: string;
  name: string;
  isPublic: boolean;
  creator: string | null;
  inviteRoot: string;
  createdAtBlock: number;
  createdTx: string | null;
  /** From the subgraph only; null when the list came from logs, which do not count. */
  auctionCount: number | null;
};

export type RoomsSource =
  | { kind: "subgraph"; indexedAt: number }
  | { kind: "chain"; head: number; complete: boolean };

export type RoomsState =
  | { state: "not-deployed" }
  | { state: "loading" }
  | { state: "error"; message: string }
  | { state: "ok"; rooms: RoomRow[]; source: RoomsSource; subgraphError: string | null };

const ROOMS_QUERY = `
  query Rooms {
    _meta { block { number } }
    rooms(first: 1000, orderBy: createdAtBlock, orderDirection: asc, where: { isLegacy: false }) {
      id name isPublic inviteRoot createdAtBlock createdTx auctionCount
      creator { id }
    }
  }
`;

type GqlRoom = {
  id: string;
  name: string;
  isPublic: boolean;
  inviteRoot: string;
  createdAtBlock: string;
  createdTx: string | null;
  auctionCount: number;
  creator: { id: string } | null;
};

async function roomsFromSubgraph(): Promise<{ rooms: RoomRow[]; indexedAt: number }> {
  const res = await fetch(V2_URL, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ query: ROOMS_QUERY }),
  });
  if (!res.ok) throw new Error(`the v2 subgraph answered HTTP ${res.status}`);
  const body = await res.json();
  if (body.errors?.length) throw new Error(String(body.errors[0]?.message ?? "query rejected"));
  const rooms = (body.data?.rooms ?? []) as GqlRoom[];
  return {
    indexedAt: Number(body.data?._meta?.block?.number ?? 0),
    rooms: rooms.map((r) => ({
      book: r.id,
      name: r.name,
      isPublic: r.isPublic,
      creator: r.creator?.id ?? null,
      inviteRoot: r.inviteRoot,
      createdAtBlock: Number(r.createdAtBlock),
      createdTx: r.createdTx,
      auctionCount: r.auctionCount,
    })),
  };
}

const fromChainRoom = (r: ChainRoom): RoomRow => ({ ...r, auctionCount: null });

/** The rooms list: the v2 subgraph if configured and answering, else the factory's logs. */
export function useRooms(): RoomsState & { refresh: () => void } {
  const [state, setState] = useState<RoomsState>({ state: "loading" });
  const [nonce, setNonce] = useState(0);
  const refresh = useCallback(() => setNonce((n) => n + 1), []);

  useEffect(() => {
    let cancelled = false;
    const factory = factoryAddress();
    if (!isDeployed(factory)) {
      setState({ state: "not-deployed" });
      return;
    }
    (async () => {
      let subgraphError: string | null = null;
      if (roomsSubgraphConfigured()) {
        try {
          const { rooms, indexedAt } = await roomsFromSubgraph();
          if (!cancelled) setState({ state: "ok", rooms, source: { kind: "subgraph", indexedAt }, subgraphError: null });
          return;
        } catch (e) {
          subgraphError = String((e as Error)?.message ?? e);
        }
      }
      try {
        const { rooms, head, complete } = await roomsFromFactory(readRpc(), factory, scanFloor());
        if (!cancelled) {
          setState({ state: "ok", rooms: rooms.map(fromChainRoom), source: { kind: "chain", head, complete }, subgraphError });
        }
      } catch (e) {
        if (!cancelled) setState({ state: "error", message: String((e as Error)?.message ?? e) });
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [nonce]);

  return { ...state, refresh };
}

// --- one room ------------------------------------------------------------------------------

/** One auction on a room's board: the live struct and what its logs say. */
export type RoomAuction = V2Auction & {
  maker: string;
  orderHash: string;
  openedAtBlock: number;
  openTx: string | null;
  clearingBps: number | null;
  /** null when the log scan failed: "not read", never "no bids". */
  logs: V2RoundLogs | null;
};

export type RoomBoard =
  | { state: "loading" }
  | { state: "not-a-room"; message: string }
  | { state: "error"; message: string }
  | {
      state: "ok";
      facts: RoomFacts;
      head: number;
      auctions: RoomAuction[];
      /** How far back the board looked for auctions, and whether that reached the room's start. */
      scannedFrom: number;
      complete: boolean;
      error: string | null;
    };

/** How far back a room's board looks for `AuctionOpened`: ~3.3 hours of Base blocks. The
 *  board is "what is happening now"; older rounds are history and belong to the subgraph. */
export const ROOM_LOOKBACK_BLOCKS = 6_000;

/** The board shows this many of the newest auctions, read live. */
const ROOM_BOARD_LIMIT = 6;

export function livePhaseV2(a: Pick<V2Auction, "commitEnd" | "revealEnd" | "exclusiveEnd" | "bestBidder">, head: number): string {
  return computePhase({ commitEnd: a.commitEnd, revealEnd: a.revealEnd, exclusiveEnd: a.exclusiveEnd, bestBidder: a.bestBidder }, head);
}

/**
 * One room's board, polled. Tiered like the v1 board: 12 s while a round is mid-flight and
 * the tab is visible, 2 min otherwise, nothing while hidden.
 */
export function useRoomBoard(book: string | null): RoomBoard & { refresh: () => void } {
  const [board, setBoard] = useState<RoomBoard>({ state: "loading" });
  const [nonce, setNonce] = useState(0);
  const refresh = useCallback(() => setNonce((n) => n + 1), []);
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);

  useEffect(() => {
    if (!book) {
      setBoard({ state: "not-a-room", message: "No room address in the link." });
      return;
    }
    let cancelled = false;
    const rpc = readRpc();

    async function tick() {
      if (typeof document !== "undefined" && document.hidden) {
        timer.current = setTimeout(tick, 12_000);
        return;
      }
      let anyLive = false;
      try {
        const facts = await readRoomFacts(rpc, book!);
        if (!facts) {
          if (!cancelled) setBoard({ state: "not-a-room", message: "There is no v2 Book at that address on this chain." });
          return;
        }
        const head = await chainHead(rpc);
        if (head === null) throw new Error("the chain head could not be read");
        const floor = scanFloor() ?? 0;
        const from = Math.max(0, head - ROOM_LOOKBACK_BLOCKS, floor);
        const { opened, complete, scannedFrom } = await auctionsOpenedIn(rpc, book!, from, head, 1);
        const at = "0x" + head.toString(16);
        const auctions: RoomAuction[] = [];
        let error: string | null = null;
        for (const o of opened.slice(0, ROOM_BOARD_LIMIT)) {
          const a = await readAuctionV2(rpc, book!, o.maker, o.orderHash, at);
          if (!a) continue;
          let logs: V2RoundLogs | null = null;
          try {
            logs = await roundLogsV2(rpc, book!, o.orderHash, o.openedAtBlock, Math.min(head, a.exclusiveEnd + 5));
          } catch (e) {
            error = String((e as Error)?.message ?? e);
          }
          auctions.push({
            ...a,
            maker: o.maker,
            orderHash: o.orderHash,
            openedAtBlock: o.openedAtBlock,
            openTx: o.openTx,
            clearingBps: a.bestBidder ? Math.max(a.secondBps, a.reserveBps) : null,
            logs,
          });
        }
        anyLive = auctions.some((a) => livePhaseV2(a, head) !== "open");
        if (!cancelled) setBoard({ state: "ok", facts, head, auctions, scannedFrom, complete: complete || from <= floor, error });
      } catch (e) {
        if (!cancelled) setBoard({ state: "error", message: String((e as Error)?.message ?? e) });
      }
      if (!cancelled) timer.current = setTimeout(tick, anyLive ? 12_000 : 120_000);
    }

    tick();
    const onVisible = () => {
      if (!document.hidden) {
        if (timer.current) clearTimeout(timer.current);
        tick();
      }
    };
    document.addEventListener("visibilitychange", onVisible);
    return () => {
      cancelled = true;
      if (timer.current) clearTimeout(timer.current);
      document.removeEventListener("visibilitychange", onVisible);
    };
  }, [book, nonce]);

  return { ...board, refresh };
}

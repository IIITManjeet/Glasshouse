"use client";

import { useCallback, useEffect, useState } from "react";
import { useWaitForTransactionReceipt } from "wagmi";
import type { TransactionReceipt } from "viem";

import { explainRevert } from "./bid.ts";

/**
 * ONE WRITE, WATCHED TO ITS BLOCK.
 *
 * Every room action (create, open, bid, reveal, reveal for someone, check the offer, settle,
 * claim) is the same four states: idle, waiting on the wallet, sent and waiting for the block,
 * and done or refused. `OpenRound.tsx` spells this out inline for v1; the room pages have
 * eight of them, so it lives here once, with the same three sentences for the three ways it
 * can end badly -- the wallet refused it, the chain rejected it, or this page lost track of
 * it (which is not the same as the transaction failing, and says so).
 */
export type WriteStage = "idle" | "wallet" | "sent" | "mined";

export function useWrite<R extends { txHash: string }>(onMined?: (result: R, receipt: TransactionReceipt) => void) {
  const [stage, setStage] = useState<WriteStage>("idle");
  const [result, setResult] = useState<R | null>(null);
  const [note, setNote] = useState<string | null>(null);

  const receipt = useWaitForTransactionReceipt({
    hash: (result?.txHash ?? undefined) as `0x${string}` | undefined,
    query: { enabled: !!result },
  });

  useEffect(() => {
    if (!result || stage !== "sent") return;
    if (receipt.status === "error") {
      setStage("idle");
      setNote("The transaction was sent and this page lost track of it. That is a failure of the watch, not necessarily of the transaction: open its hash to see whether it landed.");
      return;
    }
    if (receipt.status !== "success" || !receipt.data) return;
    if (receipt.data.status === "reverted") {
      setStage("idle");
      setNote("The transaction was sent and the chain rejected it. Nothing changed beyond the gas it cost.");
      return;
    }
    setStage("mined");
    onMined?.(result, receipt.data);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [result, stage, receipt.status, receipt.data]);

  const run = useCallback(async (fn: () => Promise<R>) => {
    setNote(null);
    setStage("wallet");
    try {
      const r = await fn();
      setResult(r);
      setStage("sent");
      return r;
    } catch (e) {
      setStage("idle");
      setNote(explainRevert(e));
      return null;
    }
  }, []);

  const reset = useCallback(() => {
    setStage("idle");
    setResult(null);
    setNote(null);
  }, []);

  return { stage, result, note, run, reset, busy: stage === "wallet" || stage === "sent" };
}

/** A transaction hash as a short label, linked to Basescan unless the page reads a fork. */
export function txHref(tx: string, fork: boolean): string | null {
  return fork ? null : `https://basescan.org/tx/${tx}`;
}

export const shortHex = (h: string): string => `${h.slice(0, 10)}…${h.slice(-6)}`;

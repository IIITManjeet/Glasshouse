"use client";

import { useEffect, useMemo, useState } from "react";
import Link from "next/link";
import { useAccount, useConnect } from "wagmi";
import { decodeEventLog, type TransactionReceipt } from "viem";

import { useAvailableConnectors } from "@/components/WalletBar";
import { InviteLinks } from "@/components/InviteLink";
import { Wallet } from "@/components/Icon";
import { createRoom } from "@/lib/bid";
import { FACTORY_ABI, ZERO_ROOT } from "@/lib/book-v2";
import { carryParams, factoryAddress, isDeployed, readingFork } from "@/lib/deployments";
import { inviteRoot, parseAddresses, storeList } from "@/lib/merkle";
import { shortHex, txHref, useWrite } from "@/lib/useWrite";

/**
 * MAKE A ROOM: ONE BOOK FROM THE FACTORY, PUBLIC OR INVITE-ONLY.
 *
 * docs/design/v2.md §7 `/rooms/new`. The page builds the invite tree here, in the browser,
 * and shows the root BEFORE the wallet prompt, because the root is the whole of what goes on
 * chain and is immutable: a wrong list is a new room, not an edit.
 *
 * THE LIST IS NOT ON CHAIN. Said above the button, not after. Every invite proof is made from
 * the full list, so the page keeps a copy in this browser (`glasshouse:room:<root>`) and
 * offers it as a file; whoever holds it can make invites, whoever loses it cannot add anyone.
 */

const NAME_MAX_BYTES = 64; // GlasshouseBookFactory.MAX_NAME_LENGTH

function download(name: string, members: readonly string[], root: string) {
  const body = JSON.stringify({ room: name, inviteRoot: root, members }, null, 2);
  const url = URL.createObjectURL(new Blob([body], { type: "application/json" }));
  const a = document.createElement("a");
  a.href = url;
  a.download = `glasshouse-room-${root.slice(2, 10)}.json`;
  a.click();
  URL.revokeObjectURL(url);
}

export function RoomCreate() {
  const [mounted, setMounted] = useState(false);
  const [name, setName] = useState("");
  const [inviteOnly, setInviteOnly] = useState(true);
  const [text, setText] = useState("");
  const [stored, setStored] = useState<boolean | null>(null);
  const [book, setBook] = useState<string | null>(null);

  const { address, isConnected } = useAccount();
  const { connect, status: connectStatus } = useConnect();
  const injected = useAvailableConnectors()[0];
  useEffect(() => setMounted(true), []);

  const factory = mounted ? factoryAddress() : null;
  const fork = mounted && readingFork();
  const carry = mounted ? carryParams() : "";

  const parsed = useMemo(() => parseAddresses(text), [text]);
  const root = useMemo(
    () => (inviteOnly ? (parsed.members.length ? inviteRoot(parsed.members) : null) : ZERO_ROOT),
    [inviteOnly, parsed.members],
  );
  const nameBytes = new TextEncoder().encode(name).length;
  const creatorListed = !inviteOnly || (address ? parsed.members.includes(address.toLowerCase()) : false);

  const write = useWrite<{ txHash: string }>((_r, receipt: TransactionReceipt) => {
    for (const log of receipt.logs) {
      try {
        const e = decodeEventLog({ abi: FACTORY_ABI, data: log.data, topics: log.topics });
        if (e.eventName === "RoomCreated") setBook(e.args.book);
      } catch {
        /* not the factory's event */
      }
    }
  });

  if (!mounted) return <p className="mt-6 text-sm text-ink-faint">Reading wallet state…</p>;

  if (!isDeployed(factory)) {
    return (
      <p className="card mt-6 text-sm leading-relaxed text-ink-soft">
        The room factory is not deployed yet, so a room cannot be created. v2 goes to Base only
        after its fork rehearsal has been read and approved (DECISIONS.md D-v2-11). On a fork,
        add <span className="tnum">?rpc=</span> and <span className="tnum">?factory=</span> to
        this page&rsquo;s address.
      </p>
    );
  }

  if (book) {
    return (
      <section className="card mt-6">
        <h2 className="font-display text-lg font-semibold text-ink">Room created</h2>
        <p className="mt-2 text-sm text-ink-soft">
          Book <span className="tnum">{book}</span>.{" "}
          <Link href={`/room/?book=${book}${carry}`} className="text-glass hover:underline">
            Open the room
          </Link>
        </p>
        {inviteOnly ? (
          <>
            <p className="mt-4 text-sm text-ink-soft">
              One link per member. Each carries that address&rsquo;s proof and is useless to
              anyone else, so they can be sent over any channel.
            </p>
            <InviteLinks book={book} members={parsed.members} carry={carry} />
          </>
        ) : null}
      </section>
    );
  }

  const problems: string[] = [];
  if (nameBytes === 0) problems.push("Give the room a name.");
  if (nameBytes > NAME_MAX_BYTES) problems.push(`The name is ${nameBytes} bytes; the factory takes at most ${NAME_MAX_BYTES}.`);
  if (inviteOnly && parsed.members.length === 0) problems.push("An invite-only room needs at least one address.");
  if (inviteOnly && isConnected && !creatorListed) {
    problems.push("Your own address is not on the list, so you could not open or bid in this room. Add it if you mean to.");
  }

  function send() {
    if (!root || !factory) return;
    if (inviteOnly) {
      setStored(storeList({ root, members: parsed.members }));
    }
    write.run(() => createRoom({ factory, inviteRoot: root, name }));
  }

  return (
    <section className="mt-6 max-w-2xl">
      <label className="block text-sm text-ink-soft" htmlFor="room-name">Name</label>
      <input
        id="room-name"
        className="mt-1 w-full border border-rule bg-raised px-3 py-2 text-sm text-ink"
        value={name}
        maxLength={NAME_MAX_BYTES}
        onChange={(e) => setName(e.target.value)}
        placeholder="Tuesday desk"
      />
      <p className="mt-1 text-[0.74rem] text-ink-faint">Stored only in the creation event, not in the Book. Anyone reading the chain can see it.</p>

      <div className="mt-5 flex gap-2" role="group" aria-label="Who can open rounds and bid">
        <button type="button" className="btn btn-toggle" aria-pressed={inviteOnly} onClick={() => setInviteOnly(true)}>
          Invite-only
        </button>
        <button type="button" className="btn btn-toggle" aria-pressed={!inviteOnly} onClick={() => setInviteOnly(false)}>
          Public
        </button>
      </div>

      {inviteOnly ? (
        <>
          <label className="mt-5 block text-sm text-ink-soft" htmlFor="room-members">
            Members: one address per line. Members open rounds and bid; anyone can still reveal, settle and read.
          </label>
          <textarea
            id="room-members"
            className="tnum mt-1 h-40 w-full border border-rule bg-raised px-3 py-2 text-[0.8rem] text-ink"
            value={text}
            onChange={(e) => setText(e.target.value)}
            placeholder={"0x…\n0x…"}
          />
          <p className="mt-1 text-[0.74rem] text-ink-faint">
            <span className="tnum">{parsed.members.length}</span> address{parsed.members.length === 1 ? "" : "es"}
            {parsed.duplicates ? <>, <span className="tnum">{parsed.duplicates}</span> duplicate{parsed.duplicates === 1 ? "" : "s"} ignored</> : null}
            {parsed.rejected.length ? (
              <span className="text-brick">
                . Not addresses, so left out: <span className="tnum">{parsed.rejected.slice(0, 5).join(", ")}</span>
                {parsed.rejected.length > 5 ? ` and ${parsed.rejected.length - 5} more` : ""}
              </span>
            ) : null}
          </p>
        </>
      ) : (
        <p className="mt-5 text-sm text-ink-soft">
          A public room has root zero: anyone can open a round and anyone can bid, as in the
          public room the house keeper runs.
        </p>
      )}

      {root ? (
        <p className="mt-5 text-sm text-ink-soft">
          Invite root, immutable once created: <span className="tnum break-all text-ink">{root}</span>
        </p>
      ) : null}

      {inviteOnly ? (
        <p className="mt-3 max-w-prose text-[0.78rem] leading-snug text-amber">
          The address list is not on chain; only its root is. Every invite link is made from the
          full list, so keep it. This browser keeps a copy, and you can save it as a file.
          {parsed.members.length && root ? (
            <>
              {" "}
              <button type="button" className="btn btn-tertiary" onClick={() => download(name, parsed.members, root)}>
                save the list
              </button>
            </>
          ) : null}
        </p>
      ) : null}

      {problems.length ? (
        <ul className="mt-4 space-y-1 text-[0.78rem] text-brick">
          {problems.map((p) => (
            <li key={p}>{p}</li>
          ))}
        </ul>
      ) : null}

      <p className="mt-5 text-[0.78rem] text-ink-faint">
        Creating a room deploys one Book (about 14 KB of code); your wallet shows the gas before
        you sign. Factory <span className="tnum">{shortHex(factory!)}</span>
        {fork ? " on a local fork, not Base mainnet" : " on Base"}.
      </p>

      <div className="mt-3">
        {!injected ? (
          <button type="button" disabled className="btn btn-secondary">No wallet found — creating a room needs one</button>
        ) : !isConnected ? (
          <button type="button" className="btn btn-primary" disabled={connectStatus === "pending"} onClick={() => connect({ connector: injected })}>
            <Wallet />
            {connectStatus === "pending" ? "Confirm in wallet…" : "Connect a wallet to create a room"}
          </button>
        ) : (
          <button type="button" className="btn btn-primary" disabled={problems.length > 0 || write.busy} onClick={send}>
            {write.stage === "wallet" ? "Confirm in wallet…" : write.stage === "sent" ? "Waiting for the block…" : "Create the room"}
          </button>
        )}
      </div>

      {write.result ? (
        <p className="mt-2 text-[0.74rem] text-ink-faint">
          {txHref(write.result.txHash, fork) ? (
            <a href={txHref(write.result.txHash, fork)!} target="_blank" rel="noopener" className="tnum text-glass hover:underline">
              create sent · {shortHex(write.result.txHash)} ↗
            </a>
          ) : (
            <span className="tnum">create sent · {shortHex(write.result.txHash)}</span>
          )}
        </p>
      ) : null}
      {stored === false ? (
        <p className="mt-2 text-[0.78rem] text-brick">
          This browser blocked site storage, so it is not keeping the list. Save it as a file before you close this page.
        </p>
      ) : null}
      {write.note ? <p role="status" className="mt-2 max-w-prose text-[0.78rem] text-brick">{write.note}</p> : null}
    </section>
  );
}

export default RoomCreate;

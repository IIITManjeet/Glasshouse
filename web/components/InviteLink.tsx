"use client";

import { Copy } from "@/components/Copy";
import { encodeProof, proofFor } from "@/lib/merkle";
import { shortHex } from "@/lib/useWrite";

/**
 * ONE LINK PER MEMBER, AND EACH LINK IS ONLY ANY USE TO ITS MEMBER.
 *
 * The link carries that address's Merkle proof (`?p=`), and the Book checks the proof against
 * `msg.sender` (docs/design/v2.md §3.3). Forwarded to anyone else, it proves nothing: their
 * leaf is different. So the links can go out over any channel, and the list they were made
 * from is the thing to keep private.
 */
export function inviteHref(origin: string, book: string, members: readonly string[], member: string, carry = ""): string | null {
  const p = proofFor(members, member);
  if (!p) return null;
  return `${origin}/room/?book=${book}&p=${encodeProof(p)}${carry}`;
}

export function InviteLinks({
  book,
  members,
  carry = "",
}: {
  book: string;
  members: readonly string[];
  carry?: string;
}) {
  const origin = typeof window === "undefined" ? "" : window.location.origin;
  return (
    <ul className="mt-3 space-y-2">
      {members.map((m) => {
        const href = inviteHref(origin, book, members, m, carry);
        return (
          <li key={m} className="flex flex-wrap items-center gap-3 text-sm">
            <span className="tnum text-ink">{shortHex(m)}</span>
            {href ? (
              <span className="text-ink-soft">
                invite link
                <Copy text={href} label={`invite link for ${m}`} />
              </span>
            ) : (
              <span className="text-brick">not on the list</span>
            )}
          </li>
        );
      })}
    </ul>
  );
}

export default InviteLinks;

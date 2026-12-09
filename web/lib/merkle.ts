// Invite lists, as the v2 Book checks them.
//
// THE LEAF IS OPENZEPPELIN'S, NOT OURS. `GlasshouseBookV2._requireMember` verifies
// `keccak256(bytes.concat(keccak256(abi.encode(msg.sender))))` against the room's immutable
// root -- the double-hashed leaf of `StandardMerkleTree` with one `address` column. So this
// file builds trees with `@openzeppelin/merkle-tree` and hand-rolls nothing (docs/design/v2.md
// §3.3): a home-made tree that sorted pairs differently would produce a root no proof from
// any other tool could match, and the room would be locked to whoever built it here.
//
// WHAT IS NOT ON CHAIN. Only the root is. The address list is what every proof is made from,
// so whoever holds the list can make invites and whoever loses it cannot add a proof for
// anyone. The create flow offers it as a download and keeps a copy in this browser
// (`glasshouse:room:<root>`); the room page says the list is not on chain, in those words.

import { StandardMerkleTree } from "@openzeppelin/merkle-tree";

const ADDRESS_RE = /^0x[0-9a-fA-F]{40}$/;

export type InviteList = {
  root: string;
  /** Lower-cased, de-duplicated, in the order they were given. */
  members: string[];
};

export type ParsedAddresses = { members: string[]; rejected: string[]; duplicates: number };

/**
 * Addresses from a pasted block: one per line, or separated by commas or spaces. Anything
 * that is not a 20-byte hex address is returned in `rejected` rather than dropped, so the
 * create page can say which lines it ignored instead of quietly building a smaller room.
 */
export function parseAddresses(text: string): ParsedAddresses {
  const seen = new Set<string>();
  const members: string[] = [];
  const rejected: string[] = [];
  let duplicates = 0;
  for (const raw of text.split(/[\s,;]+/)) {
    const t = raw.trim();
    if (!t) continue;
    if (!ADDRESS_RE.test(t)) {
      rejected.push(t);
      continue;
    }
    const k = t.toLowerCase();
    if (seen.has(k)) {
      duplicates++;
      continue;
    }
    seen.add(k);
    members.push(k);
  }
  return { members, rejected, duplicates };
}

function tree(members: readonly string[]) {
  if (members.length === 0) throw new Error("an invite list needs at least one address");
  return StandardMerkleTree.of(members.map((m) => [m.toLowerCase()]), ["address"]);
}

/** The root a room is created with. */
export function inviteRoot(members: readonly string[]): string {
  return tree(members).root;
}

/** One member's proof, or null if the address is not on the list. */
export function proofFor(members: readonly string[], address: string): string[] | null {
  const want = address.toLowerCase();
  const t = tree(members);
  for (const [i, [m]] of t.entries()) {
    if (String(m).toLowerCase() === want) return t.getProof(i);
  }
  return null;
}

/** Whether `proof` admits `address` to the room with `root`, checked the contract's way. */
export function verifyMember(root: string, address: string, proof: readonly string[]): boolean {
  try {
    return StandardMerkleTree.verify(root, ["address"], [address.toLowerCase()], [...proof]);
  } catch {
    return false;
  }
}

// --- invite links -----------------------------------------------------------------------
//
// `?p=` carries the proof as its 32-byte words concatenated into one hex string, which is
// shorter than a JSON array and survives every chat client's link detection. A 64-address
// room is six words, 384 hex characters.

export function encodeProof(proof: readonly string[]): string {
  return proof.map((w) => w.replace(/^0x/, "").toLowerCase()).join("");
}

export function decodeProof(p: string | null | undefined): string[] | null {
  if (p === null || p === undefined) return null;
  const s = p.replace(/^0x/, "");
  if (s === "") return [];
  if (!/^[0-9a-fA-F]+$/.test(s) || s.length % 64 !== 0) return null;
  const out: string[] = [];
  for (let i = 0; i < s.length; i += 64) out.push("0x" + s.slice(i, i + 64).toLowerCase());
  return out;
}

// --- the list, kept in this browser -----------------------------------------------------

const LIST_PREFIX = "glasshouse:room:";

/** Keep the list under its root. False when storage is blocked: the caller must say so. */
export function storeList(list: InviteList): boolean {
  try {
    localStorage.setItem(LIST_PREFIX + list.root.toLowerCase(), JSON.stringify(list.members));
    return true;
  } catch {
    return false;
  }
}

/** The list this browser holds for a root, or null. Checked against the root before use. */
export function storedList(root: string): string[] | null {
  try {
    const raw = localStorage.getItem(LIST_PREFIX + root.toLowerCase());
    if (!raw) return null;
    const members = JSON.parse(raw);
    if (!Array.isArray(members) || !members.every((m) => typeof m === "string" && ADDRESS_RE.test(m))) return null;
    // A list that does not hash to the root is somebody else's, or corrupted: never used.
    return inviteRoot(members).toLowerCase() === root.toLowerCase() ? members : null;
  } catch {
    return null;
  }
}

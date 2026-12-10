// Where the v2 contracts are, for the site.
//
// THE SAME NUMBERS AS config/deployments.json, WRITTEN OUT. The web build's root is web/, so
// it cannot import config/ (the reason web/lib/tlock.ts pins drand's constants rather than
// reading config/drand.json). test/js/deployments.test.js holds the two equal, so a deploy
// that updates the JSON and forgets this file fails a test rather than shipping a site that
// reads the wrong factory.
//
// ZERO MEANS NOT DEPLOYED, AND THE PAGE SAYS SO. Until DEPLOY.md's v2 step 5 runs (only on
// explicit approval, D-v2-11) the factory and the public room are placeholders. A page that
// reads a zero address gets nothing back and must not render "no rooms": it renders
// "v2 is not deployed", which is the true sentence.
//
// `?factory=` and `?room=` override them, for a fork rehearsal, alongside the `?rpc=` every
// chain read already honours. The override is visible in the URL a screenshot carries, which
// is the point: a fork's numbers must never pass as Base mainnet's.

export const ZERO_ADDRESS = "0x0000000000000000000000000000000000000000";

export const V2 = Object.freeze({
  chainId: 8453,
  router: "0x5c3baE054e8b4915a13726B397b1AeA864247DBf",
  aqua: "0x1111113CCf1426A8E30e2bfF5E005d929bF6a90a",
  weth: "0x4200000000000000000000000000000000000006",
  factory: "0x4Dc5824A28958aC7971047bafe1912893AAB1C59",
  publicRoom: "0xB2C83500cac74855da5bBae2FEe92D69A506020d",
  deployBlock: 68425345,
});

const ADDRESS_RE = /^0x[0-9a-fA-F]{40}$/;

export const isAddressLike = (v: unknown): v is string => typeof v === "string" && ADDRESS_RE.test(v);

export const isDeployed = (address: string | null | undefined): boolean =>
  isAddressLike(address) && address.toLowerCase() !== ZERO_ADDRESS;

/** A query parameter that names an address, or null. Read client-side only. */
function addressParam(name: string): string | null {
  if (typeof window === "undefined") return null;
  const v = new URLSearchParams(window.location.search).get(name);
  return isAddressLike(v) ? v : null;
}

/** The factory this page reads: `?factory=` first (a fork), then the deployed one. */
export function factoryAddress(): string {
  return addressParam("factory") ?? V2.factory;
}

/**
 * The lowest block any v2 log scan needs to reach: `?from=` when given, else the deployed
 * factory's block. Null on a fork without `?from=`, where the factory's block is not known
 * here: the caller then scans only recent blocks.
 *
 * WHY A FLOOR MATTERS MOST ON A FORK. Measured on an anvil fork of Base (2026-12-09): a
 * getLogs span that reaches below the fork point is proxied by anvil to the upstream public
 * endpoint, which answered HTTP 429, and the page sat on "Reading" for as long as anvil kept
 * retrying. Nothing v2 exists below the factory's block, so there is nothing to scan there.
 */
export function scanFloor(): number | null {
  if (typeof window !== "undefined") {
    const v = new URLSearchParams(window.location.search).get("from");
    if (v !== null && /^\d+$/.test(v)) return Number(v);
  }
  return addressParam("factory") ? null : V2.deployBlock;
}

/**
 * The read endpoint, by the same rule as `useAuctions.ts`: `?rpc=` exactly as given, then
 * `NEXT_PUBLIC_RPC_URL`, then Base's public endpoint (which `chain.ts` rotates away from
 * when it rate limits; an explicit choice is never rotated).
 */
export function readRpc(): string {
  const configured = typeof process !== "undefined" ? process.env.NEXT_PUBLIC_RPC_URL || null : null;
  const fallback = configured ?? "https://mainnet.base.org";
  if (typeof window === "undefined") return fallback;
  return new URLSearchParams(window.location.search).get("rpc") ?? fallback;
}

/** True when the page is reading a local node: every figure gets a fork chip. */
export function readingFork(): boolean {
  return /127\.0\.0\.1|localhost/.test(readRpc());
}

/**
 * The query string that keeps a fork session a fork session across links. Every link inside
 * the rooms pages appends it, so clicking from /rooms to a room on a fork does not silently
 * land on mainnet's (undeployed) factory.
 */
export function carryParams(): string {
  if (typeof window === "undefined") return "";
  const from = new URLSearchParams(window.location.search);
  const out = new URLSearchParams();
  for (const k of ["rpc", "factory", "from"]) {
    const v = from.get(k);
    if (v) out.set(k, v);
  }
  const s = out.toString();
  return s ? "&" + s : "";
}

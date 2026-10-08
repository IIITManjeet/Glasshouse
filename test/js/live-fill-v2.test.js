import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";

/**
 * THE v2 LIVE FILL MUST NOT EAT A ROUND THE v2 KEEPER IS GOING TO OPEN.
 *
 * The v1 guard (live-order-not-a-keeper-round.test.js) holds the v1 order constant in
 * scripts/run-live-fill.ts against config/rounds.json. On v2 the order is not a constant:
 * test/fork/LiveFillPreflight.t.sol writes it to config/live-fill-v2.json once the public
 * room has an address, and test/fork/GenerateRounds.t.sol writes the keeper's table to
 * config/rounds-v2.json from the same generator. Same hazard, same check, on those files.
 *
 * Until the room is deployed neither file exists, and the test says so instead of passing.
 */

const LIVE = "config/live-fill-v2.json";
const TABLE = "config/rounds-v2.json";
const ready = existsSync(LIVE) && existsSync(TABLE);

test("the v2 live fill's order is not one of the v2 keeper's rounds", { skip: !ready && `${LIVE} and ${TABLE} are written once the v2 room is deployed (DEPLOY.md v2.5)` }, () => {
  const live = JSON.parse(readFileSync(LIVE, "utf8"));
  const table = JSON.parse(readFileSync(TABLE, "utf8"));
  assert.equal(live.book.toLowerCase(), table.book.toLowerCase(), "both files must be built for the same room");
  assert.ok(live.liveRound >= table.rounds.length, `LIVE_ROUND ${live.liveRound} is inside the keeper's ${table.rounds.length} rounds`);
  const clash = table.rounds.find((r) => r.orderHash.toLowerCase() === live.orderHash.toLowerCase());
  assert.equal(clash, undefined, clash && `the live order IS keeper round ${clash.round}; bump LIVE_ROUND in the preflight`);
});

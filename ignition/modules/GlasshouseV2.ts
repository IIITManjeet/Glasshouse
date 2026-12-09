import { buildModule } from "@nomicfoundation/hardhat-ignition/modules";

/**
 * Deploys Glasshouse v2: the room factory, and the public room as its room 0.
 *
 *   GlasshouseBookFactory - no admin, no setter. Its one argument is the Aqua every Book it
 *                           creates reads for the maker-bond offer check
 *                           (docs/design/v2.md §5). On Base that is the official Aqua, and
 *                           `node scripts/preflight.mjs 8453` checks it has code first.
 *
 *   create(0, "Glasshouse") - the public room. There is no special Book: the public room is
 *                           the one with an empty invite root, created first. Its address is
 *                           read from the factory's RoomCreated event and recorded as
 *                           `GlasshouseV2#PublicRoom` in deployed_addresses.json, like the v1
 *                           Book, so the verifier, subgraph and config/deployments.json take
 *                           it from one place.
 *
 * The router is NOT deployed or touched. A room's orders name that room's Book inside the
 * program's 0x2e argument, so the live router serves every room (§2, I-10). It is passed
 * in, though: every Book is pinned to it, so no maker can name a router of its own that
 * reports fills that never happened.
 *
 * The public room's Book is verified with constructor args (bytes32(0), aqua, router): the
 * factory passes exactly those (src/book/GlasshouseBookFactory.sol).
 *
 * Reads `aqua` and `router` from the same parameter files as the v1 module (ignition/
 * parameters/chain-<id>.json, `$global`). A missing parameter fails validation before anything is sent.
 */
export default buildModule("GlasshouseV2", (m) => {
  const aqua = m.getParameter("aqua");
  const router = m.getParameter("router");

  const factory = m.contract("GlasshouseBookFactory", [aqua, router]);

  const create = m.call(
    factory,
    "create",
    ["0x0000000000000000000000000000000000000000000000000000000000000000", "Glasshouse"],
    { id: "CreatePublicRoom" },
  );
  const publicRoomAddress = m.readEventArgument(create, "RoomCreated", "book", {
    id: "PublicRoomAddress",
  });
  const publicRoom = m.contractAt("GlasshouseBookV2", publicRoomAddress, { id: "PublicRoom" });

  return { factory, publicRoom };
});

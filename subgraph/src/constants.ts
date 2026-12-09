import { Address, BigInt } from "@graphprotocol/graph-ts";

// Protocol record constants (docs/design/subgraph-design.md section 3).
export const PROTOCOL_NAME = "Glasshouse";
export const PROTOCOL_SLUG = "glasshouse";
// 2.0.0: rooms. Auction, Bid and ReserveControl ids gained the Book address, which is a
// breaking change for every consumer that builds an id (subgraph-design-v2.md).
export const SCHEMA_VERSION = "2.0.0";
export const SUBGRAPH_VERSION = "2.0.0"; // keep in step with subgraph/package.json "version"
// 0.6.0: ReserveControl is per maker per room, so the reserve window (section 7) is too.
export const METHODOLOGY_VERSION = "0.6.0"; // bump when section 6 or 7 of the design changes

// GlasshouseBook (v1, the legacy room) deploy block on Base mainnet, from
// ignition/deployments/chain-8453/journal.jsonl. Also its manifest startBlock, and the
// earliest block this subgraph indexes, so it stays Protocol.startBlock.
export const START_BLOCK = BigInt.fromI32(50965408);

// PLACEHOLDER until Phase 2 deploys GlasshouseBookFactory (docs/design/v2.md section 9).
// Must equal the factory data source's `source.address` in subgraph.yaml: it is the
// Protocol id, and the v1 handlers have no other way to learn it. The zero address is
// deliberate, so that a build with the placeholder left in cannot be mistaken for a
// real deployment.
export const FACTORY_ADDRESS = Address.fromString("0x0000000000000000000000000000000000000000");

// The legacy room. It emits no RoomCreated, so its label is ours, not the chain's.
export const LEGACY_ROOM_NAME = "Glasshouse v1";

export const SECONDS_PER_DAY = 86400;

export const BIGINT_ZERO = BigInt.zero();

// ---- enum values, as the strings the store expects -----------------------------
// graph codegen does not emit AssemblyScript enums for GraphQL enums, so the values
// are string constants. Keep these identical to schema.graphql.

export namespace Network {
  export const BASE = "BASE";
}

export namespace ProtocolType {
  export const GENERIC = "GENERIC";
}

export namespace ParameterSet {
  export const ADVOCATED = "ADVOCATED";
  export const HUMAN_DEMO = "HUMAN_DEMO";
  export const OTHER = "OTHER";
}

export namespace CompetitionClass {
  export const NONE = "NONE";
  export const SOLE = "SOLE";
  export const CONTESTED = "CONTESTED";
}

export namespace FillPhase {
  export const BIDDING = "BIDDING";
  export const EXCLUSIVE = "EXCLUSIVE";
  export const OPEN = "OPEN";
}

export namespace BondStatus {
  export const HELD = "HELD";
  export const RETURNED = "RETURNED";
  export const FORFEITED_TO_MAKER = "FORFEITED_TO_MAKER";
  export const UNREVEALED_FORFEITED = "UNREVEALED_FORFEITED";
}

export namespace MakerBondStatus {
  export const HELD = "HELD";
  export const RETURNED = "RETURNED";
  export const SLASHED_TO_WINNER = "SLASHED_TO_WINNER";
}

export namespace QueuedRoundStatus {
  export const QUEUED = "QUEUED";
  export const OPENED = "OPENED";
  export const WITHDRAWN = "WITHDRAWN";
}

export namespace Provenance {
  export const TEAM = "TEAM";
  export const INVITED = "INVITED";
  export const UNKNOWN = "UNKNOWN";
}

export namespace EventKind {
  export const AUCTION_OPENED = "AUCTION_OPENED";
  export const BID_COMMITTED = "BID_COMMITTED";
  export const BID_REVEALED = "BID_REVEALED";
  export const AUCTION_FILLED = "AUCTION_FILLED";
  export const AUCTION_SETTLED = "AUCTION_SETTLED";
  export const BOND_CLAIMED = "BOND_CLAIMED";
  export const FORFEIT_CLAIMED = "FORFEIT_CLAIMED";
  export const UNREVEALED_FORFEITED = "UNREVEALED_FORFEITED";
  export const MAKER_DEFAULTED = "MAKER_DEFAULTED";
  export const MAKER_BOND_CLAIMED = "MAKER_BOND_CLAIMED";
  export const QUEUED_ROUND_OPENED = "QUEUED_ROUND_OPENED";
  export const ROOM_CREATED = "ROOM_CREATED";
  export const ROUNDS_ENQUEUED = "ROUNDS_ENQUEUED";
  export const QUEUED_ROUND_WITHDRAWN = "QUEUED_ROUND_WITHDRAWN";
}

// ---- parameter sets -------------------------------------------------------------
// Mirrors config/auction.json. "advocated" is the set Glasshouse argues for (150 s
// total lockup); "humanDemo" only widens the bidding windows so a person has time for
// two wallet signatures. Anything else is labelled OTHER, which is a label and not a
// judgment. If config/auction.json changes, change these and bump METHODOLOGY_VERSION.

export const ADVOCATED_COMMIT_BLOCKS = BigInt.fromI32(30);
export const ADVOCATED_REVEAL_BLOCKS = BigInt.fromI32(30);
export const ADVOCATED_EXCLUSIVE_BLOCKS = BigInt.fromI32(15);
export const ADVOCATED_RESERVE_BPS: i32 = 50;
export const ADVOCATED_MAX_BPS: i32 = 500;

export const HUMAN_DEMO_COMMIT_BLOCKS = BigInt.fromI32(60);
export const HUMAN_DEMO_REVEAL_BLOCKS = BigInt.fromI32(60);
export const HUMAN_DEMO_EXCLUSIVE_BLOCKS = BigInt.fromI32(15);
export const HUMAN_DEMO_RESERVE_BPS: i32 = 50;
export const HUMAN_DEMO_MAX_BPS: i32 = 500;

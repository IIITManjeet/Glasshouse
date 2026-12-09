**Version 2.0.0 - 2026-09-27 - subgraph architecture for rooms. Status: built (Phase 4),
not deployed.**

> **Supersedes §3.2, §4 and §5 of [`subgraph-design.md`](./subgraph-design.md), and amends
> §3.** Id construction, the manifest and the mapping are replaced by §2-§5 below; every
> entity of §3 keeps its meaning, with the additions of §2. §0-§2 and §6-§12 of that
> document still stand, except where §8 below says otherwise. That document stays as the
> v1 record; it is not edited beyond a pointer to this one.

# Glasshouse subgraph design, v2

What this is: the subgraph for Glasshouse v2 as built in Phase 4 of
[`v2.md`](./v2.md) (§6, §11). One subgraph indexes every room the
`GlasshouseBookFactory` creates, through a data source template, and keeps indexing the
deployed v1 `GlasshouseBook` as the legacy room (D-v2-9). The frozen ABIs in
`subgraph/abis/GlasshouseBookV2.json` and `GlasshouseBookFactory.json` are the source of
truth for every event; where `v2.md`'s prose differs, the ABI won, and §8 lists where.

Code: `subgraph/subgraph.yaml`, `schema.graphql`, `src/factory.ts`, `src/book-v2.ts`,
`src/book.ts`, `src/helpers.ts`. Tests: `subgraph/tests/book.test.ts` (the v1 suite, now
the legacy room) and `tests/book-v2.test.ts`.

---

## 1. Manifest

Three sources, one of them a template.

| Name | Kind | Address | ABI | Handlers |
|---|---|---|---|---|
| `GlasshouseBookFactory` | data source | **placeholder** `0x0…0`, startBlock **placeholder** 50965408 | `GlasshouseBookFactory` | `RoomCreated` → `handleRoomCreated` (`src/factory.ts`) |
| `GlasshouseBook` | data source | `0xc4ea91Fe700918220423ac307C6B1c59650FFbfe`, startBlock 50965408 | `GlasshouseBook` (v1), `ERC20` | the eight v1 events, `src/book.ts` |
| `GlasshouseBookV2` | template | none; one instance per `RoomCreated` | `GlasshouseBookV2`, `ERC20` | all thirteen §3.6 events, `src/book-v2.ts` |

The v1 source keeps the name `GlasshouseBook` rather than `v2.md` §6.1's
`GlasshouseBookV1`: renaming it moves the generated-types path and the wasm path and buys
nothing. The template lists `ERC20` because graph-node resolves an `eth_call`'s ABI from
the *calling* data source, and `getOrCreateToken` runs inside it.

**Placeholders for Phase 2.** The factory's `source.address` and `startBlock` in
`subgraph.yaml`, and `FACTORY_ADDRESS` in `src/constants.ts`, which must equal the address
because it is the `Protocol` id and the v1 handlers have no other way to learn it. All
three are marked `PLACEHOLDER`. The zero address indexes nothing, so a build that still
carries it cannot be mistaken for a real deployment.

Still no block handlers and no call handlers (subgraph-design.md §4 reasoning unchanged).

## 2. Schema changes, entity by entity

`schemaVersion` 2.0.0; `methodologyVersion` 0.6.0 (ReserveControl, and so the reserve
window of §7, is per room); `subgraphVersion` 2.0.0, in step with `package.json`.

| Entity | Change |
|---|---|
| `Room` | **New.** `id` = Book address. `protocol`, `factory` (null for legacy), `creator: Account` (null for legacy), `inviteRoot`, `name`, `isPublic` (`inviteRoot == 0`), `isLegacy`, `aqua` (the factory's `aqua()`, one call per room; null for legacy), `createdAtBlock` (the v1 deploy block for legacy), `createdAtTimestamp`/`createdTx` (null for legacy: no event), `auctionCount`, `auctions @derivedFrom`. |
| `Protocol` | `id` = factory address, one per subgraph. New `cumulativeRoomCount` (the legacy room included) and `rooms @derivedFrom`. The legacy room's events count in the same totals. |
| `Auction` | `id` = Book ++ key (52 bytes). New `room`, `makerBond`, `offerToken: Token` (null for legacy), `minOffer`, `tlockRound`, `queueIndex` (as the contract stores it: 0 = direct, else 1-based), `openedBy` (opener for queued rounds, else maker), `openTip` (null for a direct open), `makerDefaulted`, `makerDefaultReason`, `makerDefaultObserved`, `makerDefaultRequired`, `makerDefaultMatchesEvidence` (§5.3), `makerBondStatus` (null when `makerBond == 0`). |
| `Bid` | `id` = auction id ++ bidder (72 bytes). New `ciphertext` (null for plain rounds and legacy), `revealedBy`. |
| `ReserveControl` | `id` = Book ++ maker (40 bytes). New `room`. |
| `Account` | New counters `roomsCreated`, `makerDefaults`, `revealsForOthers`. `reserveControl` (single) becomes `reserveControls` (list), because a maker now has one per room. |
| `BidCommittedEvent` | New `ciphertext`. |
| `BidRevealedEvent` | New `revealedBy`, `selfRevealed`. `actor` is now `revealedBy`: identical to the bidder for every self-reveal, so every legacy row reads as before. |
| `AuctionSettledEvent` | New `makerDefaulted` (false for legacy). |
| `UnrevealedForfeitedEvent` | New `recipient` (the maker; the winner when a v2 maker defaulted). Not in `v2.md` §6.2, but in the frozen ABI. |
| `MakerDefaultedEvent`, `MakerBondClaimedEvent`, `QueuedRoundOpenedEvent` | **New**, implement `AuctionEvent`, so they appear in an auction's timeline. |
| `RoomCreatedEvent`, `RoundsEnqueuedEvent`, `QueuedRoundWithdrawnEvent` | **New**, immutable, not `AuctionEvent`: they name a room, not an auction. |
| `QueuedRound`, `MakerQueue` | **New**, §5.4. Not in `v2.md` §6.2, which listed only `QueuedRoundOpenedEvent`; added so the queue events have somewhere to land. |
| Enums | `EventKind` gains six values; new `MakerBondStatus` (`HELD`, `RETURNED`, `SLASHED_TO_WINNER`) and `QueuedRoundStatus`. |
| `Token`, `ActiveAccount`, `UsageMetricsDailySnapshot`, the other event entities | Unchanged, ids included. |

## 3. Id construction, exactly

Replaces subgraph-design.md §3.2.

| Entity | Id | graph-ts |
|---|---|---|
| `Protocol` | factory address | `FACTORY_ADDRESS` (constant) |
| `Room` | Book address | `roomId(event.address)` |
| `Auction` | Book ++ `keccak256(maker ++ orderHash)` | `auctionId(book, maker, orderHash)`; the last 32 bytes equal the Book's `key()` on either version |
| `Bid` | auction id ++ bidder | `bidId(auctionId, bidder)` |
| `ReserveControl` | Book ++ maker | `reserveControlId(book, maker)` |
| `MakerQueue` | Book ++ maker | `makerQueueId(book, maker)` |
| `QueuedRound` | Book ++ maker ++ index (i32) | `queuedRoundId(book, maker, index)` |
| `Account`, `Token` | address | unchanged |
| any `*Event` | tx hash ++ logIndex | unchanged |
| `UsageMetricsDailySnapshot`, `ActiveAccount` | day, day ++ address | unchanged |

`v2.md` §6.2 left one reading open: whether the id changes apply to the legacy room too,
since the v1 Book alone could never collide. They do. The alternative, v1 ids kept and
v2 ids prefixed, would give one entity type two id shapes and make every consumer branch
on the room before it could build an id; §11 Phase 4 also says the v1 handlers "adopt the
new ids". Only the three ids §6.2 names changed; `Account`, `Token`, event and snapshot ids
did not.

## 4. The factory

`handleRoomCreated` (`src/factory.ts`), source `GlasshouseBookFactory.create()`:

1. `log.critical` if a Room already exists for the Book (plain `CREATE` cannot repeat an
   address, and cannot produce the legacy Book's).
2. Creator's `Account`, `roomsCreated++`.
3. Save the `Room`, with `aqua` from one `try_aqua()` on the factory: every Book it creates
   gets the factory's immutable `aqua`, so this is the Book's.
4. **Then** `GlasshouseBookV2.create(book)`. After the save, so no template handler can see
   an event before its Room exists.
5. `RoomCreatedEvent`; `cumulativeRoomCount++`; usage.

The legacy room has no `RoomCreated`. `getOrCreateRoom` in `helpers.ts` creates it on the
v1 Book's first `AuctionOpened` with `isLegacy: true`, `isPublic: true`, a zero root, the
label `"Glasshouse v1"` (ours, not the chain's), and `createdAtBlock` = its deploy block.
It counts in `cumulativeRoomCount`. v2 handlers use `loadRoom` and `log.critical` on a miss.

## 5. Mapping

### 5.1 One implementation for every Book

`src/book.ts` holds eight exported `record*` functions, one per event both Book versions
emit, taking `ethereum.Event` plus plain values. The v1 handlers and the v2 handlers are
both thin wrappers that read their own event's parameters and call them. The top-2 replay,
the clearing derivation, `settlementMatchesDerivation` and the ReserveControl update
therefore exist once, and the legacy room cannot drift from the rooms after it.

Where v1's event lacks a v2 field, the v1 wrapper passes what is true of the v1 Book, not a
default: `makerBond = 0`, `offerToken = null`, `tlockRound = 0`, `ciphertext = null`,
`revealedBy = bidder` (v1 `reveal()` reads `msg.sender`), `recipient = maker` for an
unrevealed bond, and `makerDefaulted = false` at settle with the self-test of §5.3 not run.
v1's `ForfeitClaimed` still has no bidder and is still joined via `settledWinner`; v2's names
the bidder and is used as given.

### 5.2 revealFor and the ciphertext

`BidRevealed.revealedBy` is `msg.sender`, so it is the bidder for `reveal` and anyone for
`revealFor`. The bid is the bidder's in every count (`bidsRevealed`, the provenance split,
the top-2); the revealer gets `revealsForOthers++` and, if new, `cumulativeUniqueUsers++`,
never `cumulativeUniqueBidders`. Who revealed does not enter the replay: the commitment
binds the bidder.

The ciphertext is **indexed**, verbatim, on `Bid` and `BidCommittedEvent`, per `v2.md`
§6.2: it is what lets a keeper or a stranger find and decrypt every sealed bid of a round
from one query, which is the point of anyone-can-reveal. An empty ciphertext (a plain
round, `tlockRound == 0`) is stored as null, not as `0x`. The Book never stores or checks
the bytes (`v2.md` §3.4, §4.5), and neither does the mapping; it is a record, not a claim.

### 5.3 The maker bond

`MakerDefaulted` sets `makerDefaulted`, the reason, observed and required, and bumps the
maker's `makerDefaults`; its `actor` is `transaction.from`, since `checkOffer` is
permissionless. `MakerBondClaimed` moves `makerBondStatus` from `HELD` to `RETURNED` or
`SLASHED_TO_WINNER` on its `slashed` flag.

`makerDefaultMatchesEvidence`, set at settle, is the second self-test `v2.md` §6.3 asks
for, made non-trivial: it compares the `makerDefaulted` **settle emitted** with whether a
`MakerDefaulted` event **was indexed** for the auction. It is true unless the mapping missed
or invented a default, and a false is left visible. Null before settle and always null in
the legacy room, whose settle emits no such flag.

### 5.4 The queue

`RoundsEnqueued` carries `(maker, fromIndex, count)` and nothing else, so each entry is a
`QueuedRound` with status `QUEUED` and no order hash or tip until it closes. They are not
fetched with `eth_call`: a call reads end-of-block state, and an entry enqueued and opened
in the same block reads back as zeros. `queued(maker, index)` on the Book remains the source
for a pending entry's `notBefore` and parameters. The handler `log.critical`s if `fromIndex`
differs from the entries already indexed, which would mean a missed event.

`QueuedRoundWithdrawn` closes its entry as `WITHDRAWN` with the order hash.

`QueuedRoundOpened` does not carry the index. It is recovered by replaying
`GlasshouseBookV2._nextQueued` (`:558-563`) over the indexed entries: the first entry at or
after `MakerQueue.head` that is still `QUEUED`; the head then becomes that index + 1, as the
contract's `_queueHead` does (`:546`). The entry becomes `OPENED` with the order hash, tip,
opener and auction; the auction, created by the `AuctionOpened` just before it in the same
transaction (`:548-550`), gets `openedBy`, `openTip` and `queueIndex = index + 1`.
`settleAndOpenNext` emits `AuctionSettled`, `AuctionOpened`, `QueuedRoundOpened` in that
order, which the handlers need nothing special for.

### 5.5 Refusals

subgraph-design.md §9 stands. Rooms add one (`v2.md` §6.3): no room activity ranking and no
cross-room comparison. `Room` carries `auctionCount` and nothing that orders one room
against another; a room is a private list, not a leaderboard entry.

## 6. Consumer-visible breaks

Every consumer keeps reading the v0.9 deployment until Phases 6 and 7 move it. When they
move, these break:

| Change | Consumer |
|---|---|
| `Auction.id` gains the Book prefix | `web/lib/subgraph.ts:268-272` (`auctionId`), used by `fetchAuctionTimeline` at `:286`, so `web/components/Timeline.tsx:83` resolves nothing; the skill's `AuctionDetail` query takes an id (`.claude/skills/glasshouse-auction/SKILL.md:131-133`) |
| `EventKind` gains six values, three of which appear in `Auction.events` | the `EventKind` union and `TimelineEvent` in `web/lib/subgraph.ts:151-164` |
| `BidRevealedEvent.actor` is the revealer | `web/components/Timeline.tsx:251-255` reads `actor` for roles; identical for every self-reveal |
| `auctions(where: { maker })` now spans every room | `scripts/reserve-advisor.mjs:48-50` (the Q3 window) mixes rooms unless it adds `room`; not an error, a wrong population |
| `auctions` keyed by `orderHash` alone | `scripts/cross-check-subgraph.mjs:115, :129-130` (`v2.md` §8.3 already plans `room.id + orderHash`) |
| `Account.reserveControl` renamed `reserveControls` (list) | no current consumer queries it |

`Account` ids, `Protocol` counters by name, and every other field are unchanged.
`reserve-advisor.mjs`'s schema self-check (`includes("ReserveControl")`) still passes.

## 7. Tests

`tests/book.test.ts` is the v1 suite, run against the legacy room. Its 16 original tests
pass with their assertions unchanged; only the ids they load by changed. That is the check
that the legacy room produces the same auction and receipt data it did. Four more tests pin
what rooms added to a v1 auction: the Room registered once, v1's facts in every v2 field,
self-reveal as `revealedBy` and `actor`, and the v1 forfeit join and unrevealed recipient.

`tests/book-v2.test.ts` (18 tests): `RoomCreated` creating the Room and the template
(`assert.dataSourceCount`/`dataSourceExists`); one Protocol across rooms; one
`(maker, orderHash)` as two Auctions in two rooms; two top-2 replay cases through the v2
handlers; the v2 open parameters and a mocked `offerToken`; the ciphertext indexed and the
empty one stored as null; revealFor by a stranger and a self-reveal; the maker bond's three
statuses and the self-test true and false; the v2 forfeit; the queue with enqueue, withdraw
(head and middle) and openNext.

Matchstick has no Windows binary. `graph test -d` builds a Docker image and runs it with
`docker run -it`, which fails in a non-interactive shell ("the input device is not a TTY");
after the image exists, the same container runs without `-t`:

```sh
docker run --rm --mount "type=bind,source=<abs path to subgraph>,target=/matchstick" matchstick
```

## 8. Where `v2.md` §6 was read, corrected or extended

1. **The ABI wins over §3.6/§6.2 in two places.** `UnrevealedForfeited` carries `recipient`
   and is indexed on its event entity; `BidRevealed` carries `revealedBy` in place of `bond`,
   as §3.6 says.
2. **§6.3 "trivially true" self-test** is implemented as a comparison against settle's
   emitted flag, which makes it able to fail (§5.3).
3. **§6.2 lists no queue entities.** `QueuedRound` and `MakerQueue` were added; without
   them `RoundsEnqueued` and `QueuedRoundWithdrawn` would have nowhere to land and
   `QueuedRoundOpened` no index.
4. **§6.2 `Account.reserveControl`.** Implied by the ReserveControl id change, not listed:
   the one-to-one derived field becomes a list.
5. **§6.2 `makerBondStatus`** has three values and no "none"; it is null when there is no
   maker bond, rather than a fourth enum value.
6. **§6.1 `GlasshouseBookV1`**: the source keeps its v1 name (§1).
7. **Legacy `Room` fields** that `RoomCreated` would supply are null, except
   `createdAtBlock`, which is the v1 deploy block, a known fact.

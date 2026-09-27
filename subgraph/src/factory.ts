// Handler for GlasshouseBookFactory: one event, one room.
//
// docs/design/v2.md section 6.1; docs/design/subgraph-design-v2.md section 4. The factory
// has no admin and no other state change (src/book/GlasshouseBookFactory.sol), so
// RoomCreated is its whole history. Each one saves the Room and then starts the
// GlasshouseBookV2 template at the new Book's address, which is what makes every room
// ever created indexed from its creation block, including rooms that did not exist when
// the subgraph was deployed. The README called this line "the hard and novel part"
// (README.md:502-507); it is the `GlasshouseBookV2.create` below.

import { Bytes, log } from "@graphprotocol/graph-ts";

import { GlasshouseBookFactory, RoomCreated } from "../generated/GlasshouseBookFactory/GlasshouseBookFactory";
import { RoomCreatedEvent, Room } from "../generated/schema";
import { GlasshouseBookV2 } from "../generated/templates";

import { EventKind } from "./constants";
import { getOrCreateAccount, getOrCreateProtocol, newEventId, roomId, touchUsage } from "./helpers";

const ZERO_ROOT = "0x0000000000000000000000000000000000000000000000000000000000000000";

// Source: create(), src/book/GlasshouseBookFactory.sol:52-58.

export function handleRoomCreated(event: RoomCreated): void {
  const protocol = getOrCreateProtocol(event.block);

  const book = event.params.book;
  // create() deploys with plain CREATE and a fresh nonce, so a Book address cannot
  // repeat, and it cannot be the legacy Book, which Ignition deployed.
  if (Room.load(roomId(book)) !== null) {
    log.critical("RoomCreated for a Book that already has a Room: {}", [book.toHexString()]);
    return;
  }

  const creatorResult = getOrCreateAccount(event.params.creator, event.block);
  const creator = creatorResult.account;
  creator.roomsCreated = creator.roomsCreated + 1;
  creator.save();
  if (creatorResult.isNew) {
    protocol.cumulativeUniqueUsers = protocol.cumulativeUniqueUsers + 1;
  }

  const room = new Room(roomId(book));
  room.protocol = protocol.id;
  room.factory = event.address;
  room.creator = creator.id;
  room.inviteRoot = event.params.inviteRoot;
  room.name = event.params.name;
  room.isPublic = event.params.inviteRoot.equals(Bytes.fromHexString(ZERO_ROOT));
  room.isLegacy = false;
  // Every Book this factory creates gets the factory's immutable aqua (:55), so reading
  // it from the factory is reading it from the Book. One eth_call per room. A revert
  // cannot happen against the real factory; if it does, aqua stays null rather than
  // guessed.
  const aqua = GlasshouseBookFactory.bind(event.address).try_aqua();
  if (!aqua.reverted) {
    room.aqua = aqua.value;
  }
  room.createdAtBlock = event.block.number;
  room.createdAtTimestamp = event.block.timestamp;
  room.createdTx = event.transaction.hash;
  room.auctionCount = 0;
  room.save();

  // After the Room is saved, so a template handler can never see its events without it.
  GlasshouseBookV2.create(book);

  const record = new RoomCreatedEvent(newEventId(event));
  record.kind = EventKind.ROOM_CREATED;
  record.room = room.id;
  record.blockNumber = event.block.number;
  record.timestamp = event.block.timestamp;
  record.txHash = event.transaction.hash;
  record.logIndex = event.logIndex.toI32();
  record.actor = event.params.creator;
  record.inviteRoot = event.params.inviteRoot;
  record.name = event.params.name;
  record.save();

  protocol.cumulativeRoomCount = protocol.cumulativeRoomCount + 1;
  const snapshot = touchUsage(protocol, event, event.params.creator);
  snapshot.save();
}

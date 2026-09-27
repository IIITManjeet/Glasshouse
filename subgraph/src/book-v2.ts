// Handlers for the thirteen GlasshouseBookV2 events, one template instance per room.
//
// docs/design/v2.md section 6.3; docs/design/subgraph-design-v2.md section 5. Against
// src/book/GlasshouseBookV2.sol and the frozen ABI in abis/GlasshouseBookV2.json, which
// wins wherever the design's prose differs.
//
// The eight events v1 also has run through the same `record*` functions as the legacy
// room (src/book.ts), so the top-2 replay, the clearing derivation and the settle
// self-test are one piece of code for every Book. What is new here:
//
//   - the maker bond: MakerDefaulted and MakerBondClaimed, and the second self-test
//     at settle (makerDefaultMatchesEvidence);
//   - the queue: RoundsEnqueued, QueuedRoundWithdrawn and QueuedRoundOpened, which sets
//     openedBy/openTip on the auction the AuctionOpened just before it in the same
//     transaction created (GlasshouseBookV2.sol:548-550);
//   - revealFor: BidRevealed.revealedBy, which may be anyone;
//   - the timelock ciphertext on BidCommitted, indexed verbatim.
//
// Every room's Room was saved by handleRoomCreated before this template existed at its
// address, so a missing Room, like a missing Auction or Bid, is log.critical.

import { Address, BigInt, Bytes, log } from "@graphprotocol/graph-ts";

import {
  AuctionFilled,
  AuctionOpened,
  AuctionSettled,
  BidCommitted,
  BidRevealed,
  BondClaimed,
  ForfeitClaimed,
  MakerBondClaimed,
  MakerDefaulted,
  QueuedRoundOpened,
  QueuedRoundWithdrawn,
  RoundsEnqueued,
  UnrevealedForfeited,
} from "../generated/templates/GlasshouseBookV2/GlasshouseBookV2";
import {
  Auction,
  MakerBondClaimedEvent,
  MakerDefaultedEvent,
  MakerQueue,
  QueuedRound,
  QueuedRoundOpenedEvent,
  QueuedRoundWithdrawnEvent,
  RoundsEnqueuedEvent,
} from "../generated/schema";

import { BIGINT_ZERO, EventKind, MakerBondStatus, QueuedRoundStatus } from "./constants";
import {
  recordAuctionFilled,
  recordAuctionOpened,
  recordAuctionSettled,
  recordBidCommitted,
  recordBidRevealed,
  recordBondClaimed,
  recordForfeitClaimed,
  recordUnrevealedForfeited,
} from "./book";
import {
  auctionId,
  getOrCreateAccount,
  getOrCreateProtocol,
  loadRoom,
  newEventId,
  roomId,
  touchUsage,
} from "./helpers";

// ---- the eight shared events -------------------------------------------------------

// Source: open() / openNext(), GlasshouseBookV2.sol:143-148, :534-553; the write is
// _open(), :487-532.
export function handleAuctionOpened(event: AuctionOpened): void {
  const protocol = getOrCreateProtocol(event.block);
  const room = loadRoom(event.address);
  if (room === null) {
    log.critical("AuctionOpened on a Book with no Room: {}", [event.address.toHexString()]);
    return;
  }
  recordAuctionOpened(
    event,
    protocol,
    room,
    event.params.maker,
    event.params.orderHash,
    event.params.router,
    event.params.tokenIn,
    event.params.commitEnd,
    event.params.revealEnd,
    event.params.exclusiveBlocks,
    event.params.reserveBps,
    event.params.maxBps,
    event.params.bond,
    event.params.makerBond,
    event.params.offerToken,
    event.params.minOffer,
    event.params.tlockRound,
  );
}

// Source: commit(), GlasshouseBookV2.sol:214-241. The ciphertext is empty exactly when
// the auction's tlockRound is 0 (:222); an empty one is stored as null, not as 0x.
export function handleBidCommitted(event: BidCommitted): void {
  let ciphertext: Bytes | null = null;
  if (event.params.ciphertext.length > 0) {
    ciphertext = event.params.ciphertext;
  }
  recordBidCommitted(
    event,
    event.params.maker,
    event.params.orderHash,
    event.params.bidder,
    event.params.commitIdx,
    ciphertext,
  );
}

// Source: reveal() and revealFor(), GlasshouseBookV2.sol:244-254; both emit from
// _reveal(), :626, with msg.sender as revealedBy.
export function handleBidRevealed(event: BidRevealed): void {
  recordBidRevealed(
    event,
    event.params.maker,
    event.params.orderHash,
    event.params.bidder,
    event.params.bps,
    event.params.revealedBy,
  );
}

export function handleAuctionFilled(event: AuctionFilled): void {
  recordAuctionFilled(
    event,
    event.params.maker,
    event.params.orderHash,
    event.params.taker,
    event.params.amountIn,
    event.params.amountOut,
  );
}

export function handleAuctionSettled(event: AuctionSettled): void {
  recordAuctionSettled(
    event,
    event.params.maker,
    event.params.orderHash,
    event.params.winner,
    event.params.clearingBps,
    event.params.winnerForfeited,
    event.params.makerDefaulted,
    true,
  );
}

export function handleBondClaimed(event: BondClaimed): void {
  recordBondClaimed(
    event,
    event.params.maker,
    event.params.orderHash,
    event.params.bidder,
    event.params.amount,
  );
}

// v2's ForfeitClaimed names the bidder (v2.md 3.6), so no join through settledWinner.
export function handleForfeitClaimed(event: ForfeitClaimed): void {
  recordForfeitClaimed(
    event,
    event.params.maker,
    event.params.orderHash,
    event.params.bidder,
    event.params.amount,
  );
}

export function handleUnrevealedForfeited(event: UnrevealedForfeited): void {
  recordUnrevealedForfeited(
    event,
    event.params.maker,
    event.params.orderHash,
    event.params.bidder,
    event.params.amount,
    event.params.recipient,
  );
}

// ---- the maker bond ----------------------------------------------------------------

// Source: checkOffer(), GlasshouseBookV2.sol:319-334. Emitted at most once per auction:
// the flag is sticky and a second failing check emits nothing (:316-317).
export function handleMakerDefaulted(event: MakerDefaulted): void {
  const protocol = getOrCreateProtocol(event.block);

  const id = auctionId(event.address, event.params.maker, event.params.orderHash);
  const auction = Auction.load(id);
  if (auction === null) {
    log.critical("MakerDefaulted for an unknown auction: {}", [id.toHexString()]);
    return;
  }

  auction.makerDefaulted = true;
  auction.makerDefaultReason = event.params.reason;
  auction.makerDefaultObserved = event.params.observed;
  auction.makerDefaultRequired = event.params.required;
  auction.save();

  const makerResult = getOrCreateAccount(event.params.maker, event.block);
  const maker = makerResult.account;
  maker.makerDefaults = maker.makerDefaults + 1;
  maker.save();

  // checkOffer is permissionless, so the caller is whoever sent it: typically the winner
  // or a keeper watching the window.
  const caller = event.transaction.from;
  const callerResult = getOrCreateAccount(caller, event.block);
  callerResult.account.save();
  if (callerResult.isNew) {
    protocol.cumulativeUniqueUsers = protocol.cumulativeUniqueUsers + 1;
  }

  const record = new MakerDefaultedEvent(newEventId(event));
  record.kind = EventKind.MAKER_DEFAULTED;
  record.auction = auction.id;
  record.blockNumber = event.block.number;
  record.timestamp = event.block.timestamp;
  record.txHash = event.transaction.hash;
  record.logIndex = event.logIndex.toI32();
  record.actor = caller;
  record.maker = event.params.maker;
  record.reason = event.params.reason;
  record.observed = event.params.observed;
  record.required = event.params.required;
  record.save();

  const snapshot = touchUsage(protocol, event, caller);
  snapshot.save();
}

// Source: claimMakerBond(), GlasshouseBookV2.sol:416-430. Callable only by `to`, which
// is the winner when slashed and the maker otherwise (:421-423).
export function handleMakerBondClaimed(event: MakerBondClaimed): void {
  const protocol = getOrCreateProtocol(event.block);

  const id = auctionId(event.address, event.params.maker, event.params.orderHash);
  const auction = Auction.load(id);
  if (auction === null) {
    log.critical("MakerBondClaimed for an unknown auction: {}", [id.toHexString()]);
    return;
  }

  auction.makerBondStatus = event.params.slashed
    ? MakerBondStatus.SLASHED_TO_WINNER
    : MakerBondStatus.RETURNED;
  auction.save();

  const record = new MakerBondClaimedEvent(newEventId(event));
  record.kind = EventKind.MAKER_BOND_CLAIMED;
  record.auction = auction.id;
  record.blockNumber = event.block.number;
  record.timestamp = event.block.timestamp;
  record.txHash = event.transaction.hash;
  record.logIndex = event.logIndex.toI32();
  record.actor = event.params.to;
  record.to = event.params.to;
  record.amount = event.params.amount;
  record.slashed = event.params.slashed;
  record.save();

  const snapshot = touchUsage(protocol, event, event.params.to);
  snapshot.save();
}

// ---- the queue ---------------------------------------------------------------------

// Source: enqueue(), GlasshouseBookV2.sol:155-170. Entries are appended at
// [fromIndex, fromIndex + count). The event carries neither order hashes nor tips; see
// QueuedRound in schema.graphql for why they are not fetched with an eth_call.
export function handleRoundsEnqueued(event: RoundsEnqueued): void {
  const protocol = getOrCreateProtocol(event.block);
  const room = loadRoom(event.address);
  if (room === null) {
    log.critical("RoundsEnqueued on a Book with no Room: {}", [event.address.toHexString()]);
    return;
  }

  const maker = event.params.maker;
  const makerResult = getOrCreateAccount(maker, event.block);
  makerResult.account.save();
  if (makerResult.isNew) {
    protocol.cumulativeUniqueUsers = protocol.cumulativeUniqueUsers + 1;
  }

  const queue = getOrCreateMakerQueue(event.address, maker);
  const from = event.params.fromIndex.toI32();
  const count = event.params.count.toI32();
  // fromIndex is q.length before the push (:159), so it must equal what we have seen.
  if (from != queue.enqueuedCount) {
    log.critical("RoundsEnqueued at index {} but {} entries were indexed for maker {}", [
      from.toString(),
      queue.enqueuedCount.toString(),
      maker.toHexString(),
    ]);
    return;
  }
  for (let i = from; i < from + count; i++) {
    const entry = new QueuedRound(queuedRoundId(event.address, maker, i));
    entry.room = room.id;
    entry.maker = maker;
    entry.index = BigInt.fromI32(i);
    entry.status = QueuedRoundStatus.QUEUED;
    entry.enqueuedAtBlock = event.block.number;
    entry.enqueuedTx = event.transaction.hash;
    entry.save();
  }
  queue.enqueuedCount = queue.enqueuedCount + count;
  queue.pendingCount = queue.pendingCount + count;
  queue.save();

  const record = new RoundsEnqueuedEvent(newEventId(event));
  record.kind = EventKind.ROUNDS_ENQUEUED;
  record.room = room.id;
  record.blockNumber = event.block.number;
  record.timestamp = event.block.timestamp;
  record.txHash = event.transaction.hash;
  record.logIndex = event.logIndex.toI32();
  record.actor = maker;
  record.fromIndex = event.params.fromIndex;
  record.count = event.params.count;
  record.save();

  const snapshot = touchUsage(protocol, event, maker);
  snapshot.save();
}

// Source: withdrawQueued(), GlasshouseBookV2.sol:175-186. Maker only; requires an
// entry that is neither opened nor withdrawn (:177).
export function handleQueuedRoundWithdrawn(event: QueuedRoundWithdrawn): void {
  const protocol = getOrCreateProtocol(event.block);

  const maker = event.params.maker;
  const index = event.params.index.toI32();
  const entry = QueuedRound.load(queuedRoundId(event.address, maker, index));
  const queue = MakerQueue.load(makerQueueId(event.address, maker));
  if (entry === null || queue === null || entry.status != QueuedRoundStatus.QUEUED) {
    log.critical("QueuedRoundWithdrawn for index {} that is not a pending entry of maker {}", [
      index.toString(),
      maker.toHexString(),
    ]);
    return;
  }

  entry.status = QueuedRoundStatus.WITHDRAWN;
  entry.orderHash = event.params.orderHash;
  entry.closedAtBlock = event.block.number;
  entry.closedTx = event.transaction.hash;
  entry.save();

  queue.withdrawnCount = queue.withdrawnCount + 1;
  queue.pendingCount = queue.pendingCount - 1;
  queue.save();

  const record = new QueuedRoundWithdrawnEvent(newEventId(event));
  record.kind = EventKind.QUEUED_ROUND_WITHDRAWN;
  record.room = queue.room;
  record.blockNumber = event.block.number;
  record.timestamp = event.block.timestamp;
  record.txHash = event.transaction.hash;
  record.logIndex = event.logIndex.toI32();
  record.actor = maker;
  record.queuedRound = entry.id;
  record.orderHash = event.params.orderHash;
  record.save();

  const snapshot = touchUsage(protocol, event, maker);
  snapshot.save();
}

// Source: _openNext(), GlasshouseBookV2.sol:534-553. Emitted right after the
// AuctionOpened that _open wrote, in the same transaction, so the auction exists.
//
// The event does not carry the queue index. It is recovered by replaying _nextQueued
// (:558-563): the first entry at or after the stored head that is still QUEUED, i.e.
// neither opened nor withdrawn. The contract then sets the head to that index + 1
// (:546), and so does this.
export function handleQueuedRoundOpened(event: QueuedRoundOpened): void {
  const protocol = getOrCreateProtocol(event.block);

  const maker = event.params.maker;
  const id = auctionId(event.address, maker, event.params.orderHash);
  const auction = Auction.load(id);
  if (auction === null) {
    log.critical("QueuedRoundOpened for an unknown auction: {}", [id.toHexString()]);
    return;
  }

  const queue = MakerQueue.load(makerQueueId(event.address, maker));
  if (queue === null) {
    log.critical("QueuedRoundOpened for maker {} with no indexed queue", [maker.toHexString()]);
    return;
  }

  let entry: QueuedRound | null = null;
  let index = queue.head.toI32();
  while (index < queue.enqueuedCount) {
    const candidate = QueuedRound.load(queuedRoundId(event.address, maker, index));
    if (candidate !== null && candidate.status == QueuedRoundStatus.QUEUED) {
      entry = candidate;
      break;
    }
    index++;
  }
  if (entry === null) {
    log.critical("QueuedRoundOpened for maker {} with no pending entry at or after {}", [
      maker.toHexString(),
      queue.head.toString(),
    ]);
    return;
  }

  entry.status = QueuedRoundStatus.OPENED;
  entry.orderHash = event.params.orderHash;
  entry.tip = event.params.tip;
  entry.opener = event.params.opener;
  entry.auction = auction.id;
  entry.closedAtBlock = event.block.number;
  entry.closedTx = event.transaction.hash;
  entry.save();

  queue.head = BigInt.fromI32(index + 1);
  queue.openedCount = queue.openedCount + 1;
  queue.pendingCount = queue.pendingCount - 1;
  queue.lastOpened = auction.id;
  queue.save();

  // As the contract stores it: 1-based, 0 meaning "opened directly" (:548).
  auction.queueIndex = BigInt.fromI32(index + 1);
  auction.openedBy = event.params.opener;
  auction.openTip = event.params.tip;
  auction.save();

  const openerResult = getOrCreateAccount(event.params.opener, event.block);
  openerResult.account.save();
  if (openerResult.isNew) {
    protocol.cumulativeUniqueUsers = protocol.cumulativeUniqueUsers + 1;
  }

  const record = new QueuedRoundOpenedEvent(newEventId(event));
  record.kind = EventKind.QUEUED_ROUND_OPENED;
  record.auction = auction.id;
  record.blockNumber = event.block.number;
  record.timestamp = event.block.timestamp;
  record.txHash = event.transaction.hash;
  record.logIndex = event.logIndex.toI32();
  record.actor = event.params.opener;
  record.queuedRound = entry.id;
  record.tip = event.params.tip;
  record.save();

  const snapshot = touchUsage(protocol, event, event.params.opener);
  snapshot.save();
}

// ---- queue ids and get-or-create ---------------------------------------------------

/// Book ++ maker, 40 bytes. The contract's queue is `_queue[maker]` on one Book.
export function makerQueueId(book: Address, maker: Address): Bytes {
  return roomId(book).concat(maker);
}

/// Book ++ maker ++ index (i32), 44 bytes. The index is the array position, 0-based, as
/// the events and the queued(maker, index) view use it.
export function queuedRoundId(book: Address, maker: Address, index: i32): Bytes {
  return makerQueueId(book, maker).concatI32(index);
}

function getOrCreateMakerQueue(book: Address, maker: Address): MakerQueue {
  const id = makerQueueId(book, maker);
  let queue = MakerQueue.load(id);
  if (queue === null) {
    queue = new MakerQueue(id);
    queue.room = roomId(book);
    queue.maker = maker;
    queue.enqueuedCount = 0;
    queue.openedCount = 0;
    queue.withdrawnCount = 0;
    queue.pendingCount = 0;
    queue.head = BIGINT_ZERO;
  }
  return queue as MakerQueue;
}

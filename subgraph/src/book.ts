// Handlers for the eight GlasshouseBook (v1) events, and the auction logic every Book
// shares.
//
// Transcribed from docs/design/subgraph-design.md section 5, against
// src/book/GlasshouseBook.sol. Every state change in the mechanism is a Book
// transaction that emits exactly one event, and the fill is reported to the Book by the
// router's maker hook (GlasshouseBook.sol:237-257), so the Book's log stream is the
// complete observable history of every auction.
//
// v2 (docs/design/subgraph-design-v2.md). The v1 Book is now the legacy room. Its eight
// handlers below are thin: each reads its event's parameters and calls the matching
// `record*` function, which holds the logic and is exported so src/book-v2.ts runs the
// SAME code for every v2 room. The top-2 replay therefore exists once, and the legacy
// room cannot drift from the rooms that came after it. Where v1's event lacks a v2 field
// the v1 handler passes the value that is a fact about v1: no maker bond, no timelock,
// the bidder as revealedBy (v1 reveal() reads msg.sender), the maker as the recipient of
// an unrevealed bond. Ids now carry the Book address (helpers.ts).
//
// Every handler that loads an Auction or Bid that does not exist logs with
// log.critical and returns. The contract makes those states unreachable
// (GlasshouseBook.sol:158, :190); if one appears, the ABI or startBlock is wrong and
// the subgraph should fail loudly rather than fabricate.
//
// Three places deliberately DIVERGE from subgraph-design.md, because the design as
// written is wrong. Correctness wins; the design needs the same edits.
//
//   - §5.4 step 4 writes Auction.fillByWinner once, at the fill. A BIDDING-phase fill
//     sees a provisional bestBidder, so the stored value can be permanently wrong. It
//     is recomputed here on every later reveal and at settle.
//   - §5 ("when isNew, the caller bumps ... cumulativeUniqueMakers or
//     cumulativeUniqueBidders by role") undercounts every dual-role address, because
//     isNew is first sighting in ANY role. The gates here are per role.
//   - §5.5 uses `minBestBps == 0` as "unset", which loses a genuine bestBps of 0.
//     ReserveControl.hasWinnerSeen is the sentinel instead.

import { Address, BigInt, Bytes, ethereum, log } from "@graphprotocol/graph-ts";

import {
  AuctionFilled,
  AuctionOpened,
  AuctionSettled,
  BidCommitted,
  BidRevealed,
  BondClaimed,
  ForfeitClaimed,
  UnrevealedForfeited,
} from "../generated/GlasshouseBook/GlasshouseBook";
import {
  Auction,
  AuctionFilledEvent,
  AuctionOpenedEvent,
  AuctionSettledEvent,
  Bid,
  BidCommittedEvent,
  BidRevealedEvent,
  BondClaimedEvent,
  ForfeitClaimedEvent,
  Protocol,
  Room,
  UnrevealedForfeitedEvent,
} from "../generated/schema";

import {
  ADVOCATED_COMMIT_BLOCKS,
  ADVOCATED_EXCLUSIVE_BLOCKS,
  ADVOCATED_MAX_BPS,
  ADVOCATED_RESERVE_BPS,
  ADVOCATED_REVEAL_BLOCKS,
  BIGINT_ZERO,
  BondStatus,
  CompetitionClass,
  EventKind,
  FillPhase,
  HUMAN_DEMO_COMMIT_BLOCKS,
  HUMAN_DEMO_EXCLUSIVE_BLOCKS,
  HUMAN_DEMO_MAX_BPS,
  HUMAN_DEMO_RESERVE_BPS,
  HUMAN_DEMO_REVEAL_BLOCKS,
  MakerBondStatus,
  ParameterSet,
  Provenance,
} from "./constants";
import {
  applyDerivedClearing,
  applyFillByWinner,
  auctionId,
  bidId,
  getOrCreateAccount,
  getOrCreateProtocol,
  getOrCreateReserveControl,
  getOrCreateRoom,
  getOrCreateToken,
  isFirstAsBidder,
  isFirstAsMaker,
  newEventId,
  touchUsage,
} from "./helpers";

// ---- v1 handlers: the legacy room -------------------------------------------------
// Each is its event's parameters handed to the shared function below it. The values in
// place of v2 fields are facts about the v1 Book, not defaults: it has no maker bond,
// no timelock and no queue, reveal() is self-reveal only (:181-209), claimUnrevealed()
// pays the maker (:329-342), and settle() has no maker default to report (:262-281).

export function handleAuctionOpened(event: AuctionOpened): void {
  const protocol = getOrCreateProtocol(event.block);
  // The v1 Book emits no RoomCreated. Its Room is registered on its first auction.
  const room = getOrCreateRoom(event.address, protocol);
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
    BIGINT_ZERO, // makerBond
    null, // offerToken
    BIGINT_ZERO, // minOffer
    BIGINT_ZERO, // tlockRound
  );
}

export function handleBidCommitted(event: BidCommitted): void {
  recordBidCommitted(
    event,
    event.params.maker,
    event.params.orderHash,
    event.params.bidder,
    event.params.commitIdx,
    null, // no ciphertext in v1
  );
}

export function handleBidRevealed(event: BidRevealed): void {
  // v1's event carries a redundant `bond` instead of revealedBy (subgraph-design.md
  // §10 item 8). revealedBy is the bidder because v1 reveal() only reveals msg.sender's
  // own bid (GlasshouseBook.sol:189).
  recordBidRevealed(
    event,
    event.params.maker,
    event.params.orderHash,
    event.params.bidder,
    event.params.bps,
    event.params.bidder,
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
    false, // makerDefaulted: v1 has no maker bond, so nothing to default on
    false, // the v1 settle emits no makerDefaulted, so there is nothing to self-test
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

export function handleForfeitClaimed(event: ForfeitClaimed): void {
  // v1's event does not name the bidder (:82); recordForfeitClaimed joins it.
  recordForfeitClaimed(event, event.params.maker, event.params.orderHash, null, event.params.amount);
}

export function handleUnrevealedForfeited(event: UnrevealedForfeited): void {
  recordUnrevealedForfeited(
    event,
    event.params.maker,
    event.params.orderHash,
    event.params.bidder,
    event.params.amount,
    event.params.maker, // v1 claimUnrevealed pays msg.sender, the maker (:338)
  );
}

// ---- 5.1 recordAuctionOpened -----------------------------------------------------
// Source: open(), src/book/GlasshouseBook.sol:118-150; v2 _open(),
// GlasshouseBookV2.sol:508-553, which is the same write plus the four v2 fields.
// The caller supplies the Room: the legacy room is created on first sight, a v2 room
// must already exist.

export function recordAuctionOpened(
  event: ethereum.Event,
  protocol: Protocol,
  room: Room,
  makerAddress: Address,
  orderHash: Bytes,
  router: Address,
  tokenIn: Address,
  commitEnd: BigInt,
  revealEnd: BigInt,
  exclusiveBlocks: BigInt,
  reserveBps: i32,
  maxBps: i32,
  bond: BigInt,
  makerBond: BigInt,
  offerToken: Address | null,
  minOffer: BigInt,
  tlockRound: BigInt,
): void {
  const id = auctionId(event.address, makerAddress, orderHash);
  // It cannot already exist: open() requires a.commitEnd == 0 (:131).
  if (Auction.load(id) !== null) {
    log.critical("AuctionOpened for an auction that already exists: {}", [id.toHexString()]);
    return;
  }

  const makerResult = getOrCreateAccount(makerAddress, event.block);
  const maker = makerResult.account;
  // Read the role gate BEFORE the increment. isNew is "first sighting in any role", so
  // it is right for cumulativeUniqueUsers and wrong for the per-role counter: a wallet
  // that bid before it ever opened an auction is not new here but IS a new maker.
  const firstAsMaker = isFirstAsMaker(maker);
  maker.auctionsOpened = maker.auctionsOpened + 1;
  maker.save();
  if (makerResult.isNew) {
    protocol.cumulativeUniqueUsers = protocol.cumulativeUniqueUsers + 1;
  }
  if (firstAsMaker) {
    protocol.cumulativeUniqueMakers = protocol.cumulativeUniqueMakers + 1;
  }

  const bondToken = getOrCreateToken(tokenIn);

  // commitBlocks is not emitted, only commitEnd (:149). Recovering it as
  // commitEnd - block.number is exact because both are set in the same transaction
  // (:137). revealBlocks likewise, from :138. The same holds for a v2 round opened by
  // openNext: _open runs in the opener's transaction (GlasshouseBookV2.sol:520).
  const commitBlocks = commitEnd.minus(event.block.number);
  const revealBlocks = revealEnd.minus(commitEnd);

  const auction = new Auction(id);
  auction.protocol = protocol.id;
  auction.room = room.id;
  auction.maker = maker.id;
  auction.orderHash = orderHash;
  auction.router = router;
  auction.bondToken = bondToken.id;
  auction.bond = bond;

  auction.reserveBps = reserveBps;
  auction.maxBps = maxBps;
  auction.commitBlocks = commitBlocks;
  auction.revealBlocks = revealBlocks;
  auction.exclusiveBlocks = exclusiveBlocks;
  auction.parameterSet = parameterSetOf(
    commitBlocks,
    revealBlocks,
    exclusiveBlocks,
    reserveBps,
    maxBps,
  );

  auction.makerBond = makerBond;
  if (offerToken !== null) {
    auction.offerToken = getOrCreateToken(offerToken).id;
  }
  auction.minOffer = minOffer;
  auction.tlockRound = tlockRound;
  // Opened directly until a QueuedRoundOpened in the same transaction says otherwise
  // (book-v2.ts handleQueuedRoundOpened). openTip stays null for a direct open.
  auction.queueIndex = BIGINT_ZERO;
  auction.openedBy = makerAddress;

  auction.openedAtBlock = event.block.number;
  auction.openedAtTimestamp = event.block.timestamp;
  auction.openedTx = event.transaction.hash;
  auction.commitEnd = commitEnd;
  auction.revealEnd = revealEnd;
  auction.exclusiveEnd = revealEnd.plus(exclusiveBlocks);

  auction.committedCount = 0;
  auction.revealedCount = 0;
  auction.unrevealedCount = 0;
  auction.teamRevealed = 0;
  auction.invitedRevealed = 0;
  auction.unknownRevealed = 0;

  auction.bestBidder = null;
  auction.bestBps = 0;
  auction.bestCommitIdx = BIGINT_ZERO;
  auction.secondBps = 0;

  auction.clearingBps = 0;
  auction.winnerMarginBps = 0;
  auction.reserveBound = false;
  auction.competition = CompetitionClass.NONE;
  auction.thin = false;

  auction.filled = false;
  auction.fillByWinner = false;

  auction.settled = false;
  auction.winnerForfeited = false;
  // settlementMatchesDerivation stays unset, i.e. null, until settle (section 6.2).

  auction.makerDefaulted = false;
  // makerDefaultMatchesEvidence stays null until settle, and forever in the legacy room.
  // makerBondStatus is null when there is no maker bond, which is every v1 auction.
  if (makerBond.gt(BIGINT_ZERO)) {
    auction.makerBondStatus = MakerBondStatus.HELD;
  }

  auction.bondsReturnedCount = 0;
  auction.forfeitClaimed = false;
  auction.unrevealedForfeitedCount = 0;
  auction.unrevealedForfeitedAmount = BIGINT_ZERO;
  auction.save();

  room.auctionCount = room.auctionCount + 1;
  room.save();

  // Exists from the maker's first auction in this room so the advisor's query always
  // resolves; its counters move only at settle (section 5.5).
  const control = getOrCreateReserveControl(event.address, makerAddress, event.block);
  control.save();

  const record = new AuctionOpenedEvent(newEventId(event));
  record.kind = EventKind.AUCTION_OPENED;
  record.auction = auction.id;
  record.blockNumber = event.block.number;
  record.timestamp = event.block.timestamp;
  record.txHash = event.transaction.hash;
  record.logIndex = event.logIndex.toI32();
  record.actor = makerAddress;
  record.reserveBps = reserveBps;
  record.maxBps = maxBps;
  record.commitEnd = commitEnd;
  record.revealEnd = revealEnd;
  record.exclusiveBlocks = exclusiveBlocks;
  record.bond = bond;
  record.save();

  protocol.cumulativeAuctionCount = protocol.cumulativeAuctionCount + 1;
  const snapshot = touchUsage(protocol, event, makerAddress);
  snapshot.dailyAuctionsOpened = snapshot.dailyAuctionsOpened + 1;
  snapshot.save();
}

// ---- 5.2 recordBidCommitted ------------------------------------------------------
// Source: commit(), src/book/GlasshouseBook.sol:155-175; GlasshouseBookV2.sol:231-258.
// The bond moves HERE (:172), not at reveal, so BidCommitted is the event that marks
// money moving.

export function recordBidCommitted(
  event: ethereum.Event,
  makerAddress: Address,
  orderHash: Bytes,
  bidderAddress: Address,
  commitIdx: BigInt,
  ciphertext: Bytes | null,
): void {
  const protocol = getOrCreateProtocol(event.block);

  const id = auctionId(event.address, makerAddress, orderHash);
  const auction = Auction.load(id);
  if (auction === null) {
    log.critical("BidCommitted for an unknown auction: {}", [id.toHexString()]);
    return;
  }

  const bidderResult = getOrCreateAccount(bidderAddress, event.block);
  const bidder = bidderResult.account;
  // Role gate read before the increment; see recordAuctionOpened. The maker of an
  // earlier auction bidding on someone else's is exactly the case isNew misses, and it
  // is the deployer's case on our own demo data (src/provenance.ts).
  const firstAsBidder = isFirstAsBidder(bidder);
  bidder.bidsCommitted = bidder.bidsCommitted + 1;
  bidder.save();
  if (bidderResult.isNew) {
    protocol.cumulativeUniqueUsers = protocol.cumulativeUniqueUsers + 1;
  }
  if (firstAsBidder) {
    protocol.cumulativeUniqueBidders = protocol.cumulativeUniqueBidders + 1;
  }

  const bid = new Bid(bidId(id, bidderAddress));
  bid.auction = auction.id;
  bid.bidder = bidder.id;
  bid.commitIdx = commitIdx;
  bid.committedAtBlock = event.block.number;
  bid.committedAtTimestamp = event.block.timestamp;
  bid.committedTx = event.transaction.hash;
  bid.bondAmount = auction.bond;
  // The Book stores nothing of the ciphertext and cannot check it (v2.md 3.4); this is
  // the event's bytes, verbatim, so a keeper can decrypt and revealFor every sealed bid
  // of a round from one query. Null for a plain round and for v1.
  bid.ciphertext = ciphertext;
  bid.revealed = false;
  // bps, revealOrder and revealedBy stay unset, i.e. null, until the reveal.
  bid.tookLead = false;
  bid.leading = false;
  bid.bondStatus = BondStatus.HELD;
  bid.save();

  auction.committedCount = auction.committedCount + 1;
  auction.unrevealedCount = auction.committedCount - auction.revealedCount;
  auction.save();

  const record = new BidCommittedEvent(newEventId(event));
  record.kind = EventKind.BID_COMMITTED;
  record.auction = auction.id;
  record.blockNumber = event.block.number;
  record.timestamp = event.block.timestamp;
  record.txHash = event.transaction.hash;
  record.logIndex = event.logIndex.toI32();
  record.actor = bidderAddress;
  record.bid = bid.id;
  record.commitIdx = commitIdx;
  record.ciphertext = ciphertext;
  record.save();

  protocol.cumulativeCommitCount = protocol.cumulativeCommitCount + 1;
  const snapshot = touchUsage(protocol, event, bidderAddress);
  snapshot.dailyCommits = snapshot.dailyCommits + 1;
  snapshot.save();
}

// ---- 5.3 recordBidRevealed -------------------------------------------------------
// Source: reveal(), src/book/GlasshouseBook.sol:181-209; v2 _reveal(),
// GlasshouseBookV2.sol:620-648, which revealFor shares. The top-2 update below is a
// transliteration of lines 199-206 and must not be "improved". Reveal order within a
// block is log order, and graph-node delivers events in (block, logIndex) order, so the
// replay is exact. Who revealed does not enter it: the commitment binds the bidder.

export function recordBidRevealed(
  event: ethereum.Event,
  makerAddress: Address,
  orderHash: Bytes,
  bidderAddress: Address,
  bps: i32,
  revealedBy: Address,
): void {
  const protocol = getOrCreateProtocol(event.block);

  const id = auctionId(event.address, makerAddress, orderHash);
  const auction = Auction.load(id);
  if (auction === null) {
    log.critical("BidRevealed for an unknown auction: {}", [id.toHexString()]);
    return;
  }

  const bid = Bid.load(bidId(id, bidderAddress));
  if (bid === null) {
    log.critical("BidRevealed with no committed bid: auction {} bidder {}", [
      id.toHexString(),
      bidderAddress.toHexString(),
    ]);
    return;
  }

  const bidderResult = getOrCreateAccount(bidderAddress, event.block);
  const bidder = bidderResult.account;
  // A reveal is always preceded by the commit that created this account and counted it
  // as a bidder (:190), so neither gate fires in practice. Both are kept, and both are
  // read before the increment, so a subgraph started mid-auction still counts once.
  const firstAsBidder = isFirstAsBidder(bidder);
  bidder.bidsRevealed = bidder.bidsRevealed + 1;
  bidder.save();
  if (bidderResult.isNew) {
    protocol.cumulativeUniqueUsers = protocol.cumulativeUniqueUsers + 1;
  }
  if (firstAsBidder) {
    protocol.cumulativeUniqueBidders = protocol.cumulativeUniqueBidders + 1;
  }

  // revealFor (v2): someone opened another's bid, typically a keeper after decrypting
  // the timelock ciphertext. They are a user of the protocol but not a bidder here, so
  // only cumulativeUniqueUsers can move for them.
  const selfRevealed = revealedBy.equals(bidderAddress);
  if (!selfRevealed) {
    const revealerResult = getOrCreateAccount(revealedBy, event.block);
    const revealer = revealerResult.account;
    revealer.revealsForOthers = revealer.revealsForOthers + 1;
    revealer.save();
    if (revealerResult.isNew) {
      protocol.cumulativeUniqueUsers = protocol.cumulativeUniqueUsers + 1;
    }
  }

  bid.revealed = true;
  bid.bps = bps;
  bid.revealOrder = auction.revealedCount; // before the increment
  bid.revealedAtBlock = event.block.number;
  bid.revealedAtTimestamp = event.block.timestamp;
  bid.revealedTx = event.transaction.hash;
  bid.revealedBy = revealedBy;

  // The `prev === null` arm must come first for the same reason the contract's does
  // (:196-198): with reserveBps == 0 a valid bps == 0 satisfies neither comparison.
  const prev = auction.bestBidder;
  if (
    prev === null ||
    bps > auction.bestBps ||
    (bps == auction.bestBps && bid.commitIdx.lt(auction.bestCommitIdx))
  ) {
    if (prev !== null) {
      const prevBid = Bid.load(bidId(id, prev));
      if (prevBid === null) {
        log.critical("Leading bid missing for auction {} bidder {}", [
          id.toHexString(),
          prev.toHexString(),
        ]);
        return;
      }
      prevBid.leading = false;
      prevBid.save();
    }
    auction.secondBps = auction.bestBps; // displaced best becomes the runner-up price
    auction.bestBidder = bidder.id;
    auction.bestBps = bps;
    auction.bestCommitIdx = bid.commitIdx;
    bid.tookLead = true;
    bid.leading = true;
  } else if (bps > auction.secondBps) {
    auction.secondBps = bps;
  }
  bid.save();

  auction.revealedCount = auction.revealedCount + 1;
  auction.unrevealedCount = auction.committedCount - auction.revealedCount;
  applyDerivedClearing(auction);
  // The winner may have just changed. If a fill already landed in the BIDDING phase,
  // the auction's fillByWinner has to follow it; see recordAuctionFilled. A no-op when
  // nothing has filled, which is the ordinary case.
  applyFillByWinner(auction);

  if (bidder.provenance == Provenance.TEAM) {
    auction.teamRevealed = auction.teamRevealed + 1;
  } else if (bidder.provenance == Provenance.INVITED) {
    auction.invitedRevealed = auction.invitedRevealed + 1;
  } else {
    auction.unknownRevealed = auction.unknownRevealed + 1;
  }
  auction.save();

  const record = new BidRevealedEvent(newEventId(event));
  record.kind = EventKind.BID_REVEALED;
  record.auction = auction.id;
  record.blockNumber = event.block.number;
  record.timestamp = event.block.timestamp;
  record.txHash = event.transaction.hash;
  record.logIndex = event.logIndex.toI32();
  // The address that sent the reveal. For a self-reveal, which is every v1 reveal, it
  // is the bidder, exactly as before.
  record.actor = revealedBy;
  record.bid = bid.id;
  record.bps = bps;
  record.revealOrder = bid.revealOrder;
  record.tookLead = bid.tookLead;
  record.revealedBy = revealedBy;
  record.selfRevealed = selfRevealed;
  record.bestBpsAfter = auction.bestBps;
  record.secondBpsAfter = auction.secondBps;
  record.clearingBpsAfter = auction.clearingBps;
  record.revealedCountAfter = auction.revealedCount;
  record.save();

  protocol.cumulativeRevealCount = protocol.cumulativeRevealCount + 1;
  const snapshot = touchUsage(protocol, event, revealedBy);
  snapshot.dailyReveals = snapshot.dailyReveals + 1;
  snapshot.save();
}

// ---- 5.4 recordAuctionFilled -----------------------------------------------------
// Source: postTransferIn(), src/book/GlasshouseBook.sol:237-257 (v2 :287-306, same
// event). Fires at most once per auction (:253), and only if the maker's signed order
// set the hook at this Book and the router named at open() is the one that filled
// (:251).

export function recordAuctionFilled(
  event: ethereum.Event,
  makerAddress: Address,
  orderHash: Bytes,
  takerAddress: Address,
  amountIn: BigInt,
  amountOut: BigInt,
): void {
  const protocol = getOrCreateProtocol(event.block);

  const id = auctionId(event.address, makerAddress, orderHash);
  const auction = Auction.load(id);
  if (auction === null) {
    log.critical("AuctionFilled for an unknown auction: {}", [id.toHexString()]);
    return;
  }

  const takerResult = getOrCreateAccount(takerAddress, event.block);
  const taker = takerResult.account;
  taker.fillsRecorded = taker.fillsRecorded + 1;
  taker.save();
  if (takerResult.isNew) {
    protocol.cumulativeUniqueUsers = protocol.cumulativeUniqueUsers + 1;
  }

  auction.filled = true;
  auction.filledBy = taker.id;
  auction.fillBlock = event.block.number;
  auction.fillTimestamp = event.block.timestamp;
  auction.fillTx = event.transaction.hash;
  auction.fillAmountIn = amountIn;
  auction.fillAmountOut = amountOut;

  const best = auction.bestBidder;
  // From the block alone. The bestBidder test mirrors outcome() returning
  // exclusiveUntil = revealEnd when nobody revealed (:222-225).
  let fillPhase = FillPhase.OPEN;
  if (event.block.number.le(auction.revealEnd)) {
    fillPhase = FillPhase.BIDDING;
  } else if (best !== null && event.block.number.le(auction.exclusiveEnd)) {
    fillPhase = FillPhase.EXCLUSIVE;
  }
  auction.fillPhase = fillPhase;

  // Two different questions, two different fields.
  //
  // AuctionFilledEvent.fillByWinner answers "was the taker the best bidder AT THIS
  // BLOCK". It is a fact about this block, the entity is immutable, and it is never
  // revised.
  //
  // Auction.fillByWinner answers "did the winner fill", which is only decidable once
  // the winner is final. At a fill with block > revealEnd the two coincide, because the
  // top-2 is frozen. At a BIDDING-phase fill they can diverge: a later reveal can take
  // the lead, and then leaving this field alone would report bestBidder = B alongside
  // filledBy = A, fillByWinner = true and winnerForfeited = true. So the auction's copy
  // is recomputed on every later reveal (5.3) and again at settle (5.5).
  const fillByWinnerAtThisBlock = best !== null && best.equals(takerAddress);
  applyFillByWinner(auction);
  auction.save();

  const record = new AuctionFilledEvent(newEventId(event));
  record.kind = EventKind.AUCTION_FILLED;
  record.auction = auction.id;
  record.blockNumber = event.block.number;
  record.timestamp = event.block.timestamp;
  record.txHash = event.transaction.hash;
  record.logIndex = event.logIndex.toI32();
  record.actor = takerAddress;
  record.amountIn = amountIn;
  record.amountOut = amountOut;
  record.fillPhase = fillPhase;
  record.fillByWinner = fillByWinnerAtThisBlock;
  record.save();

  protocol.cumulativeFillCount = protocol.cumulativeFillCount + 1;
  const snapshot = touchUsage(protocol, event, takerAddress);
  snapshot.dailyFills = snapshot.dailyFills + 1;
  snapshot.save();
}

// ---- 5.5 recordAuctionSettled ----------------------------------------------------
// Source: settle(), src/book/GlasshouseBook.sol:262-281; v2 _settle(),
// GlasshouseBookV2.sol:586-614. The only event carrying the contract's own clearingBps,
// and it is permissionless and may never happen.
//
// `checkMakerDefault` is false for the legacy room, whose settle has no makerDefaulted
// to compare, so makerDefaultMatchesEvidence stays null there rather than claiming a
// check that was never possible.

export function recordAuctionSettled(
  event: ethereum.Event,
  makerAddress: Address,
  orderHash: Bytes,
  winnerAddress: Address,
  clearingBps: i32,
  winnerForfeited: boolean,
  makerDefaulted: boolean,
  checkMakerDefault: boolean,
): void {
  const protocol = getOrCreateProtocol(event.block);

  const id = auctionId(event.address, makerAddress, orderHash);
  const auction = Auction.load(id);
  if (auction === null) {
    log.critical("AuctionSettled for an unknown auction: {}", [id.toHexString()]);
    return;
  }

  auction.settled = true;
  auction.settledAtBlock = event.block.number;
  auction.settledTimestamp = event.block.timestamp;
  auction.settledTx = event.transaction.hash;
  auction.settledWinner = winnerAddress;
  auction.settledClearingBps = clearingBps;
  auction.winnerForfeited = winnerForfeited;

  // The subgraph's self-test. The contract emits 0 for a winnerless auction (:280) and
  // our derived clearingBps is 0 in that case (section 6.2), so the comparison is exact.
  const best = auction.bestBidder;
  let derivedWinner: Bytes = Address.zero();
  if (best !== null) {
    derivedWinner = best;
  }
  const matches = derivedWinner.equals(winnerAddress) && auction.clearingBps == clearingBps;
  auction.settlementMatchesDerivation = matches;
  if (!matches) {
    log.error(
      "settle disagrees with the replay for auction {}: emitted winner {} clearingBps {}, derived winner {} clearingBps {}",
      [
        id.toHexString(),
        winnerAddress.toHexString(),
        BigInt.fromI32(clearingBps).toString(),
        derivedWinner.toHexString(),
        BigInt.fromI32(auction.clearingBps).toString(),
      ],
    );
  }

  // The second self-test (v2 design 6.3). auction.makerDefaulted was set only by a
  // MakerDefaulted event; settle re-emits the Book's own flag. They agree unless the
  // mapping missed or invented a default, and a false stays visible if it ever does.
  if (checkMakerDefault) {
    const defaultMatches = auction.makerDefaulted == makerDefaulted;
    auction.makerDefaultMatchesEvidence = defaultMatches;
    if (!defaultMatches) {
      log.error("settle's makerDefaulted disagrees with the indexed MakerDefaulted for auction {}", [
        id.toHexString(),
      ]);
    }
  }

  auction.unrevealedCount = auction.committedCount - auction.revealedCount; // now final
  // settle() requires block > revealEnd + exclusiveBlocks (:266), so bestBidder is
  // final here whatever happened earlier. This is the last chance to correct a
  // fillByWinner written from provisional state by a BIDDING-phase fill.
  applyFillByWinner(auction);
  auction.save();

  if (!winnerAddress.equals(Address.zero())) {
    const winnerResult = getOrCreateAccount(winnerAddress, event.block);
    const winner = winnerResult.account;
    winner.auctionsWon = winner.auctionsWon + 1;
    if (winnerForfeited) {
      winner.forfeits = winner.forfeits + 1;
    }
    winner.save();
    if (winnerResult.isNew) {
      protocol.cumulativeUniqueUsers = protocol.cumulativeUniqueUsers + 1;
    }
  }

  // ReserveControl moves only here. Nothing fires when revealEnd passes, so settle is
  // the one event guaranteed to be after exclusiveEnd (:266) and therefore the one
  // moment the mapping knows an auction's reveal set is final. Section 5.5.
  const control = getOrCreateReserveControl(event.address, makerAddress, event.block);
  control.settledAuctions = control.settledAuctions + 1;
  if (auction.competition == CompetitionClass.NONE) {
    control.settledEmpty = control.settledEmpty + 1;
  } else if (auction.competition == CompetitionClass.SOLE) {
    control.settledSole = control.settledSole + 1;
  } else {
    control.settledContested = control.settledContested + 1;
  }
  if (auction.thin) {
    control.settledThin = control.settledThin + 1;
  }
  if (auction.reserveBound) {
    control.settledReserveBound = control.settledReserveBound + 1;
  }
  control.revealedBidderSum = control.revealedBidderSum + auction.revealedCount;
  if (best !== null) {
    control.clearingBpsSum = control.clearingBpsSum + auction.clearingBps;
    control.winnerMarginBpsSum = control.winnerMarginBpsSum + auction.winnerMarginBps;
    // hasWinnerSeen, not `minBestBps == 0`, is the "nothing recorded yet" test. 0 is a
    // legal bestBps: reveal() accepts bps == 0 when reserveBps == 0 (:187) and the
    // empty-book arm (:196) makes that bidder the winner. With 0 as the sentinel a
    // genuine 0 reads as unset, so the next auction overwrites it and the reported
    // minimum can only climb away from the truth.
    if (!control.hasWinnerSeen || auction.bestBps < control.minBestBps) {
      control.minBestBps = auction.bestBps;
    }
    if (!control.hasWinnerSeen || auction.bestBps > control.maxBestBps) {
      control.maxBestBps = auction.bestBps;
    }
    control.hasWinnerSeen = true;
  }
  control.lastSettledAuction = auction.id;
  control.lastUpdateBlock = event.block.number;
  control.save();

  const record = new AuctionSettledEvent(newEventId(event));
  record.kind = EventKind.AUCTION_SETTLED;
  record.auction = auction.id;
  record.blockNumber = event.block.number;
  record.timestamp = event.block.timestamp;
  record.txHash = event.transaction.hash;
  record.logIndex = event.logIndex.toI32();
  record.actor = event.transaction.from; // settle is permissionless (:260-261)
  record.winner = winnerAddress;
  record.clearingBps = clearingBps;
  record.winnerForfeited = winnerForfeited;
  record.matchesDerivation = matches;
  record.makerDefaulted = makerDefaulted;
  record.save();

  protocol.cumulativeSettleCount = protocol.cumulativeSettleCount + 1;
  const snapshot = touchUsage(protocol, event, event.transaction.from);
  snapshot.dailySettles = snapshot.dailySettles + 1;
  snapshot.save();
}

// ---- 5.6 recordBondClaimed -------------------------------------------------------
// Source: claimBond(), src/book/GlasshouseBook.sol:284-298; GlasshouseBookV2.sol:367-381.

export function recordBondClaimed(
  event: ethereum.Event,
  makerAddress: Address,
  orderHash: Bytes,
  bidderAddress: Address,
  amount: BigInt,
): void {
  const protocol = getOrCreateProtocol(event.block);

  const id = auctionId(event.address, makerAddress, orderHash);
  const auction = Auction.load(id);
  if (auction === null) {
    log.critical("BondClaimed for an unknown auction: {}", [id.toHexString()]);
    return;
  }

  const bid = Bid.load(bidId(id, bidderAddress));
  if (bid === null) {
    log.critical("BondClaimed with no bid: auction {} bidder {}", [
      id.toHexString(),
      bidderAddress.toHexString(),
    ]);
    return;
  }

  bid.bondStatus = BondStatus.RETURNED;
  bid.bondClaimedAtBlock = event.block.number;
  bid.bondClaimedTx = event.transaction.hash;
  bid.save();

  auction.bondsReturnedCount = auction.bondsReturnedCount + 1;
  auction.save();

  const record = new BondClaimedEvent(newEventId(event));
  record.kind = EventKind.BOND_CLAIMED;
  record.auction = auction.id;
  record.blockNumber = event.block.number;
  record.timestamp = event.block.timestamp;
  record.txHash = event.transaction.hash;
  record.logIndex = event.logIndex.toI32();
  record.actor = bidderAddress;
  record.bid = bid.id;
  record.amount = amount;
  record.save();

  const snapshot = touchUsage(protocol, event, bidderAddress);
  snapshot.save();
}

// ---- 5.7 recordForfeitClaimed ----------------------------------------------------
// Source: claimForfeit(), src/book/GlasshouseBook.sol:306-320; GlasshouseBookV2.sol:389-404.
// The v1 event does not name the bidder (:82): `bidderAddress` is null and the bid is
// joined via settledWinner. The contract charges _bids[k][a.best] (:312), and a.best is
// what AuctionSettled emitted as winner, so the join is one extra load, never wrong. The
// v2 event names the bidder (v2.md 3.6), and it is used as given.

export function recordForfeitClaimed(
  event: ethereum.Event,
  makerAddress: Address,
  orderHash: Bytes,
  bidderAddress: Address | null,
  amount: BigInt,
): void {
  const protocol = getOrCreateProtocol(event.block);

  const id = auctionId(event.address, makerAddress, orderHash);
  const auction = Auction.load(id);
  if (auction === null) {
    log.critical("ForfeitClaimed for an unknown auction: {}", [id.toHexString()]);
    return;
  }

  let winner: Bytes | null = bidderAddress;
  if (winner === null) {
    // claimForfeit requires settled && winnerForfeited (:309-310), and winnerForfeited
    // is only ever true when a.best != 0 (:277), so settledWinner is set and non-zero.
    winner = auction.settledWinner;
  }
  if (winner === null || winner.equals(Address.zero())) {
    log.critical("ForfeitClaimed with no settled winner for auction {}", [id.toHexString()]);
    return;
  }

  const bid = Bid.load(bidId(id, winner));
  if (bid === null) {
    log.critical("ForfeitClaimed with no winning bid: auction {} winner {}", [
      id.toHexString(),
      winner.toHexString(),
    ]);
    return;
  }

  bid.bondStatus = BondStatus.FORFEITED_TO_MAKER;
  bid.bondClaimedAtBlock = event.block.number;
  bid.bondClaimedTx = event.transaction.hash;
  bid.save();

  auction.forfeitClaimed = true;
  auction.forfeitAmount = amount;
  auction.save();

  const record = new ForfeitClaimedEvent(newEventId(event));
  record.kind = EventKind.FORFEIT_CLAIMED;
  record.auction = auction.id;
  record.blockNumber = event.block.number;
  record.timestamp = event.block.timestamp;
  record.txHash = event.transaction.hash;
  record.logIndex = event.logIndex.toI32();
  record.actor = makerAddress;
  record.bid = bid.id;
  record.amount = amount;
  record.save();

  const snapshot = touchUsage(protocol, event, makerAddress);
  snapshot.save();
}

// ---- 5.8 recordUnrevealedForfeited -----------------------------------------------
// Source: claimUnrevealed(), src/book/GlasshouseBook.sol:329-342; GlasshouseBookV2.sol:416-430.
// This event names the bidder, so no join is needed. `recipient` is the maker in v1. In
// v2 it is the burn address 0x...dEaD, or the winner if the maker defaulted (D-v2-3):
// v2 never pays the maker, which would make a withheld shill free.

export function recordUnrevealedForfeited(
  event: ethereum.Event,
  makerAddress: Address,
  orderHash: Bytes,
  bidderAddress: Address,
  amount: BigInt,
  recipient: Address,
): void {
  const protocol = getOrCreateProtocol(event.block);

  const id = auctionId(event.address, makerAddress, orderHash);
  const auction = Auction.load(id);
  if (auction === null) {
    log.critical("UnrevealedForfeited for an unknown auction: {}", [id.toHexString()]);
    return;
  }

  const bid = Bid.load(bidId(id, bidderAddress));
  if (bid === null) {
    log.critical("UnrevealedForfeited with no bid: auction {} bidder {}", [
      id.toHexString(),
      bidderAddress.toHexString(),
    ]);
    return;
  }

  bid.bondStatus = BondStatus.UNREVEALED_FORFEITED;
  bid.bondClaimedAtBlock = event.block.number;
  bid.bondClaimedTx = event.transaction.hash;
  bid.save();

  auction.unrevealedForfeitedCount = auction.unrevealedForfeitedCount + 1;
  auction.unrevealedForfeitedAmount = auction.unrevealedForfeitedAmount.plus(amount);
  auction.save();

  const bidderResult = getOrCreateAccount(bidderAddress, event.block);
  const bidder = bidderResult.account;
  // As in recordBidRevealed: the commit that this forfeit punishes already counted the
  // account as a bidder, so this gate is belt and braces, not a live path.
  const firstAsBidder = isFirstAsBidder(bidder);
  bidder.unrevealedForfeits = bidder.unrevealedForfeits + 1;
  bidder.save();
  if (bidderResult.isNew) {
    protocol.cumulativeUniqueUsers = protocol.cumulativeUniqueUsers + 1;
  }
  if (firstAsBidder) {
    protocol.cumulativeUniqueBidders = protocol.cumulativeUniqueBidders + 1;
  }

  const record = new UnrevealedForfeitedEvent(newEventId(event));
  record.kind = EventKind.UNREVEALED_FORFEITED;
  record.auction = auction.id;
  record.blockNumber = event.block.number;
  record.timestamp = event.block.timestamp;
  record.txHash = event.transaction.hash;
  record.logIndex = event.logIndex.toI32();
  record.actor = makerAddress;
  record.bid = bid.id;
  record.amount = amount;
  record.recipient = recipient;
  record.save();

  const snapshot = touchUsage(protocol, event, makerAddress);
  snapshot.save();
}

// ---- parameter set label ----------------------------------------------------------

function parameterSetOf(
  commitBlocks: BigInt,
  revealBlocks: BigInt,
  exclusiveBlocks: BigInt,
  reserveBps: i32,
  maxBps: i32,
): string {
  if (
    commitBlocks.equals(ADVOCATED_COMMIT_BLOCKS) &&
    revealBlocks.equals(ADVOCATED_REVEAL_BLOCKS) &&
    exclusiveBlocks.equals(ADVOCATED_EXCLUSIVE_BLOCKS) &&
    reserveBps == ADVOCATED_RESERVE_BPS &&
    maxBps == ADVOCATED_MAX_BPS
  ) {
    return ParameterSet.ADVOCATED;
  }
  if (
    commitBlocks.equals(HUMAN_DEMO_COMMIT_BLOCKS) &&
    revealBlocks.equals(HUMAN_DEMO_REVEAL_BLOCKS) &&
    exclusiveBlocks.equals(HUMAN_DEMO_EXCLUSIVE_BLOCKS) &&
    reserveBps == HUMAN_DEMO_RESERVE_BPS &&
    maxBps == HUMAN_DEMO_MAX_BPS
  ) {
    return ParameterSet.HUMAN_DEMO;
  }
  return ParameterSet.OTHER;
}

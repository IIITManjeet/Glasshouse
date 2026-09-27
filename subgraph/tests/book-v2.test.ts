// Unit tests for src/factory.ts and src/book-v2.ts: rooms, and what the v2 Book adds.
//
// docs/design/v2.md section 6.4. What is pinned:
//
//   - RoomCreated saves the Room and starts the GlasshouseBookV2 template at the Book;
//     every room shares one Protocol, keyed by the factory;
//   - the same (maker, orderHash) auctioned in two rooms is two Auctions, and the top-2
//     replay runs through the v2 handlers exactly as through v1's;
//   - every v2 event handler: the maker bond (MakerDefaulted, MakerBondClaimed and the
//     makerDefaultMatchesEvidence self-test), revealFor by a stranger, the timelock
//     ciphertext, the v2 ForfeitClaimed/UnrevealedForfeited shapes, and the queue
//     (enqueue, withdraw, openNext skipping a withdrawn entry, as _nextQueued does).
//
// Blocks as in book.test.ts: opened at 1000, commitBlocks 30, revealBlocks 30,
// exclusiveBlocks 15. The factory address is FACTORY_ADDRESS, the Phase 2 placeholder,
// because the mapping keys Protocol by that constant.

import { Address, BigInt, Bytes, ethereum } from "@graphprotocol/graph-ts";
import {
  assert,
  beforeEach,
  clearStore,
  createMockedFunction,
  describe,
  newMockEvent,
  test,
} from "matchstick-as/assembly/index";

import { RoomCreated } from "../generated/GlasshouseBookFactory/GlasshouseBookFactory";
import {
  AuctionOpened,
  AuctionSettled,
  BidCommitted,
  BidRevealed,
  BondClaimed,
  AuctionFilled,
  ForfeitClaimed,
  MakerBondClaimed,
  MakerDefaulted,
  QueuedRoundOpened,
  QueuedRoundWithdrawn,
  RoundsEnqueued,
  UnrevealedForfeited,
} from "../generated/templates/GlasshouseBookV2/GlasshouseBookV2";
import {
  Account,
  Auction,
  Bid,
  BidCommittedEvent,
  BidRevealedEvent,
  ForfeitClaimedEvent,
  MakerBondClaimedEvent,
  MakerDefaultedEvent,
  MakerQueue,
  Protocol,
  QueuedRound,
  QueuedRoundOpenedEvent,
  ReserveControl,
  Room,
  RoomCreatedEvent,
  Token,
  UnrevealedForfeitedEvent,
} from "../generated/schema";
import {
  handleAuctionFilled,
  handleAuctionOpened,
  handleAuctionSettled,
  handleBidCommitted,
  handleBidRevealed,
  handleBondClaimed,
  handleForfeitClaimed,
  handleMakerBondClaimed,
  handleMakerDefaulted,
  handleQueuedRoundOpened,
  handleQueuedRoundWithdrawn,
  handleRoundsEnqueued,
  handleUnrevealedForfeited,
  makerQueueId,
  queuedRoundId,
} from "../src/book-v2";
import { handleRoomCreated } from "../src/factory";
import { FACTORY_ADDRESS } from "../src/constants";
import { auctionId, bidId, newEventId, reserveControlId } from "../src/helpers";

// ---- fixtures ---------------------------------------------------------------------

const AQUA = Address.fromString("0x1111113CCf1426A8E30e2bfF5E005d929bF6a90a");
const ROOM_A = Address.fromString("0x00000000000000000000000000000000000000a1");
const ROOM_B = Address.fromString("0x00000000000000000000000000000000000000b2");
const CREATOR = Address.fromString("0x9999999999999999999999999999999999999999");
const MAKER = Address.fromString("0x1111111111111111111111111111111111111111");
const BIDDER_A = Address.fromString("0xaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa");
const BIDDER_B = Address.fromString("0xbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb");
const BIDDER_C = Address.fromString("0xcccccccccccccccccccccccccccccccccccccccc");
const KEEPER = Address.fromString("0xdddddddddddddddddddddddddddddddddddddddd");
const OFFER_TOKEN = Address.fromString("0x4200000000000000000000000000000000000006");
const ORDER = Bytes.fromHexString(
  "0x1111111111111111111111111111111111111111111111111111111111111111",
);
const ORDER_2 = Bytes.fromHexString(
  "0x2222222222222222222222222222222222222222222222222222222222222222",
);
const ORDER_3 = Bytes.fromHexString(
  "0x3333333333333333333333333333333333333333333333333333333333333333",
);
const ZERO_ROOT = Bytes.fromHexString(
  "0x0000000000000000000000000000000000000000000000000000000000000000",
);
const INVITE_ROOT = Bytes.fromHexString(
  "0xabababababababababababababababababababababababababababababababab",
);

// tokenIn is the zero address, as in book.test.ts: getOrCreateToken makes no eth_call
// for it. offerToken is the zero address too unless a test says otherwise.
const NO_TOKEN = Address.zero();

const OPENED_AT: i32 = 1000;
const COMMIT_END: i32 = 1030;
const REVEAL_END: i32 = 1060;
const EXCLUSIVE_BLOCKS: i32 = 15;

let nonce = 0;

function base(address: Address, block: i32): ethereum.Event {
  const event = newMockEvent();
  nonce = nonce + 1;
  event.address = address;
  event.block.number = BigInt.fromI32(block);
  event.block.timestamp = BigInt.fromI32(1767225600 + block * 2);
  event.transaction.hash = Bytes.fromI32(nonce);
  event.transaction.from = KEEPER;
  event.logIndex = BigInt.fromI32(0);
  event.parameters = new Array<ethereum.EventParam>();
  return event;
}

function param(name: string, value: ethereum.Value): ethereum.EventParam {
  return new ethereum.EventParam(name, value);
}

function uint(value: i32): ethereum.Value {
  return ethereum.Value.fromUnsignedBigInt(BigInt.fromI32(value));
}

function addr(value: Address): ethereum.Value {
  return ethereum.Value.fromAddress(value);
}

function hash(value: Bytes): ethereum.Value {
  return ethereum.Value.fromFixedBytes(value);
}

/// 160 bytes, the TLOCK_CIPHERTEXT_LEN the Book checks at commit (v2.md 4.4).
function ciphertextOf(fill: i32): Bytes {
  const out = new Bytes(160);
  for (let i = 0; i < 160; i++) {
    out[i] = <u8>(fill + i);
  }
  return out;
}

function createRoom(book: Address, root: Bytes, name: string): RoomCreated {
  const event = changetype<RoomCreated>(base(FACTORY_ADDRESS, 900));
  event.parameters.push(param("book", addr(book)));
  event.parameters.push(param("creator", addr(CREATOR)));
  event.parameters.push(param("inviteRoot", ethereum.Value.fromFixedBytes(root)));
  event.parameters.push(param("name", ethereum.Value.fromString(name)));
  handleRoomCreated(event);
  return event;
}

function openIn(
  book: Address,
  order: Bytes,
  reserveBps: i32,
  maxBps: i32,
  makerBond: i32,
  offerToken: Address,
  tlockRound: i32,
): AuctionOpened {
  const event = changetype<AuctionOpened>(base(book, OPENED_AT));
  event.parameters.push(param("maker", addr(MAKER)));
  event.parameters.push(param("orderHash", hash(order)));
  event.parameters.push(param("router", addr(book)));
  event.parameters.push(param("tokenIn", addr(NO_TOKEN)));
  event.parameters.push(param("commitEnd", uint(COMMIT_END)));
  event.parameters.push(param("revealEnd", uint(REVEAL_END)));
  event.parameters.push(param("exclusiveBlocks", uint(EXCLUSIVE_BLOCKS)));
  event.parameters.push(param("reserveBps", uint(reserveBps)));
  event.parameters.push(param("maxBps", uint(maxBps)));
  event.parameters.push(param("bond", uint(0)));
  event.parameters.push(param("makerBond", uint(makerBond)));
  event.parameters.push(param("offerToken", addr(offerToken)));
  event.parameters.push(param("minOffer", uint(makerBond > 0 ? 400 : 0)));
  event.parameters.push(param("tlockRound", uint(tlockRound)));
  handleAuctionOpened(event);
  return event;
}

function open(book: Address, order: Bytes): void {
  openIn(book, order, 50, 500, 0, NO_TOKEN, 0);
}

function commit(book: Address, order: Bytes, bidder: Address, commitIdx: i32, ciphertext: Bytes): Bytes {
  const event = changetype<BidCommitted>(base(book, 1010 + commitIdx));
  event.parameters.push(param("maker", addr(MAKER)));
  event.parameters.push(param("orderHash", hash(order)));
  event.parameters.push(param("bidder", addr(bidder)));
  event.parameters.push(param("commitIdx", uint(commitIdx)));
  event.parameters.push(param("ciphertext", ethereum.Value.fromBytes(ciphertext)));
  handleBidCommitted(event);
  return newEventId(event);
}

function commitPlain(book: Address, order: Bytes, bidder: Address, commitIdx: i32): Bytes {
  return commit(book, order, bidder, commitIdx, new Bytes(0));
}

function revealBy(
  book: Address,
  order: Bytes,
  bidder: Address,
  bps: i32,
  revealedBy: Address,
  block: i32,
): Bytes {
  const event = changetype<BidRevealed>(base(book, block));
  event.parameters.push(param("maker", addr(MAKER)));
  event.parameters.push(param("orderHash", hash(order)));
  event.parameters.push(param("bidder", addr(bidder)));
  event.parameters.push(param("bps", uint(bps)));
  event.parameters.push(param("revealedBy", addr(revealedBy)));
  handleBidRevealed(event);
  return newEventId(event);
}

function reveal(book: Address, order: Bytes, bidder: Address, bps: i32, block: i32): Bytes {
  return revealBy(book, order, bidder, bps, bidder, block);
}

function fill(book: Address, order: Bytes, taker: Address, block: i32): void {
  const event = changetype<AuctionFilled>(base(book, block));
  event.parameters.push(param("maker", addr(MAKER)));
  event.parameters.push(param("orderHash", hash(order)));
  event.parameters.push(param("taker", addr(taker)));
  event.parameters.push(param("amountIn", uint(1000)));
  event.parameters.push(param("amountOut", uint(999)));
  handleAuctionFilled(event);
}

function makerDefault(book: Address, order: Bytes, reason: i32, block: i32): Bytes {
  const event = changetype<MakerDefaulted>(base(book, block));
  event.parameters.push(param("maker", addr(MAKER)));
  event.parameters.push(param("orderHash", hash(order)));
  event.parameters.push(param("reason", uint(reason)));
  event.parameters.push(param("observed", uint(0)));
  event.parameters.push(param("required", uint(400)));
  handleMakerDefaulted(event);
  return newEventId(event);
}

function settle(
  book: Address,
  order: Bytes,
  winner: Address,
  clearingBps: i32,
  winnerForfeited: boolean,
  makerDefaulted: boolean,
  block: i32,
): void {
  const event = changetype<AuctionSettled>(base(book, block));
  event.parameters.push(param("maker", addr(MAKER)));
  event.parameters.push(param("orderHash", hash(order)));
  event.parameters.push(param("winner", addr(winner)));
  event.parameters.push(param("clearingBps", uint(clearingBps)));
  event.parameters.push(param("winnerForfeited", ethereum.Value.fromBoolean(winnerForfeited)));
  event.parameters.push(param("makerDefaulted", ethereum.Value.fromBoolean(makerDefaulted)));
  handleAuctionSettled(event);
}

function claimBond(book: Address, order: Bytes, bidder: Address, block: i32): void {
  const event = changetype<BondClaimed>(base(book, block));
  event.parameters.push(param("maker", addr(MAKER)));
  event.parameters.push(param("orderHash", hash(order)));
  event.parameters.push(param("bidder", addr(bidder)));
  event.parameters.push(param("amount", uint(0)));
  handleBondClaimed(event);
}

function claimForfeit(book: Address, order: Bytes, bidder: Address, block: i32): Bytes {
  const event = changetype<ForfeitClaimed>(base(book, block));
  event.parameters.push(param("maker", addr(MAKER)));
  event.parameters.push(param("orderHash", hash(order)));
  event.parameters.push(param("bidder", addr(bidder)));
  event.parameters.push(param("amount", uint(0)));
  handleForfeitClaimed(event);
  return newEventId(event);
}

function claimUnrevealed(
  book: Address,
  order: Bytes,
  bidder: Address,
  recipient: Address,
  block: i32,
): Bytes {
  const event = changetype<UnrevealedForfeited>(base(book, block));
  event.parameters.push(param("maker", addr(MAKER)));
  event.parameters.push(param("orderHash", hash(order)));
  event.parameters.push(param("bidder", addr(bidder)));
  event.parameters.push(param("amount", uint(0)));
  event.parameters.push(param("recipient", addr(recipient)));
  handleUnrevealedForfeited(event);
  return newEventId(event);
}

function claimMakerBond(
  book: Address,
  order: Bytes,
  to: Address,
  slashed: boolean,
  block: i32,
): Bytes {
  const event = changetype<MakerBondClaimed>(base(book, block));
  event.parameters.push(param("maker", addr(MAKER)));
  event.parameters.push(param("orderHash", hash(order)));
  event.parameters.push(param("to", addr(to)));
  event.parameters.push(param("amount", uint(7)));
  event.parameters.push(param("slashed", ethereum.Value.fromBoolean(slashed)));
  handleMakerBondClaimed(event);
  return newEventId(event);
}

function enqueue(book: Address, fromIndex: i32, count: i32, block: i32): void {
  const event = changetype<RoundsEnqueued>(base(book, block));
  event.parameters.push(param("maker", addr(MAKER)));
  event.parameters.push(param("fromIndex", uint(fromIndex)));
  event.parameters.push(param("count", uint(count)));
  handleRoundsEnqueued(event);
}

function withdraw(book: Address, index: i32, order: Bytes, block: i32): void {
  const event = changetype<QueuedRoundWithdrawn>(base(book, block));
  event.parameters.push(param("maker", addr(MAKER)));
  event.parameters.push(param("index", uint(index)));
  event.parameters.push(param("orderHash", hash(order)));
  handleQueuedRoundWithdrawn(event);
}

/// openNext as the Book emits it: AuctionOpened then QueuedRoundOpened, one transaction.
function openNext(book: Address, order: Bytes, opener: Address, tip: i32): Bytes {
  open(book, order);
  const event = changetype<QueuedRoundOpened>(base(book, OPENED_AT));
  event.parameters.push(param("maker", addr(MAKER)));
  event.parameters.push(param("orderHash", hash(order)));
  event.parameters.push(param("opener", addr(opener)));
  event.parameters.push(param("tip", uint(tip)));
  handleQueuedRoundOpened(event);
  return newEventId(event);
}

function auctionOf(book: Address, order: Bytes): Auction {
  return Auction.load(auctionId(book, MAKER, order))!;
}

function bidOf(book: Address, order: Bytes, bidder: Address): Bid {
  return Bid.load(bidId(auctionId(book, MAKER, order), bidder))!;
}

function mockFactoryAqua(): void {
  createMockedFunction(FACTORY_ADDRESS, "aqua", "aqua():(address)").returns([
    ethereum.Value.fromAddress(AQUA),
  ]);
}

function setUp(): void {
  clearStore();
  mockFactoryAqua();
  createRoom(ROOM_A, ZERO_ROOT, "Glasshouse");
}

// ---- the factory -------------------------------------------------------------------

describe("handleRoomCreated", () => {
  beforeEach(() => {
    clearStore();
    mockFactoryAqua();
  });

  test("saves the Room and starts the GlasshouseBookV2 template at the Book", () => {
    const event = createRoom(ROOM_A, ZERO_ROOT, "Glasshouse");

    assert.dataSourceCount("GlasshouseBookV2", 1);
    assert.dataSourceExists("GlasshouseBookV2", ROOM_A.toHexString());

    const room = Room.load(ROOM_A)!;
    assert.bytesEquals(FACTORY_ADDRESS, room.protocol);
    assert.bytesEquals(FACTORY_ADDRESS, room.factory!);
    assert.bytesEquals(CREATOR, room.creator!);
    assert.bytesEquals(ZERO_ROOT, room.inviteRoot);
    assert.stringEquals("Glasshouse", room.name);
    assert.booleanEquals(true, room.isPublic);
    assert.booleanEquals(false, room.isLegacy);
    assert.bytesEquals(AQUA, room.aqua!);
    assert.bigIntEquals(BigInt.fromI32(900), room.createdAtBlock);
    assert.i32Equals(0, room.auctionCount);

    const record = RoomCreatedEvent.load(newEventId(event))!;
    assert.stringEquals("ROOM_CREATED", record.kind);
    assert.bytesEquals(ROOM_A, record.room);
    assert.bytesEquals(CREATOR, record.actor);

    assert.i32Equals(1, Account.load(CREATOR)!.roomsCreated);
  });

  // One Protocol for the whole subgraph, keyed by the factory. Keyed by Book it would
  // have been one per room (v2.md F-v2-2).
  test("every room shares one Protocol, and an invite-only room is not public", () => {
    createRoom(ROOM_A, ZERO_ROOT, "Glasshouse");
    createRoom(ROOM_B, INVITE_ROOT, "friends");

    assert.dataSourceCount("GlasshouseBookV2", 2);
    assert.entityCount("Protocol", 1);
    const protocol = Protocol.load(FACTORY_ADDRESS)!;
    assert.i32Equals(2, protocol.cumulativeRoomCount);
    assert.i32Equals(1, protocol.cumulativeUniqueUsers); // the one creator
    assert.stringEquals("2.0.0", protocol.schemaVersion);

    const invite = Room.load(ROOM_B)!;
    assert.booleanEquals(false, invite.isPublic);
    assert.bytesEquals(INVITE_ROOT, invite.inviteRoot);
    assert.i32Equals(2, Account.load(CREATOR)!.roomsCreated);
  });
});

// ---- rooms and ids -----------------------------------------------------------------

describe("rooms and ids", () => {
  beforeEach(() => {
    setUp();
    createRoom(ROOM_B, ZERO_ROOT, "second");
  });

  // The reason the ids changed: the key is unique per Book, not per chain (F-v2-3).
  test("the same (maker, orderHash) in two rooms is two Auctions", () => {
    open(ROOM_A, ORDER);
    open(ROOM_B, ORDER);
    commitPlain(ROOM_A, ORDER, BIDDER_A, 0);

    assert.entityCount("Auction", 2);
    const a = auctionOf(ROOM_A, ORDER);
    const b = auctionOf(ROOM_B, ORDER);
    assert.bytesEquals(ROOM_A, a.room);
    assert.bytesEquals(ROOM_B, b.room);
    assert.i32Equals(1, a.committedCount);
    assert.i32Equals(0, b.committedCount);
    assert.i32Equals(1, Room.load(ROOM_A)!.auctionCount);
    assert.i32Equals(1, Room.load(ROOM_B)!.auctionCount);
    assert.i32Equals(2, Protocol.load(FACTORY_ADDRESS)!.cumulativeAuctionCount);

    // One ReserveControl per maker per room.
    assert.entityCount("ReserveControl", 2);
    assert.bytesEquals(ROOM_B, ReserveControl.load(reserveControlId(ROOM_B, MAKER))!.room);
  });

  // The v1 suite's two sharpest replay cases, re-run through the v2 handlers: the replay
  // is shared code, and this proves the template reaches it.
  test("the top-2 replay: a tie revealed high-index first goes to the lower index", () => {
    open(ROOM_A, ORDER);
    commitPlain(ROOM_A, ORDER, BIDDER_A, 0);
    commitPlain(ROOM_A, ORDER, BIDDER_B, 1);
    reveal(ROOM_A, ORDER, BIDDER_B, 250, 1040);
    reveal(ROOM_A, ORDER, BIDDER_A, 250, 1041);

    const a = auctionOf(ROOM_A, ORDER);
    assert.bytesEquals(BIDDER_A, a.bestBidder!);
    assert.i32Equals(250, a.bestBps);
    assert.i32Equals(250, a.secondBps);
    assert.i32Equals(250, a.clearingBps);
    assert.stringEquals("CONTESTED", a.competition);
    assert.booleanEquals(true, bidOf(ROOM_A, ORDER, BIDDER_B).tookLead);
    assert.booleanEquals(false, bidOf(ROOM_A, ORDER, BIDDER_B).leading);
  });

  test("the top-2 replay: with reserveBps 0 a bid of 0 wins an empty book", () => {
    openIn(ROOM_A, ORDER, 0, 500, 0, NO_TOKEN, 0);
    commitPlain(ROOM_A, ORDER, BIDDER_A, 0);
    reveal(ROOM_A, ORDER, BIDDER_A, 0, 1040);

    const a = auctionOf(ROOM_A, ORDER);
    assert.bytesEquals(BIDDER_A, a.bestBidder!);
    assert.i32Equals(0, a.clearingBps);
    assert.stringEquals("SOLE", a.competition);
  });
});

// ---- AuctionOpened and the timelock ciphertext -------------------------------------

describe("handleAuctionOpened and handleBidCommitted", () => {
  beforeEach(() => {
    setUp();
  });

  test("records the v2 parameters, and a bonded round's maker bond as HELD", () => {
    createMockedFunction(OFFER_TOKEN, "name", "name():(string)").returns([
      ethereum.Value.fromString("Wrapped Ether"),
    ]);
    createMockedFunction(OFFER_TOKEN, "symbol", "symbol():(string)").returns([
      ethereum.Value.fromString("WETH"),
    ]);
    createMockedFunction(OFFER_TOKEN, "decimals", "decimals():(uint8)").returns([
      ethereum.Value.fromI32(18),
    ]);
    openIn(ROOM_A, ORDER, 50, 500, 7, OFFER_TOKEN, 123456);

    const a = auctionOf(ROOM_A, ORDER);
    assert.bigIntEquals(BigInt.fromI32(7), a.makerBond);
    assert.bytesEquals(OFFER_TOKEN, a.offerToken!);
    assert.bigIntEquals(BigInt.fromI32(400), a.minOffer);
    assert.bigIntEquals(BigInt.fromI32(123456), a.tlockRound);
    assert.stringEquals("HELD", a.makerBondStatus!);
    assert.bigIntEquals(BigInt.zero(), a.queueIndex); // opened directly
    assert.bytesEquals(MAKER, a.openedBy);
    assert.assertTrue(a.openTip === null);
    assert.booleanEquals(false, a.makerDefaulted);
    assert.stringEquals("WETH", Token.load(OFFER_TOKEN)!.symbol!);
    assert.stringEquals("ADVOCATED", a.parameterSet);
  });

  test("an unbonded round has no maker bond status", () => {
    open(ROOM_A, ORDER);
    assert.assertTrue(auctionOf(ROOM_A, ORDER).makerBondStatus === null);
  });

  // v2.md 6.2: Bid.ciphertext and BidCommittedEvent.ciphertext. Indexed verbatim; the
  // Book stores none of it and cannot check it (3.4), and neither does the mapping.
  test("a timelock round's ciphertext is indexed verbatim on the Bid and the event", () => {
    openIn(ROOM_A, ORDER, 50, 500, 0, NO_TOKEN, 123456);
    const sealed = ciphertextOf(3);
    const recordId = commit(ROOM_A, ORDER, BIDDER_A, 0, sealed);

    const bid = bidOf(ROOM_A, ORDER, BIDDER_A);
    assert.bytesEquals(sealed, bid.ciphertext!);
    assert.i32Equals(160, bid.ciphertext!.length);
    assert.bytesEquals(sealed, BidCommittedEvent.load(recordId)!.ciphertext!);
  });

  test("a plain round's empty ciphertext is stored as null, not as 0x", () => {
    open(ROOM_A, ORDER);
    const recordId = commitPlain(ROOM_A, ORDER, BIDDER_A, 0);

    assert.assertTrue(bidOf(ROOM_A, ORDER, BIDDER_A).ciphertext === null);
    assert.assertTrue(BidCommittedEvent.load(recordId)!.ciphertext === null);
  });
});

// ---- revealFor -------------------------------------------------------------------

describe("handleBidRevealed: revealFor", () => {
  beforeEach(() => {
    setUp();
  });

  // A keeper that decrypted the ciphertext reveals for the bidder. The bid is the
  // bidder's in every count; the keeper is a user, not a bidder.
  test("a stranger's reveal credits the bidder and records who revealed", () => {
    open(ROOM_A, ORDER);
    commitPlain(ROOM_A, ORDER, BIDDER_A, 0);
    const recordId = revealBy(ROOM_A, ORDER, BIDDER_A, 300, KEEPER, 1040);

    const bid = bidOf(ROOM_A, ORDER, BIDDER_A);
    assert.booleanEquals(true, bid.revealed);
    assert.bytesEquals(KEEPER, bid.revealedBy!);
    assert.bytesEquals(BIDDER_A, auctionOf(ROOM_A, ORDER).bestBidder!);

    const record = BidRevealedEvent.load(recordId)!;
    assert.bytesEquals(KEEPER, record.revealedBy);
    assert.bytesEquals(KEEPER, record.actor);
    assert.booleanEquals(false, record.selfRevealed);

    assert.i32Equals(1, Account.load(BIDDER_A)!.bidsRevealed);
    const keeper = Account.load(KEEPER)!;
    assert.i32Equals(1, keeper.revealsForOthers);
    assert.i32Equals(0, keeper.bidsRevealed);

    const protocol = Protocol.load(FACTORY_ADDRESS)!;
    // The room's creator, the maker, the bidder and the keeper; only one of them bid.
    assert.i32Equals(4, protocol.cumulativeUniqueUsers);
    assert.i32Equals(1, protocol.cumulativeUniqueBidders);
  });

  test("a self-reveal is marked selfRevealed and counts no reveal for others", () => {
    open(ROOM_A, ORDER);
    commitPlain(ROOM_A, ORDER, BIDDER_A, 0);
    const recordId = reveal(ROOM_A, ORDER, BIDDER_A, 300, 1040);

    assert.booleanEquals(true, BidRevealedEvent.load(recordId)!.selfRevealed);
    assert.i32Equals(0, Account.load(BIDDER_A)!.revealsForOthers);
  });
});

// ---- the maker bond ----------------------------------------------------------------

describe("the maker bond", () => {
  beforeEach(() => {
    setUp();
  });

  // The whole defaulted path: flagged in the window, settle agrees, the winner gets the
  // maker bond and the unrevealed bidder's bond (D-v2-3), and reclaims their own.
  test("a default is recorded, checked at settle, and slashed to the winner", () => {
    openIn(ROOM_A, ORDER, 50, 500, 7, NO_TOKEN, 0);
    commitPlain(ROOM_A, ORDER, BIDDER_A, 0);
    commitPlain(ROOM_A, ORDER, BIDDER_B, 1);
    reveal(ROOM_A, ORDER, BIDDER_A, 300, 1040);
    const defaultId = makerDefault(ROOM_A, ORDER, 3, 1065);

    const flagged = auctionOf(ROOM_A, ORDER);
    assert.booleanEquals(true, flagged.makerDefaulted);
    assert.i32Equals(3, flagged.makerDefaultReason);
    assert.bigIntEquals(BigInt.zero(), flagged.makerDefaultObserved!);
    assert.bigIntEquals(BigInt.fromI32(400), flagged.makerDefaultRequired!);
    const record = MakerDefaultedEvent.load(defaultId)!;
    assert.stringEquals("MAKER_DEFAULTED", record.kind);
    assert.bytesEquals(KEEPER, record.actor); // checkOffer is permissionless
    assert.i32Equals(3, record.reason);
    assert.i32Equals(1, Account.load(MAKER)!.makerDefaults);

    settle(ROOM_A, ORDER, BIDDER_A, 50, false, true, 1080);
    const settled = auctionOf(ROOM_A, ORDER);
    assert.booleanEquals(true, settled.makerDefaultMatchesEvidence);
    assert.booleanEquals(true, settled.settlementMatchesDerivation);

    const slashId = claimMakerBond(ROOM_A, ORDER, BIDDER_A, true, 1081);
    assert.stringEquals("SLASHED_TO_WINNER", auctionOf(ROOM_A, ORDER).makerBondStatus!);
    const slash = MakerBondClaimedEvent.load(slashId)!;
    assert.bytesEquals(BIDDER_A, slash.to);
    assert.booleanEquals(true, slash.slashed);

    const unrevealedId = claimUnrevealed(ROOM_A, ORDER, BIDDER_B, BIDDER_A, 1082);
    assert.bytesEquals(BIDDER_A, UnrevealedForfeitedEvent.load(unrevealedId)!.recipient);
    assert.stringEquals("UNREVEALED_FORFEITED", bidOf(ROOM_A, ORDER, BIDDER_B).bondStatus);

    claimBond(ROOM_A, ORDER, BIDDER_A, 1083);
    assert.stringEquals("RETURNED", bidOf(ROOM_A, ORDER, BIDDER_A).bondStatus);
  });

  test("no default: settle agrees, and the maker bond is returned", () => {
    openIn(ROOM_A, ORDER, 50, 500, 7, NO_TOKEN, 0);
    commitPlain(ROOM_A, ORDER, BIDDER_A, 0);
    reveal(ROOM_A, ORDER, BIDDER_A, 300, 1040);
    settle(ROOM_A, ORDER, BIDDER_A, 50, false, false, 1080);

    assert.booleanEquals(true, auctionOf(ROOM_A, ORDER).makerDefaultMatchesEvidence);
    claimMakerBond(ROOM_A, ORDER, MAKER, false, 1081);
    assert.stringEquals("RETURNED", auctionOf(ROOM_A, ORDER).makerBondStatus!);
  });

  // The self-test exists so that a desynchronised mapping is visible (v2.md 6.3). Here
  // settle reports a default the mapping never saw.
  test("makerDefaultMatchesEvidence is false when settle reports an unindexed default", () => {
    openIn(ROOM_A, ORDER, 50, 500, 7, NO_TOKEN, 0);
    commitPlain(ROOM_A, ORDER, BIDDER_A, 0);
    reveal(ROOM_A, ORDER, BIDDER_A, 300, 1040);
    settle(ROOM_A, ORDER, BIDDER_A, 50, false, true, 1080);

    assert.booleanEquals(false, auctionOf(ROOM_A, ORDER).makerDefaultMatchesEvidence);
    assert.assertTrue(auctionOf(ROOM_A, ORDER).get("makerDefaultMatchesEvidence") !== null);
  });

  // v2's ForfeitClaimed names the bidder; the mapping uses it rather than the join.
  test("a v2 forfeit is charged to the bidder the event names", () => {
    open(ROOM_A, ORDER);
    commitPlain(ROOM_A, ORDER, BIDDER_A, 0);
    commitPlain(ROOM_A, ORDER, BIDDER_B, 1);
    reveal(ROOM_A, ORDER, BIDDER_A, 300, 1040);
    reveal(ROOM_A, ORDER, BIDDER_B, 100, 1041);
    fill(ROOM_A, ORDER, BIDDER_C, 1080);
    settle(ROOM_A, ORDER, BIDDER_A, 100, true, false, 1081);

    const forfeitId = claimForfeit(ROOM_A, ORDER, BIDDER_A, 1082);
    assert.stringEquals("FORFEITED_TO_MAKER", bidOf(ROOM_A, ORDER, BIDDER_A).bondStatus);
    assert.bytesEquals(
      bidId(auctionId(ROOM_A, MAKER, ORDER), BIDDER_A),
      ForfeitClaimedEvent.load(forfeitId)!.bid,
    );
    assert.booleanEquals(true, auctionOf(ROOM_A, ORDER).winnerForfeited);
  });
});

// ---- the queue ---------------------------------------------------------------------

describe("the queue", () => {
  beforeEach(() => {
    setUp();
  });

  test("enqueue creates one pending entry per round", () => {
    enqueue(ROOM_A, 0, 3, 950);

    const queue = MakerQueue.load(makerQueueId(ROOM_A, MAKER))!;
    assert.i32Equals(3, queue.enqueuedCount);
    assert.i32Equals(3, queue.pendingCount);
    assert.bigIntEquals(BigInt.zero(), queue.head);
    for (let i = 0; i < 3; i++) {
      const entry = QueuedRound.load(queuedRoundId(ROOM_A, MAKER, i))!;
      assert.stringEquals("QUEUED", entry.status);
      assert.bigIntEquals(BigInt.fromI32(i), entry.index);
      assert.assertTrue(entry.orderHash === null);
    }

    enqueue(ROOM_A, 3, 2, 951); // appended after the first batch
    assert.i32Equals(5, MakerQueue.load(makerQueueId(ROOM_A, MAKER))!.enqueuedCount);
    assert.entityCount("QueuedRound", 5);
  });

  // openNext opens in order, pays the opener, and passes over a withdrawn entry the way
  // _nextQueued does. Index 1 is withdrawn, so the second openNext opens index 2.
  test("openNext sets openedBy and openTip, and skips a withdrawn entry", () => {
    enqueue(ROOM_A, 0, 3, 950);

    const firstId = openNext(ROOM_A, ORDER, KEEPER, 5);
    const first = auctionOf(ROOM_A, ORDER);
    assert.bytesEquals(KEEPER, first.openedBy);
    assert.bigIntEquals(BigInt.fromI32(5), first.openTip!);
    assert.bigIntEquals(BigInt.fromI32(1), first.queueIndex); // 1-based, as stored
    const opened = QueuedRoundOpenedEvent.load(firstId)!;
    assert.stringEquals("QUEUED_ROUND_OPENED", opened.kind);
    assert.bytesEquals(KEEPER, opened.actor);
    assert.bytesEquals(queuedRoundId(ROOM_A, MAKER, 0), opened.queuedRound);

    const entry0 = QueuedRound.load(queuedRoundId(ROOM_A, MAKER, 0))!;
    assert.stringEquals("OPENED", entry0.status);
    assert.bytesEquals(ORDER, entry0.orderHash!);
    assert.bytesEquals(first.id, entry0.auction!);
    assert.bytesEquals(KEEPER, entry0.opener!);

    withdraw(ROOM_A, 1, ORDER_2, 1100);
    const entry1 = QueuedRound.load(queuedRoundId(ROOM_A, MAKER, 1))!;
    assert.stringEquals("WITHDRAWN", entry1.status);
    assert.bytesEquals(ORDER_2, entry1.orderHash!);

    openNext(ROOM_A, ORDER_3, KEEPER, 0);
    assert.bigIntEquals(BigInt.fromI32(3), auctionOf(ROOM_A, ORDER_3).queueIndex);
    assert.stringEquals("OPENED", QueuedRound.load(queuedRoundId(ROOM_A, MAKER, 2))!.status);

    const queue = MakerQueue.load(makerQueueId(ROOM_A, MAKER))!;
    assert.i32Equals(2, queue.openedCount);
    assert.i32Equals(1, queue.withdrawnCount);
    assert.i32Equals(0, queue.pendingCount);
    assert.bigIntEquals(BigInt.fromI32(3), queue.head);
    assert.bytesEquals(auctionId(ROOM_A, MAKER, ORDER_3), queue.lastOpened!);

    // The opener is a user of the protocol, not a maker.
    assert.i32Equals(0, Account.load(KEEPER)!.auctionsOpened);
  });

  // A withdrawn head is passed over too: the next openNext opens index 1.
  test("withdrawing the head moves openNext to the next entry", () => {
    enqueue(ROOM_A, 0, 2, 950);
    withdraw(ROOM_A, 0, ORDER, 960);
    openNext(ROOM_A, ORDER_2, KEEPER, 1);

    assert.bigIntEquals(BigInt.fromI32(2), auctionOf(ROOM_A, ORDER_2).queueIndex);
    assert.stringEquals("WITHDRAWN", QueuedRound.load(queuedRoundId(ROOM_A, MAKER, 0))!.status);
    assert.stringEquals("OPENED", QueuedRound.load(queuedRoundId(ROOM_A, MAKER, 1))!.status);
  });
});

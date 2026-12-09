// SPDX-License-Identifier: MIT
pragma solidity 0.8.30;

import { Test } from "forge-std/Test.sol";
import { console } from "forge-std/console.sol";

import { IERC20 } from "@openzeppelin/contracts/token/ERC20/IERC20.sol";

import { IAqua } from "@1inch/aqua/src/interfaces/IAqua.sol";

import { ISwapVM } from "@1inch/swap-vm/src/interfaces/ISwapVM.sol";
import { MakerTraitsLib } from "@1inch/swap-vm/src/libs/MakerTraits.sol";
import { TakerTraitsLib } from "@1inch/swap-vm/src/libs/TakerTraits.sol";
import { XYCSwap } from "@1inch/swap-vm/src/instructions/XYCSwap.sol";

import { GlasshouseAuction } from "../../src/instructions/GlasshouseAuction.sol";
import { GlasshouseBookV2 } from "../../src/book/GlasshouseBookV2.sol";
import { GlasshouseBookFactory } from "../../src/book/GlasshouseBookFactory.sol";
import { GlasshouseRouter } from "../../src/routers/GlasshouseRouter.sol";
import { IGlasshouseBookV2, OpenParams, QueuedRound } from "../../src/interfaces/IGlasshouseBookV2.sol";
import { AuctionStatus } from "../../src/interfaces/IGlasshouseBook.sol";

interface IWETH {
    function deposit() external payable;
}

/// @title AquaBaseForkV2
/// @notice The v2 Book against the OFFICIAL Aqua on a Base fork: the fork list of
///         `docs/design/v2.md` §3.9, run before any mainnet deploy (D-v2-11).
///
/// Real Base state upstream, exactly as in `AquaBaseFork.t.sol`:
///   Aqua  0x1111113ccf1426a8e30e2bff5e005d929bf6a90a
///   WETH  0x4200000000000000000000000000000000000006
///   USDC  0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913
///
/// Ours: the factory, the public room it creates (`create(0, "Glasshouse")`, as the
/// Ignition module does), and a fresh copy of the deployable router. A fresh router rather
/// than the live one because the live one is `Ownable` to the house key and nothing here
/// needs it; the router is byte-identical either way (I-10) and knows no Book (§2).
///
/// What the maker bond is checked against is the real thing: `rawBalances` on the real
/// Aqua, `balanceOf`/`allowance` on real USDC. Nothing here is a mock.
///
/// @dev Skips visibly without a fork, like `AquaBaseFork.t.sol:108-115`: a green tick with
///      no fork behind it would be a lie about the only real-Aqua evidence there is.
contract AquaBaseForkV2 is Test {
    address internal constant AQUA = 0x1111113CCf1426A8E30e2bfF5E005d929bF6a90a;
    address internal constant WETH = 0x4200000000000000000000000000000000000006;
    address internal constant USDC = 0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913;

    GlasshouseBookFactory internal factory;
    GlasshouseBookV2 internal book;
    GlasshouseRouter internal router;

    address internal maker;
    address internal winner;
    address internal rival;
    address internal stranger;

    uint256 internal constant BALANCE_WETH = 10 ether;
    uint256 internal constant BALANCE_USDC = 40_000e6;
    uint256 internal constant SWAP_AMOUNT = 0.01 ether;

    // The `advocated` set from config/auction.json.
    uint40 internal constant COMMIT_BLOCKS = 30;
    uint40 internal constant REVEAL_BLOCKS = 30;
    uint40 internal constant EXCLUSIVE_BLOCKS = 15;
    uint24 internal constant RESERVE_BPS = 50;
    uint24 internal constant MAX_BPS = 500;

    uint128 internal constant BOND = 0.001 ether;
    uint128 internal constant MAKER_BOND = 0.0005 ether;
    uint128 internal constant TIP = 0.0001 ether;
    /// @dev What the maker promises in USDC: the whole declared depth.
    uint128 internal constant MIN_OFFER = uint128(BALANCE_USDC);
    /// @dev Any non-zero round: the Book records it and checks only the ciphertext length.
    uint64 internal constant TLOCK_ROUND = 40_000_000;

    uint24 internal constant WINNING_BID = 400;
    uint24 internal constant RIVAL_BID = 250;

    bool internal forked;

    function setUp() public {
        try vm.createSelectFork(vm.envOr("BASE_RPC_URL", string("https://mainnet.base.org"))) {
            forked = true;
        } catch {
            return;
        }
        require(AQUA.code.length > 0, "Aqua absent: not a Base fork");
        console.log("   fork block", block.number);

        maker = makeAddr("maker");
        winner = makeAddr("winner");
        rival = makeAddr("rival");
        stranger = makeAddr("stranger");

        router = new GlasshouseRouter(AQUA, WETH, address(this), "GlasshouseRouter", "1.0.0");
        factory = new GlasshouseBookFactory(AQUA, address(router));
        book = GlasshouseBookV2(factory.create(bytes32(0), "Glasshouse"));

        // The maker holds the USDC it offers and the WETH its bond is paid in.
        vm.deal(maker, 100 ether);
        vm.prank(maker);
        IWETH(WETH).deposit{ value: 50 ether }();
        deal(USDC, maker, 1_000_000e6);

        address[3] memory bidders = [winner, rival, stranger];
        for (uint256 i; i < bidders.length; ++i) {
            vm.deal(bidders[i], 10 ether);
            vm.startPrank(bidders[i]);
            IWETH(WETH).deposit{ value: 5 ether }();
            IERC20(WETH).approve(address(book), type(uint256).max); // bidder bonds
            IERC20(WETH).approve(address(router), type(uint256).max); // the fill
            vm.stopPrank();
        }

        vm.startPrank(maker);
        IERC20(WETH).approve(AQUA, type(uint256).max);
        IERC20(USDC).approve(AQUA, type(uint256).max);
        // F-v2-5: the maker bond and tips need tokenIn allowance to the Book too.
        IERC20(WETH).approve(address(book), type(uint256).max);
        vm.stopPrank();
    }

    modifier onlyForked() {
        if (!forked) vm.skip(true);
        _;
    }

    // --- order construction (Aqua mode, gate before the curve, hook at the Book) --------

    /// @param salt Rides in hook data the Book ignores, to get distinct orders in one test.
    function _order(uint32 salt) internal view returns (ISwapVM.Order memory) {
        return MakerTraitsLib.build(
            MakerTraitsLib.Args({
                maker: maker,
                tokenA: WETH,
                tokenB: USDC,
                shouldUnwrapWeth: false,
                useAquaInsteadOfSignature: true,
                allowZeroAmountIn: false,
                receiver: address(0),
                hasPreTransferInHook: false,
                hasPostTransferInHook: true,
                hasPreTransferOutHook: false,
                hasPostTransferOutHook: false,
                preTransferInTarget: address(0),
                preTransferInData: "",
                postTransferInTarget: address(book),
                postTransferInData: abi.encodePacked(salt),
                preTransferOutTarget: address(0),
                preTransferOutData: "",
                postTransferOutTarget: address(0),
                postTransferOutData: "",
                program: bytes.concat(GlasshouseAuction.build(address(book), MAX_BPS), XYCSwap.build())
            })
        );
    }

    function _takerData(address to) internal pure returns (bytes memory) {
        return TakerTraitsLib.build(
            TakerTraitsLib.Args({
                taker: address(0),
                isExactIn: true,
                shouldUnwrapWeth: false,
                isStrictThresholdAmount: false,
                isFirstTransferFromTaker: false,
                useTransferFromAndAquaPush: true,
                isAToB: true,
                allowPartialFill: false,
                threshold: "",
                to: to,
                deadline: 0,
                hasPreTransferInCallback: false,
                hasPreTransferOutCallback: false,
                preTransferInHookData: "",
                postTransferInHookData: "",
                preTransferOutHookData: "",
                postTransferOutHookData: "",
                preTransferInCallbackData: "",
                preTransferOutCallbackData: "",
                instructionsArgs: "",
                signature: ""
            })
        );
    }

    function _tokens() internal pure returns (address[] memory tokens) {
        tokens = new address[](2);
        tokens[0] = WETH;
        tokens[1] = USDC;
    }

    function _ship(ISwapVM.Order memory order) internal returns (bytes32 strategyHash) {
        uint256[] memory amounts = new uint256[](2);
        amounts[0] = BALANCE_WETH;
        amounts[1] = BALANCE_USDC;
        vm.prank(maker);
        strategyHash = IAqua(AQUA).ship(address(router), abi.encode(order), _tokens(), amounts);
        assertEq(strategyHash, router.hash(order), "strategy hash must equal the order hash");
    }

    function _params(uint128 makerBond) internal view returns (OpenParams memory) {
        return OpenParams({
            router: address(router),
            commitBlocks: COMMIT_BLOCKS,
            revealBlocks: REVEAL_BLOCKS,
            tokenIn: WETH,
            exclusiveBlocks: EXCLUSIVE_BLOCKS,
            reserveBps: RESERVE_BPS,
            maxBps: MAX_BPS,
            bond: BOND,
            makerBond: makerBond,
            offerToken: USDC,
            tlockRound: TLOCK_ROUND,
            minOffer: MIN_OFFER
        });
    }

    function _openBonded(bytes32 orderHash) internal {
        vm.prank(maker);
        book.open(orderHash, _params(MAKER_BOND), new bytes32[](0));
    }

    /// @dev 160 bytes standing in for a tlock ciphertext. The Book checks the length only
    ///      (§4.5); the real encryption is exercised in test/js/tlock.test.js and in the
    ///      fork rehearsal.
    function _ciphertext(address bidder) internal pure returns (bytes memory c) {
        c = new bytes(160);
        bytes32 seed = keccak256(abi.encode(bidder));
        for (uint256 i; i < 160; ++i) c[i] = seed[i % 32];
    }

    /// @dev Two sealed bids, revealed by a stranger (anyone-can-reveal), then rolled to
    ///      the first block of the winner's window.
    function _bidAndReveal(bytes32 orderHash) internal returns (uint40 revealEnd) {
        GlasshouseBookV2.Auction memory a = book.auctions(maker, orderHash);
        revealEnd = a.revealEnd;
        bytes32[] memory noProof = new bytes32[](0);

        // Computed before the prank: an external call in the argument list would consume it.
        bytes32 cw = book.commitmentFor(winner, WINNING_BID, bytes32("w"));
        bytes32 cr = book.commitmentFor(rival, RIVAL_BID, bytes32("r"));
        vm.prank(winner);
        book.commit(maker, orderHash, cw, _ciphertext(winner), noProof);
        vm.prank(rival);
        book.commit(maker, orderHash, cr, _ciphertext(rival), noProof);

        vm.roll(a.commitEnd + 1);
        vm.startPrank(stranger);
        book.revealFor(maker, orderHash, winner, WINNING_BID, bytes32("w"));
        book.revealFor(maker, orderHash, rival, RIVAL_BID, bytes32("r"));
        vm.stopPrank();

        vm.roll(revealEnd + 1);
    }

    function _fill(ISwapVM.Order memory order) internal returns (uint256 amountOut) {
        vm.prank(winner);
        (, amountOut,) = router.swap(order, SWAP_AMOUNT, _takerData(winner));
    }

    // --- the room itself ------------------------------------------------------------

    function test_ForkV2_FactoryCreatesThePublicRoomOnRealAqua() public onlyForked {
        assertEq(factory.aqua(), AQUA, "factory carries the official Aqua");
        assertEq(factory.count(), 1, "one room");
        assertEq(factory.roomAt(0), address(book), "room 0 is the public room");
        assertEq(book.aqua(), AQUA, "the room reads the official Aqua");
        assertEq(book.inviteRoot(), bytes32(0), "public");
        assertGt(address(book).code.length, 0);
    }

    // --- §3.9 fork list ---------------------------------------------------------------

    /// @dev The v1 headline on v2: shipped through the real Aqua, opened with a maker bond,
    ///      two sealed bids carrying ciphertexts, revealed by a third party, filled by the
    ///      winner inside the window, fill recorded, everyone paid back.
    function test_ForkV2_BondedHeadlineFill() public onlyForked {
        ISwapVM.Order memory order = _order(0);
        bytes32 orderHash = _ship(order);

        uint256 makerWethBefore = IERC20(WETH).balanceOf(maker);
        _openBonded(orderHash);
        assertEq(makerWethBefore - IERC20(WETH).balanceOf(maker), MAKER_BOND, "maker bond pulled at open");

        uint40 revealEnd = _bidAndReveal(orderHash);
        assertEq(book.outcome(maker, orderHash).winner, winner, "highest bid wins");
        assertEq(book.outcome(maker, orderHash).clearingBps, RIVAL_BID, "pays the second bid");

        // A passing offer check in the window is a no-op.
        vm.recordLogs();
        book.checkOffer(maker, orderHash);
        assertEq(vm.getRecordedLogs().length, 0, "a passing check emits nothing");

        uint256 winnerUsdcBefore = IERC20(USDC).balanceOf(winner);
        uint256 amountOut = _fill(order);
        assertGt(amountOut, 0, "winner received USDC");
        assertEq(IERC20(USDC).balanceOf(winner) - winnerUsdcBefore, amountOut, "tokens moved");
        assertEq(book.auctions(maker, orderHash).filledBy, winner, "fill recorded by the hook");

        vm.roll(revealEnd + EXCLUSIVE_BLOCKS + 1);
        book.settle(maker, orderHash);
        assertFalse(book.auctions(maker, orderHash).makerDefaulted);
        assertFalse(book.auctions(maker, orderHash).winnerForfeited);

        vm.prank(winner);
        book.claimBond(maker, orderHash);
        vm.prank(rival);
        book.claimBond(maker, orderHash);
        vm.prank(maker);
        book.claimMakerBond(maker, orderHash);
        assertEq(IERC20(WETH).balanceOf(address(book)), 0, "escrow empty: every bond went home");

        console.log("   v2 bonded fill: USDC out", amountOut);
    }

    /// @dev F-v2-1 pinned against the real Aqua: an order carrying the fill hook at the Book
    ///      is not fillable before its auction opens, because the hook reverts `NotRouter`
    ///      and SwapVM does not catch it. The gate itself lets the order through (a quote
    ///      succeeds), so what stops the fill is the hook. Then open, run, fill.
    function test_ForkV2_F_v2_1_HookOrderUnfillableUntilOpened() public onlyForked {
        ISwapVM.Order memory order = _order(1);
        bytes32 orderHash = _ship(order);
        assertEq(uint8(book.outcome(maker, orderHash).status), uint8(AuctionStatus.None), "never opened");

        // quote() runs the program but not the hooks: the gate is not what blocks.
        vm.prank(winner);
        (, uint256 quoted,) = router.quote(order, SWAP_AMOUNT, _takerData(winner));
        assertGt(quoted, 0, "the gate lets an unopened order through");

        vm.prank(winner);
        vm.expectRevert(IGlasshouseBookV2.NotRouter.selector);
        router.swap(order, SWAP_AMOUNT, _takerData(winner));

        _openBonded(orderHash);
        _bidAndReveal(orderHash);
        uint256 amountOut = _fill(order);
        assertGt(amountOut, 0, "fills once its auction has run");
        assertEq(book.auctions(maker, orderHash).filledBy, winner);
    }

    /// @dev Default by docking: the maker docks inside the winner's window, the offer check
    ///      reads `tokensCount == 0xff` on the real Aqua and flags reason 1, and after
    ///      settle the winner, not the maker, collects the maker bond.
    function test_ForkV2_DefaultByDocking() public onlyForked {
        ISwapVM.Order memory order = _order(2);
        bytes32 orderHash = _ship(order);
        _openBonded(orderHash);
        uint40 revealEnd = _bidAndReveal(orderHash);

        vm.prank(maker);
        IAqua(AQUA).dock(address(router), orderHash, _tokens());
        (, uint8 tokensCount) = IAqua(AQUA).rawBalances(maker, address(router), orderHash, USDC);
        assertEq(tokensCount, 0xff, "docked on the real Aqua");

        vm.expectEmit(address(book));
        emit IGlasshouseBookV2.MakerDefaulted(maker, orderHash, 1, 0, MIN_OFFER);
        vm.prank(stranger);
        book.checkOffer(maker, orderHash);
        assertTrue(book.auctions(maker, orderHash).makerDefaulted);

        vm.roll(revealEnd + EXCLUSIVE_BLOCKS + 1);
        book.settle(maker, orderHash);

        vm.prank(maker);
        vm.expectRevert(IGlasshouseBookV2.NothingToClaim.selector);
        book.claimMakerBond(maker, orderHash);

        uint256 before = IERC20(WETH).balanceOf(winner);
        vm.prank(winner);
        book.claimMakerBond(maker, orderHash);
        vm.prank(winner);
        book.claimBond(maker, orderHash);
        assertEq(IERC20(WETH).balanceOf(winner) - before, uint256(MAKER_BOND) + BOND, "winner: maker bond plus own bond");
    }

    /// @dev Default by an unfunded wallet: the strategy is shipped with its declared depth,
    ///      but the maker moves its USDC away inside the window. The check reads the real
    ///      USDC balance and flags reason 3; refunding afterwards does not clear it.
    function test_ForkV2_DefaultByUnfundedWallet() public onlyForked {
        ISwapVM.Order memory order = _order(3);
        bytes32 orderHash = _ship(order);
        _openBonded(orderHash);
        _bidAndReveal(orderHash);

        uint256 held = IERC20(USDC).balanceOf(maker);
        vm.prank(maker);
        IERC20(USDC).transfer(stranger, held);

        vm.expectEmit(address(book));
        emit IGlasshouseBookV2.MakerDefaulted(maker, orderHash, 3, 0, MIN_OFFER);
        book.checkOffer(maker, orderHash);

        vm.prank(stranger);
        IERC20(USDC).transfer(maker, held);

        vm.recordLogs();
        book.checkOffer(maker, orderHash);
        assertEq(vm.getRecordedLogs().length, 0, "sticky: a second check is a silent no-op");
        assertTrue(book.auctions(maker, orderHash).makerDefaulted, "the flag stays after a refund");
    }

    /// @dev Self-opening rounds on real state: the maker ships an order early and enqueues
    ///      its round; nobody can take it before it opens (F-v2-1), a stranger opens it at
    ///      `notBefore` for the tip, and the winner really fills it.
    function test_ForkV2_OpenNextOnPreShippedOrderFills() public onlyForked {
        ISwapVM.Order memory order = _order(4);
        bytes32 orderHash = _ship(order);

        QueuedRound[] memory rounds = new QueuedRound[](1);
        rounds[0] = QueuedRound({
            orderHash: orderHash, notBefore: uint40(block.number + 10), tip: TIP, params: _params(MAKER_BOND)
        });
        vm.prank(maker);
        book.enqueue(rounds, new bytes32[](0));

        vm.prank(winner);
        vm.expectRevert(IGlasshouseBookV2.NotRouter.selector);
        router.swap(order, SWAP_AMOUNT, _takerData(winner));

        vm.prank(stranger);
        vm.expectRevert(abi.encodeWithSelector(IGlasshouseBookV2.NotBefore.selector, uint40(block.number + 10)));
        book.openNext(maker);

        vm.roll(block.number + 10);
        uint256 before = IERC20(WETH).balanceOf(stranger);
        vm.expectEmit(address(book));
        emit IGlasshouseBookV2.QueuedRoundOpened(maker, orderHash, stranger, TIP);
        vm.prank(stranger);
        book.openNext(maker);
        assertEq(IERC20(WETH).balanceOf(stranger) - before, TIP, "the opener collects the tip");
        assertEq(book.auctions(maker, orderHash).queueIndex, 1, "opened from the queue");

        uint40 revealEnd = _bidAndReveal(orderHash);
        assertGt(_fill(order), 0, "the queued round really fills");
        assertEq(book.auctions(maker, orderHash).filledBy, winner);

        vm.roll(revealEnd + EXCLUSIVE_BLOCKS + 1);
        book.settle(maker, orderHash);
        vm.prank(maker);
        book.claimMakerBond(maker, orderHash);
    }
}

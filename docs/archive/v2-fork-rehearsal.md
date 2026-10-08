# v2 fork rehearsal: 2026-09-27

`docs/design/v2.md` §9 step 3, run for Phase 2 of the v2 build. **Local anvil fork of Base
only. Nothing here was sent to a live network** (DECISIONS.md D-v2-11). The addresses below
exist only on that fork and are throwaway.

Linked from [`DEPLOY.md` v2.3](../../DEPLOY.md#v23-fork-rehearsal). Tooling:
`ignition/modules/GlasshouseV2.ts`, `scripts/preflight.mjs`, `test/fork/GenerateRounds.t.sol`,
`scripts/rehearse-v2.ts`.

## What this covers, and what it does not yet

| §9 step 3 asks for | Here |
|---|---|
| anvil fork of Base, chain id 8453 | yes, forked at block 51,865,661 from the public endpoint (no `BASE_RPC_URL` was set) |
| factory and public room deployed with Ignition against `baseFork` | yes, `--deployment-id rehearsal-v2-fork` |
| at least three queued rounds, maker bond > 0, timelock | yes: three rounds in one `enqueue`, 0.000005 WETH maker bond each (`config/auction.json` `publicRoom`), real drand quicknet ciphertexts opened with `revealFor` |
| a deliberate dock mid-window, `MakerDefaulted`, the winner's claim | yes, round 2 |
| `DRY_RUN=1` keeper | **not yet**: the keeper is v1 until Phase 5. `scripts/rehearse-v2.ts` does the keeper's v2 job (openNext, decrypt, revealFor, checkOffer, settleAndOpenNext) |
| `verify-run.mjs --factory` | yes, on a second rehearsal for Phase 7 (below): 12 of 12 |
| subgraph handlers under matchstick | **not here**: Phase 4, a separate workstream |

Re-run this step with the real v2 keeper and verifier before asking for approval.

## Results

- The factory (14,645 B) and the public room (13,705 B) deployed. `factory.aqua()` and
  `room.aqua()` are the official Aqua, room 0 is the public room, and its invite root is zero.
  Preflight passed before and after the deploy, and after it read the deployed factory's
  `aqua()` back from the chain.
- Rounds 1 and 3: bids sealed to drand, opened by the keeper, filled by the winner inside
  the window through the live router and the real Aqua, and the maker bond went back.
- Round 2: the maker docked inside the window. `checkOffer` emitted `MakerDefaulted`
  reason 1, the maker's own `claimMakerBond` was refused, and the winner collected it
  (`slashed = true`).
- Every bond was claimed and the room's WETH escrow ended at 0. 48 transactions in all,
  9,934,647 gas.

Gas per call, from receipts: `commit` with a 160-byte ciphertext 109,489 · `revealFor`
78,509 first / 43,736 second · `claimBond` 51,971 · `openNext` 198,360 ·
`settleAndOpenNext` ~180,279 · `enqueue` of 3 rounds 586,031 · `checkOffer` 60,937 pass /
49,770 default · fill 156,236 (mean) · `settle` 37,367 · `claimMakerBond` ~49,227 ·
factory deploy 3,216,009 · `create` (the room) 2,849,626.

## A finding: a queued round's timelock round goes stale if it opens late

`tlockRound` is part of `OpenParams`, so a queued round fixes it at `enqueue`, and the round
has to be predicted from when the maker expects `openNext`. If the round opens later than
that, the drand round can already be public during the commit phase, and every ciphertext
committed to it can be read by anyone as soon as it lands.

The first rehearsal run showed this by accident. Anvil's clock let wall-clock waits leak
into block timestamps, so rounds 2 and 3 opened "late" in timestamp terms. The drand round
each had been enqueued with was published before its commit phase ended:

```
    T = timestamp(commitEnd + 1) = 1790519949; roundAt(T + M) = 32572199; round in the auction 32572200
    drand round 32572200 fetched and verified after 70 s of wall clock
== round 2 of 3  (the maker docks mid-window) ==================================
  keeper: settleAndOpenNext (1 -> 2)           gas    180449   L1 fee 0.000000003809569443 ETH   block 51865208
    T = timestamp(commitEnd + 1) = 1790520187; roundAt(T + M) = 32572278; round in the auction 32572251
    drand round 32572251 fetched and verified after 148 s of wall clock
== round 3 of 3 ================================================================
  keeper: settleAndOpenNext (2 -> 3)           gas    180109   L1 fee 0.000000003809569443 ETH   block 51865285
    T = timestamp(commitEnd + 1) = 1790520478; roundAt(T + M) = 32572375; round in the auction 32572301
    drand round 32572301 fetched and verified after 146 s of wall clock
```

(Round 2's `tlockRound` 32,572,251 was published at 1,790,520,117, which is 70 s before
`timestamp(commitEnd + 1)`.) The script now pins anvil to Base's 2 s per block, and prints a
`sealed?` line for each round. In the run below, rounds 2 and 3 opened one block after
`notBefore`, and each lost one drand round (3 s) of the 12 s margin. On mainnet every block
of lateness costs 2 s, so a queued round opened more than about M / 2 = 6 blocks late is
readable at commit. Proposed fixes are in the Phase 2 report, not in `v2.md`: the client
should refuse to seal to a round whose publication time is not after `commitEnd`, and should
instead send random bytes and self-reveal. A later Book could take a round offset at enqueue
rather than an absolute round.

## Phase 7: the verifier against a second rehearsal (2026-10-08)

The same steps, re-run for Phase 7 on a fresh fork: anvil forked from the public endpoint at
block 52,334,954 (port 8547), `--deployment-id rehearsal-phase7-fork`, factory
`0xA3Cf80b09ff9071e74a11125BD532962D5597C42`, public room
`0x6A700aC423c33583CbD417fa7C308f57C26Cbff5` (throwaway fork addresses). `rehearse-v2.ts`
ran the same three rounds, now with the 0.000006 WETH maker bond (`config/auction.json`),
48 transactions, room escrow 0 at the end. Then the verifier,
which discovered the room from `RoomCreated` and was given nothing else:

```
$ node scripts/verify-run.mjs --rpc http://127.0.0.1:8547 --factory 0xA3Cf80b09ff9071e74a11125BD532962D5597C42 --from 52334950
  factory 0xA3Cf80b09ff9071e74a11125BD532962D5597C42
  room   0x6a700ac423c33583cbd417fa7c308f57c26cbff5  "Glasshouse" (RoomCreated at 52334956)
  range  52334950 .. 52335212
  found  34 log(s), 3 auction(s)
  pass  LIFECYCLE       3 of 3 ran open -> commit -> reveal -> settle; 6 commits, 6 reveals, 2 fills
  pass  REPLAY          3 settlements re-derived from the raw reveals match settle()
  pass  PRICE_SET_BY    3 of 3 cleared at the runner-up's bid (250 bps)
  pass  SITE_DERIVATION
  pass  TRANSLITERATION
  pass  PHASE
  pass  RESERVE_RULE
  pass  BONDS           every bidder bond returned
  pass  ROOMS           1 room, with code, inviteRoot() equal to the event's (0, public)
  pass  REVEALED_BY     6 reveals sent by the keeper, each on a timelocked round with a ciphertext
  pass  MAKER_BOND      1 default, slashed to the winner; 2 returned to the maker
  pass  QUEUE           3 openings at or after notBefore, in queue order, after the previous settle
  12 passed, 0 failed, 0 not applicable, of 12 checks at block 52335212
```

(Detail lines shortened here.) What this run does not exercise: an unrevealed bond, so the
D-v2-3 recipient rule inside MAKER_BOND ran over no forfeit here; it is covered by
`test/js/verify-run-v2.test.js`. The run's decoded logs are recorded in
`test/js/vectors/v2-fork-rehearsal.json` and re-checked by that test.

The drand margin again: rounds 2 and 3 opened 1 and 2 blocks after `notBefore`, and round 3's
sealed round was 2 drand rounds earlier than `roundAt(T + M)` (32,885,490 against
32,885,492): it published 68 s after the opening block, 6 s after commits closed instead of
the intended 12. Still sealed, but this is D-v2-13's exposure, seen a second time.

## Log

### anvil

```
$ anvil --fork-url https://mainnet.base.org --chain-id 8453
anvil up: "anvil/v1.8.1", chain 8453, head 51865661
```

### preflight, before the deploy

```
$ BASE_RPC_URL=http://127.0.0.1:8545 node scripts/preflight.mjs 8453
preflight: Base mainnet (chain 8453)
  ok    RPC reports chain 8453
  ok    owner 0xeEbf737F92C8F0d9070f35a7D9BAf416923bEcDf holds 0.000491 ETH
  ok    WETH 0x4200000000000000000000000000000000000006 has code
  ok    Aqua 0x1111113ccf1426a8e30e2bff5e005d929bf6a90a has code
  ok    v2: the factory's aqua argument 0x1111113ccf1426a8e30e2bff5e005d929bf6a90a has code
  ok    v2: aqua argument matches config/deployments.json
  ok    GlasshouseRouter is 21108 B, 3468 under the limit
  ok    GlasshouseBookFactory is 14645 B, 9931 under the limit
  ok    GlasshouseBookV2 is 13705 B, 10871 under the limit
All checks passed. Safe to deploy.
```

### Ignition

```
$ npx hardhat ignition deploy ignition/modules/GlasshouseV2.ts --network baseFork \
    --parameters ignition/parameters/chain-8453.json --deployment-id rehearsal-v2-fork
Hardhat Ignition starting for [ GlasshouseV2 ]...Hardhat Ignition
Deploying [ GlasshouseV2 ]
  Executed GlasshouseV2#GlasshouseBookFactory
  Executed GlasshouseV2#CreatePublicRoom
  Executed GlasshouseV2#PublicRoomAddress
  Executed GlasshouseV2#PublicRoom
[ GlasshouseV2 ] successfully deployed
Deployed Addresses
GlasshouseV2#GlasshouseBookFactory - 0xe4eE316712F2c3491f4f1cdF8312C46b48888694
GlasshouseV2#PublicRoom - 0x0de6361163bb6318Af6330d2FeC16F9F068C718C
```

### preflight, after the deploy

```
$ BASE_RPC_URL=http://127.0.0.1:8545 V2_FACTORY=0xe4eE316712F2c3491f4f1cdF8312C46b48888694 node scripts/preflight.mjs 8453
preflight: Base mainnet (chain 8453)
  ok    RPC reports chain 8453
  ok    owner 0xeEbf737F92C8F0d9070f35a7D9BAf416923bEcDf holds 0.000491 ETH
  ok    WETH 0x4200000000000000000000000000000000000006 has code
  ok    Aqua 0x1111113ccf1426a8e30e2bff5e005d929bf6a90a has code
  ok    v2: the factory's aqua argument 0x1111113ccf1426a8e30e2bff5e005d929bf6a90a has code
  ok    v2: aqua argument matches config/deployments.json
  ok    v2: deployed factory 0xe4eE316712F2c3491f4f1cdF8312C46b48888694 reads aqua() 0x1111113ccf1426a8e30e2bff5e005d929bf6a90a, which has code
  ok    GlasshouseRouter is 21108 B, 3468 under the limit
  ok    GlasshouseBookFactory is 14645 B, 9931 under the limit
  ok    GlasshouseBookV2 is 13705 B, 10871 under the limit
All checks passed. Safe to deploy.
```

### the round table for the fork's room

```
$ ROUNDS_V2_BOOK=0x0de6361163bb6318Af6330d2FeC16F9F068C718C forge test --match-test test_GenerateRoundsV2Table -vv
[PASS] test_GenerateRoundsV2Table() (gas: 700209453)
     wrote config/rounds-v2.fork.json with 300 rounds for Book 0x0de6361163bb6318Af6330d2FeC16F9F068C718C
     round 0 hash  0x7a9f238bed078787188ca98161290f4fa4e548edc24177f2271c7b3ef43c76a4
     round 1 hash  0x799097385ce0640d0342d96d3d63bc29850fdf457c0cbb89ad7eae4a7025fd23
```

### the rehearsal

```
$ npx hardhat run scripts/rehearse-v2.ts --network baseFork
== 0. the fork =================================================================
  node               anvil/v1.8.1
  chain id           8453
  fork block         51865661 (timestamp 1790520669)
  head at start      51865663
  *** LOCAL FORK. Nothing here is a live-network transaction. ***

== 1. what Ignition deployed (GlasshouseV2 module, --deployment-id rehearsal-v2-fork) 
  GlasshouseV2#GlasshouseBookFactory           gas   3216009   L1 fee 0.000002649838076325 ETH   block 51865662
  GlasshouseV2#CreatePublicRoom                gas   2849626   L1 fee 0.000000046611875125 ETH   block 51865663
  factory            0xe4eE316712F2c3491f4f1cdF8312C46b48888694  (14645 B runtime)
  public room        0x0de6361163bb6318Af6330d2FeC16F9F068C718C  (13705 B runtime)
  factory.aqua()     0x1111113CCf1426A8E30e2bfF5E005d929bF6a90a
  factory.roomAt(0)  0x0de6361163bb6318Af6330d2FeC16F9F068C718C
  room.aqua()        0x1111113CCf1426A8E30e2bfF5E005d929bF6a90a
  room.inviteRoot()  0x0000000000000000000000000000000000000000000000000000000000000000
  router (live, untouched) 0x5c3baE054e8b4915a13726B397b1AeA864247DBf

== 2. parties ==================================================================
  maker (impersonated house maker) 0xeEbf737F92C8F0d9070f35a7D9BAf416923bEcDf
  bidder A (wins)                  0x70997970c51812dc3a010c7d01b50e0d17dc79c8
  bidder B                         0x3c44cdddb6a900fa2b585dd299e03d12fa4293bc
  keeper (opens, reveals, checks)  0x90f79bf6eb2c4f870365e785982e1f101e93b906
  maker bond 0.000005 WETH (config/auction.json publicRoom), tip 0 WETH
  bidder bond 0.00002 WETH (maxBps x declared WETH depth), windows 30/30/15, tlock margin M = 12 s

  maker: wrap WETH                             gas     27766   L1 fee 0.000000036508798018 ETH   block 51865664
  maker: approve WETH to Aqua                  gas     28859   L1 fee 0.000000043524823787 ETH   block 51865665
  maker: approve USDC to Aqua                  gas     38301   L1 fee 0.000000047734439248 ETH   block 51865666
  maker: approve WETH to room (F-v2-5)         gas     45971   L1 fee 0.000000043524823787 ETH   block 51865667
  bidder A: wrap WETH                          gas     44866   L1 fee 0.000000036789439049 ETH   block 51865668
  bidder A: approve WETH to room               gas     45971   L1 fee 0.000000044086105848 ETH   block 51865669
  bidder B: wrap WETH                          gas     44866   L1 fee 0.000000036789439049 ETH   block 51865670
  bidder B: approve WETH to room               gas     45971   L1 fee 0.000000044086105848 ETH   block 51865671
  bidder A: approve WETH to router             gas     45971   L1 fee 0.000000044086105848 ETH   block 51865672

== 3. ship 3 orders to the real Aqua, then one enqueue =========================
  maker: ship round 1                          gas     81302   L1 fee 0.000000100494953028 ETH   block 51865673
  maker: ship round 2                          gas     81314   L1 fee 0.000000100775594059 ETH   block 51865674
  maker: ship round 3                          gas     81314   L1 fee 0.000000100775594059 ETH   block 51865675
  maker: enqueue 3 rounds                      gas    586031   L1 fee 0.000000131646107441 ETH   block 51865676
    round 1: notBefore 51865677, tlockRound 32572490 (published 1790520834, T+M est. 1790520836)
    round 2: notBefore 51865753, tlockRound 32572541 (published 1790520987, T+M est. 1790520988)
    round 3: notBefore 51865829, tlockRound 32572592 (published 1790521140, T+M est. 1790521140)

== round 1 of 3 ================================================================
  keeper: openNext (round 1)                   gas    198360   L1 fee 0.000000046050593064 ETH   block 51865677
    opened: commitEnd 51865707, revealEnd 51865737, queueIndex 1, makerBond 0.000005, tlockRound 32572490
    sealed? drand round 32572490 publishes 72 s after the opening block
  bidder A: commit + 160 B ciphertext          gas    108085   L1 fee 0.000000120701107242 ETH   block 51865678
  bidder B: commit + 160 B ciphertext          gas    110897   L1 fee 0.000000120701107242 ETH   block 51865679
    T = timestamp(commitEnd + 1) = 1790520824; roundAt(T + M) = 32572490; round in the auction 32572490
    drand round 32572490 fetched and verified after 72 s of wall clock
  keeper: revealFor A (decrypted 400 bps)      gas     78509   L1 fee 0.000000074395337169 ETH   block 51865709
  keeper: revealFor B (decrypted 250 bps)      gas     43736   L1 fee 0.000000073834055108 ETH   block 51865710
    outcome: winner 0x70997970C51812dc3A010C7d01b50e0d17dc79C8, clearing 250 bps, exclusive until 51865752
  keeper: checkOffer (self-check)              gas     60937   L1 fee 0.000000055311747078 ETH   block 51865739
    checkOffer passed: 0 events emitted
  bidder A: fill through router + Aqua         gas    163501   L1 fee 0.000000088427388706 ETH   block 51865740
    AuctionFilled: taker 0x70997970C51812dc3A010C7d01b50e0d17dc79C8, WETH in 10000000000000, USDC out 23809

== round 2 of 3  (the maker docks mid-window) ==================================
  keeper: settleAndOpenNext (1 -> 2)           gas    180449   L1 fee 0.000000055592388109 ETH   block 51865754
    opened: commitEnd 51865784, revealEnd 51865814, queueIndex 2, makerBond 0.000005, tlockRound 32572541
    sealed? drand round 32572541 publishes 71 s after the opening block
  bidder A: commit + 160 B ciphertext          gas    108097   L1 fee 0.000000120701107242 ETH   block 51865755
  bidder B: commit + 160 B ciphertext          gas    110873   L1 fee 0.000000120701107242 ETH   block 51865756
    T = timestamp(commitEnd + 1) = 1790520978; roundAt(T + M) = 32572542; round in the auction 32572541
    drand round 32572541 fetched and verified after 146 s of wall clock
  keeper: revealFor A (decrypted 400 bps)      gas     78509   L1 fee 0.000000074395337169 ETH   block 51865786
  keeper: revealFor B (decrypted 250 bps)      gas     43736   L1 fee 0.000000073834055108 ETH   block 51865787
    outcome: winner 0x70997970C51812dc3A010C7d01b50e0d17dc79C8, clearing 250 bps, exclusive until 51865829
  maker: dock INSIDE the window                gas     35644   L1 fee 0.000000069905080677 ETH   block 51865816
  keeper: checkOffer                           gas     49770   L1 fee 0.000000055311747078 ETH   block 51865817
    MakerDefaulted: reason 1 (1 = not shipped or docked), observed 0, required 1000000

== round 3 of 3 ================================================================
  keeper: settleAndOpenNext (2 -> 3)           gas    180109   L1 fee 0.000000055592388109 ETH   block 51865831
    opened: commitEnd 51865861, revealEnd 51865891, queueIndex 3, makerBond 0.000005, tlockRound 32572592
    sealed? drand round 32572592 publishes 70 s after the opening block
  bidder A: commit + 160 B ciphertext          gas    108097   L1 fee 0.000000120701107242 ETH   block 51865832
  bidder B: commit + 160 B ciphertext          gas    110885   L1 fee 0.000000120701107242 ETH   block 51865833
    T = timestamp(commitEnd + 1) = 1790521132; roundAt(T + M) = 32572593; round in the auction 32572592
    drand round 32572592 fetched and verified after 141 s of wall clock
  keeper: revealFor A (decrypted 400 bps)      gas     78509   L1 fee 0.000000074395337169 ETH   block 51865863
  keeper: revealFor B (decrypted 250 bps)      gas     43736   L1 fee 0.000000073834055108 ETH   block 51865864
    outcome: winner 0x70997970C51812dc3A010C7d01b50e0d17dc79C8, clearing 250 bps, exclusive until 51865906
  keeper: checkOffer (self-check)              gas     60937   L1 fee 0.000000055311747078 ETH   block 51865893
    checkOffer passed: 0 events emitted
  bidder A: fill through router + Aqua         gas    148971   L1 fee 0.000000088708029737 ETH   block 51865894
    AuctionFilled: taker 0x70997970C51812dc3A010C7d01b50e0d17dc79C8, WETH in 10000000000000, USDC out 23809

== settle the last round, claim everything, dock ===============================
  keeper: settle (round 3)                     gas     37367   L1 fee 0.000000055311747078 ETH   block 51865908
  round 1: settled true, filledBy 0x70997970C51812dc3A010C7d01b50e0d17dc79C8, makerDefaulted false, winnerForfeited false
  bidder A: claimBond (round 1)                gas     51971   L1 fee 0.000000055311747078 ETH   block 51865909
  bidder B: claimBond (round 1)                gas     51971   L1 fee 0.000000055311747078 ETH   block 51865910
  maker: claimMakerBond (round 1)              gas     50123   L1 fee 0.000000054750465017 ETH   block 51865911
  maker: dock after settle (round 1)           gas     35644   L1 fee 0.000000069905080677 ETH   block 51865912
  round 2: settled true, filledBy 0x0000000000000000000000000000000000000000, makerDefaulted true, winnerForfeited false
  bidder A: claimBond (round 2)                gas     51971   L1 fee 0.000000055311747078 ETH   block 51865913
  bidder B: claimBond (round 2)                gas     51971   L1 fee 0.000000055311747078 ETH   block 51865914
    maker's own claimMakerBond refused: true
  bidder A: claimMakerBond, slashed (round 2)  gas     52235   L1 fee 0.000000055311747078 ETH   block 51865915
    MakerBondClaimed: to 0x70997970C51812dc3A010C7d01b50e0d17dc79C8, amount 0.000005 WETH, slashed true
  round 3: settled true, filledBy 0x70997970C51812dc3A010C7d01b50e0d17dc79C8, makerDefaulted false, winnerForfeited false
  bidder A: claimBond (round 3)                gas     51971   L1 fee 0.000000055311747078 ETH   block 51865916
  bidder B: claimBond (round 3)                gas     51971   L1 fee 0.000000055311747078 ETH   block 51865917
  maker: claimMakerBond (round 3)              gas     45323   L1 fee 0.000000054750465017 ETH   block 51865918
  maker: dock after settle (round 3)           gas     35644   L1 fee 0.000000069343798616 ETH   block 51865919
  room WETH escrow after every claim: 0

== gas per call (receipts above, averaged) =====================================
  enqueue (3 rounds)       n=1  gas   586031  L1 fee 0.000000131646107441 ETH
  openNext                 n=1  gas   198360  L1 fee 0.000000046050593064 ETH
  settleAndOpenNext        n=2  gas   180279  L1 fee 0.000000055592388109 ETH
  commit + ciphertext      n=6  gas   109489  L1 fee 0.000000120701107242 ETH
  revealFor                n=6  gas    61122  L1 fee 0.000000074114696138 ETH
  checkOffer (pass)        n=2  gas    60937  L1 fee 0.000000055311747078 ETH
  checkOffer (default)     n=1  gas    49770  L1 fee 0.000000055311747078 ETH
  fill (swap)              n=2  gas   156236  L1 fee 0.000000088567709221 ETH
  settle                   n=1  gas    37367  L1 fee 0.000000055311747078 ETH
  claimBond                n=6  gas    51971  L1 fee 0.000000055311747078 ETH
  claimMakerBond           n=3  gas    49227  L1 fee 0.000000054937559037 ETH
  ship                     n=3  gas    81310  L1 fee 0.000000100682047048 ETH
  dock                     n=3  gas    35644  L1 fee 0.000000069717986656 ETH

== D-v2-12: the public room's maker bond, from these receipts ==================
  fork block 51865661: baseFeePerGas 5000000 wei (0.005 gwei)
  median priority fee of its 196 EIP-1559 txs: 1000000 wei; L2 gas price = 6000000 wei
  bidder gas per round = commit 109489 + reveal 61122 + claimBond 51971 = 222582
  L2 cost per round = 222582 x 6000000 = 1335492000000 wei
  L1 data fee per round = 120701107242 + 74114696138 + 55311747078 = 250127550458 wei
  per round = 1585619550458 wei; three rounds = 4756858651374 wei = 0.000004756858651374 ETH

== summary =====================================================================
  round 1: filled by the winner inside the window, maker bond returned
  round 2: maker docked mid-window, MakerDefaulted reason 1, winner took the maker bond
  round 3: filled by the winner inside the window, maker bond returned
  transactions: 48, total gas 9934647
  every step on a LOCAL anvil fork; no live-network transaction was sent.
```

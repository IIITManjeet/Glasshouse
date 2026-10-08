# v2 keeper fork session: 2026-10-08

`docs/design/v2.md` §9 step 3 and the Phase 5 exit (§11): a `DRY_RUN=1` session of the real
v2 keeper (`scripts/keeper.ts`, `KEEPER_BOOK=v2`) on a local anvil fork of Base, against a
room deployed by the Ignition module. **Local anvil fork only. Nothing here was sent to a live
network** (DECISIONS.md D-v2-11). The addresses exist only on that fork and are throwaway.

Linked from [`DEPLOY.md` v2.3](../../DEPLOY.md#v23-fork-rehearsal). It supersedes the keeper
half of [`v2-fork-rehearsal.md`](./v2-fork-rehearsal.md), where `scripts/rehearse-v2.ts`
stood in for the keeper.

## What it shows

| Phase 5 exit asks for | Here |
|---|---|
| `DRY_RUN=1` keeper on an anvil fork of Base | yes: anvil 1.8.1, `--chain-id 8453 --block-time 2`, forked from the public `https://mainnet.base.org` at block 52,335,181 (no `BASE_RPC_URL` or `FORK_RPC_URL` was set) |
| deployed through the Ignition module with `--deployment-id rehearsal-…` | yes: `rehearsal-v2-keeper` |
| `MakerDefaulted` on a deliberately docked round | yes: round 7 (session round 2). The maker docked in the winner's window, `checkOffer` flagged reason 1, settle reported `makerDefaulted true`, and the winner (visitor A) claimed the maker bond (`slashed true`) |
| clean claims on the others | yes: rounds 6, 8 and 9. House and visitor bonds came back through `claimBond`, the maker bond went back to the maker (`slashed false`). Round 7's bonds came back too |
| at least one round opened late, D-v2-13 firing | yes: round 9, opened 10 blocks after `notBefore`. Its drand round was public 9 s before `commitEnd`, so the house and both visitors committed 160 random bytes and revealed themselves |

The batch was 4 rounds (`KEEPER_K=4`), shipped to the real Aqua and enqueued in one
transaction, each with the house maker bond (6e12 wei, `config/auction.json` `publicRoom`)
and a drand quicknet `tlockRound` from §4.3 (M = 12 s, the advocated windows 30/30/15). With
`KEEPER_PAUSE_BLOCKS=0`, rounds 7 to 9 were opened by `settleAndOpenNext` in the block the
previous round settled. Rounds 6 to 8 opened on time, in the `notBefore` block, and their bids
stayed sealed 11 to 13 s past `commitEnd`. The keeper fetched each beacon from the mirrors,
checked it against the pinned key, decrypted all three bids and opened them with `revealFor`.

Two anvil dev accounts bid as visitors (`KEEPER_DRY_RUN_VISITORS=2`, 400 and 250 bps), so the
keeper's `revealFor` loop had other people's bids to open, and so the default round had a
winner other than the house. Bidder bond 0.00002 WETH (`KEEPER_BOND_WEI`), so the claims move
real tokens on the fork.

After the session and the v2 live fill below, the room's WETH balance on the fork is
**0**: every bond and maker bond across 11 rounds (two trial rounds, an earlier session
discarded below, this session, and the live fill) was claimed.

## Key lines

```
    openNext -> opened in block 52335940 (notBefore 52335940, on time)
    house: sealed to drand round 32886556, published 13 s after commitEnd (timestamp 1791463019)
    drand round 32886556 fetched and verified against the pinned key after 11 s
    revealFor 0x70997970C51812dc3A010C7d01b50e0d17dc79C8: decrypted 400 bps (block 52335979)

  ROUND 7  0x177ab606…  (session round 2, queue index 7)  [rehearsal: dock in window]
    REHEARSAL: the maker docks INSIDE the winner's window (block 52336078)
    MakerDefaulted: reason 1 (not shipped or docked), observed 0, required 1000000
    round 7 settled: winner 0x70997970C51812dc3A010C7d01b50e0d17dc79C8 at 250 bps, winnerForfeited false, makerDefaulted true
      claimMakerBond by the winner, visitor A: 0.000006 WETH, slashed true

  ROUND 9  0xedd726ef…  (session round 4, queue index 9)  [rehearsal: opened late]
    settleAndOpenNext -> opened in block 52336178 (notBefore 52336168, 10 late)
    D-v2-13 FALLBACK (house): drand round 32886708 is published at 1791463488, 9 s before commitEnd (1791463497).
      NOT sealing: anyone could read it while commits are open. Committing 160 random bytes instead; house reveals its own bid.
    could not open 0xeEbf737F92C8F0d9070f35a7D9BAf416923bEcDf: does not decrypt (...). That bidder must self-reveal, or forfeits.
    house self-revealed 120 bps (D-v2-13 fallback, nothing to decrypt) in block 52336210
```

The "could not open" lines are the keeper's decrypt loop meeting the fallback's random bytes.
It skips them with a reason and carries on (`openSealedBids` in `scripts/lib/keeper-v2.ts`,
pinned by `test/js/keeper-v2.test.js`).

Ten blocks late cost 20 s of a 13 s margin, so the margin came out at about −7 s. The log shows
−9 s because anvil's interval mining stamps blocks with wall time, which drifts a second or two
from Base's exact 2 s per block. That is why the keeper measures from the opening block
rather than from its own clock.

## A session that was discarded, and why

The first full session (rounds 2 to 5 of the table) ran the same commands and got the same
results through round 4. Then the fork made no block for about 29 minutes of wall time,
between blocks 52,335,805 (timestamp 1,791,460,963) and 52,335,806 (1,791,462,690), most
likely because the host paused. Anvil then stamped the next block with the wall clock. Round 5,
the late one, therefore had its `commitEnd` 1,735 s past its drand round instead of about 7 s.
The fallback fired correctly, but that is not what a late `openNext` looks like on Base: after
a sequencer halt, Base's backlog slots keep their 2 s timestamps (§4.3). The session was run
again, below, so the late round is a pure 10-block delay. In the discarded session the default
round (3) and the claims behaved exactly as they do here.

Before that, two trial rounds (table rounds 0 and 1) found one bug, fixed before either
session: when a late round settles after the next round's `notBefore`, the keeper sent
`settleAndOpenNext` before the window allowed it, and it reverted `WindowNotElapsed`. The keeper
now waits for the later of `notBefore` and the previous round's settle block. The re-run of
that trial also exercised **resume**: the keeper picked up the half-finished batch from its
state file, found round 0 already open and committed, and drove both rounds to claimed.

## Commands

```
$ anvil --fork-url https://mainnet.base.org --chain-id 8453 --block-time 2 --port 8561
Fork: https://mainnet.base.org/, block number 52335181

$ BASE_RPC_URL=http://127.0.0.1:8561 node scripts/preflight.mjs 8453
  ok    RPC reports chain 8453
  ok    Aqua 0x1111113ccf1426a8e30e2bff5e005d929bf6a90a has code
  ok    v2: the factory's aqua argument 0x1111113ccf1426a8e30e2bff5e005d929bf6a90a has code
  ok    v2: aqua argument matches config/deployments.json
All checks passed. Safe to deploy.

$ FORK_RPC_URL=http://127.0.0.1:8561 npx hardhat ignition deploy ignition/modules/GlasshouseV2.ts \
    --network baseFork --parameters ignition/parameters/chain-8453.json --deployment-id rehearsal-v2-keeper
[ GlasshouseV2 ] successfully deployed
GlasshouseV2#GlasshouseBookFactory - 0xA3Cf80b09ff9071e74a11125BD532962D5597C42
GlasshouseV2#PublicRoom - 0x6A700aC423c33583CbD417fa7C308f57C26Cbff5

$ ROUNDS_V2_BOOK=0x6A700aC423c33583CbD417fa7C308f57C26Cbff5 forge test --match-test test_GenerateRoundsV2Table -vv
[PASS] test_GenerateRoundsV2Table()
     wrote config/rounds-v2.fork.json with 300 rounds for Book 0x6A700aC423c33583CbD417fa7C308f57C26Cbff5

$ KEEPER_BOOK=v2 DRY_RUN=1 BASE_RPC_URL=http://127.0.0.1:8561 FORK_RPC_URL=http://127.0.0.1:8561 \
    KEEPER_V2_BOOK=0x6A700aC423c33583CbD417fa7C308f57C26Cbff5 \
    KEEPER_COMMIT_BLOCKS=30 KEEPER_REVEAL_BLOCKS=30 KEEPER_MAX_ROUNDS=4 KEEPER_K=4 KEEPER_PAUSE_BLOCKS=0 \
    KEEPER_BOND_WEI=20000000000000 KEEPER_DRY_RUN_VISITORS=2 \
    KEEPER_DRY_RUN_DOCK_ROUND=2 KEEPER_DRY_RUN_LATE_ROUND=4 KEEPER_DRY_RUN_LATE_BLOCKS=10 \
    npx hardhat run scripts/keeper.ts --network baseFork
```

Started 12:35:28 UTC, finished 12:46:40 UTC. The log below is the keeper's stdout as printed.
Two kinds of line are left out: the `\r  block N` progress ticker that `waitForBlock` redraws
in place, and the basescan links printed under each transaction, which point nowhere for a
fork.

## The session log

```
  *** DRY RUN on a local fork. Nothing here is real money. ***
  Glasshouse keeper v2 (the public room)
  ------------------------------------------------------------
  room       0x6A700aC423c33583CbD417fa7C308f57C26Cbff5  (KEEPER_V2_BOOK, fork rehearsal)
  maker      0xeEbf737F92C8F0d9070f35a7D9BAf416923bEcDf, 1 ETH
  table      config/rounds-v2.fork.json, 300 rounds
  windows    commit 30 / reveal 30 / exclusive 15 blocks, pause 0
  batch      K = 4, maker bond 0.000006 WETH, tip 0 WETH, house bond 0.00002 WETH
  timelock   drand quicknet, M = 12 s (advocated)
  house bid  60-200 bps, always commitIdx 0, disclosed on the page
  rehearsal  2 visitor bidder(s); maker docks round 2 inside the window; round 4 opened 10 blocks late
  ------------------------------------------------------------
  visitor A 0x70997970C51812dc3A010C7d01b50e0d17dc79C8 bids 400 bps every round (anvil dev account)
  visitor B 0x3C44CdDdB6a900fa2b585dd299e03d12FA4293BC bids 250 bps every round (anvil dev account)
  BATCH: shipping 4 orders from table round 6
    shipped round 6 0x0ecfe0c0…
    shipped round 7 0x177ab606…
    shipped round 8 0xf78effcc…
    shipped round 9 0xedd726ef…
  enqueued 4 rounds at queue index 6, block 52335938
    round 6: notBefore 52335940, drand round 32886556 (published 1791463032)
    round 7: notBefore 52336016, drand round 32886607 (published 1791463185)
    round 8: notBefore 52336092, drand round 32886657 (published 1791463335)
    round 9: notBefore 52336168, drand round 32886708 (published 1791463488)
  ROUND 6  0x0ecfe0c0…  (session round 1, queue index 6)
  waiting for round 6 to be due: block 52335938 -> 52335939 (about 2s)
    openNext -> opened in block 52335940 (notBefore 52335940, on time)
    commit to 52335970, reveal to 52336000, exclusive to 52336015; maker bond 0.000006 WETH; tlockRound 32886556
    house: sealed to drand round 32886556, published 13 s after commitEnd (timestamp 1791463019)
    house bid committed (commitIdx 0, 160 B sealed)
    visitor A: sealed to drand round 32886556, published 13 s after commitEnd (timestamp 1791463019)
    visitor A committed
    visitor B: sealed to drand round 32886556, published 13 s after commitEnd (timestamp 1791463019)
    visitor B committed
  waiting for round 6 commit to close: block 52335943 -> 52335971 (about 56s)
    commit closed: timestamp(commitEnd) = 1791463020
    3 BidCommitted log(s); 3 to open with drand round 32886556
  waiting for drand round 32886556: published in about 10s
    drand round 32886556 fetched and verified against the pinned key after 11 s
    revealFor house: decrypted 72 bps (block 52335978)
    revealFor 0x70997970C51812dc3A010C7d01b50e0d17dc79C8: decrypted 400 bps (block 52335979)
    revealFor 0x3C44CdDdB6a900fa2b585dd299e03d12FA4293BC: decrypted 250 bps (block 52335980)
  waiting for round 6 reveal to close: block 52335980 -> 52336001 (about 42s)
    outcome: winner 0x70997970C51812dc3A010C7d01b50e0d17dc79C8 at 250 bps, exclusive until block 52336015
    checkOffer passed: the offer was shipped, declared, funded and approved
  ROUND 7  0x177ab606…  (session round 2, queue index 7)  [rehearsal: dock in window]
  waiting for round 7 to be due: block 52336002 -> 52336015 (about 26s)
    round 6 settled: winner 0x70997970C51812dc3A010C7d01b50e0d17dc79C8 at 250 bps, winnerForfeited false, makerDefaulted false
    settleAndOpenNext -> opened in block 52336016 (notBefore 52336016, on time)
    commit to 52336046, reveal to 52336076, exclusive to 52336091; maker bond 0.000006 WETH; tlockRound 32886607
    house: sealed to drand round 32886607, published 13 s after commitEnd (timestamp 1791463172)
    house bid committed (commitIdx 0, 160 B sealed)
    visitor A: sealed to drand round 32886607, published 13 s after commitEnd (timestamp 1791463172)
    visitor A committed
    visitor B: sealed to drand round 32886607, published 13 s after commitEnd (timestamp 1791463172)
    visitor B committed
    housekeeping for round 6:
      docked
      claimBond: house bond back (0.00002 WETH)
      claimBond: visitor A (0.00002 WETH)
      claimBond: visitor B (0.00002 WETH)
      claimMakerBond: 0.000006 WETH to the maker, slashed false
  waiting for round 7 commit to close: block 52336024 -> 52336047 (about 46s)
    commit closed: timestamp(commitEnd) = 1791463172
    3 BidCommitted log(s); 3 to open with drand round 32886607
  waiting for drand round 32886607: published in about 11s
    drand round 32886607 fetched and verified against the pinned key after 12 s
    revealFor house: decrypted 116 bps (block 52336054)
    revealFor 0x70997970C51812dc3A010C7d01b50e0d17dc79C8: decrypted 400 bps (block 52336055)
    revealFor 0x3C44CdDdB6a900fa2b585dd299e03d12FA4293BC: decrypted 250 bps (block 52336056)
  waiting for round 7 reveal to close: block 52336056 -> 52336077 (about 42s)
    outcome: winner 0x70997970C51812dc3A010C7d01b50e0d17dc79C8 at 250 bps, exclusive until block 52336091
    REHEARSAL: the maker docks INSIDE the winner's window (block 52336078)
    MakerDefaulted: reason 1 (not shipped or docked), observed 0, required 1000000
  ROUND 8  0xf78effcc…  (session round 3, queue index 8)
  waiting for round 8 to be due: block 52336079 -> 52336091 (about 24s)
    round 7 settled: winner 0x70997970C51812dc3A010C7d01b50e0d17dc79C8 at 250 bps, winnerForfeited false, makerDefaulted true
    settleAndOpenNext -> opened in block 52336092 (notBefore 52336092, on time)
    commit to 52336122, reveal to 52336152, exclusive to 52336167; maker bond 0.000006 WETH; tlockRound 32886657
    house: sealed to drand round 32886657, published 11 s after commitEnd (timestamp 1791463324)
    house bid committed (commitIdx 0, 160 B sealed)
    visitor A: sealed to drand round 32886657, published 11 s after commitEnd (timestamp 1791463324)
    visitor A committed
    visitor B: sealed to drand round 32886657, published 11 s after commitEnd (timestamp 1791463324)
    visitor B committed
    housekeeping for round 7:
      already docked
      claimBond: house bond back (0.00002 WETH)
      claimBond: visitor A (0.00002 WETH)
      claimBond: visitor B (0.00002 WETH)
      claimMakerBond by the winner, visitor A: 0.000006 WETH, slashed true
  waiting for round 8 commit to close: block 52336099 -> 52336123 (about 48s)
    commit closed: timestamp(commitEnd) = 1791463325
    3 BidCommitted log(s); 3 to open with drand round 32886657
  waiting for drand round 32886657: published in about 9s
    drand round 32886657 fetched and verified against the pinned key after 10 s
    revealFor house: decrypted 155 bps (block 52336129)
    revealFor 0x70997970C51812dc3A010C7d01b50e0d17dc79C8: decrypted 400 bps (block 52336130)
    revealFor 0x3C44CdDdB6a900fa2b585dd299e03d12FA4293BC: decrypted 250 bps (block 52336131)
  waiting for round 8 reveal to close: block 52336131 -> 52336153 (about 44s)
    outcome: winner 0x70997970C51812dc3A010C7d01b50e0d17dc79C8 at 250 bps, exclusive until block 52336167
    checkOffer passed: the offer was shipped, declared, funded and approved
  ROUND 9  0xedd726ef…  (session round 4, queue index 9)  [rehearsal: opened late]
    REHEARSAL: opening 10 blocks after notBefore 52336168, on purpose (D-v2-13)
  waiting for round 9 to be due: block 52336154 -> 52336177 (about 46s)
    round 8 settled: winner 0x70997970C51812dc3A010C7d01b50e0d17dc79C8 at 250 bps, winnerForfeited false, makerDefaulted false
    settleAndOpenNext -> opened in block 52336178 (notBefore 52336168, 10 late)
    commit to 52336208, reveal to 52336238, exclusive to 52336253; maker bond 0.000006 WETH; tlockRound 32886708
    D-v2-13 FALLBACK (house): drand round 32886708 is published at 1791463488, 9 s before commitEnd (1791463497).
      NOT sealing: anyone could read it while commits are open. Committing 160 random bytes instead; house reveals its own bid.
    house bid committed (commitIdx 0, 160 random bytes)
    D-v2-13 FALLBACK (visitor A): drand round 32886708 is published at 1791463488, 9 s before commitEnd (1791463497).
      NOT sealing: anyone could read it while commits are open. Committing 160 random bytes instead; visitor A reveals its own bid.
    visitor A committed
    D-v2-13 FALLBACK (visitor B): drand round 32886708 is published at 1791463488, 9 s before commitEnd (1791463497).
      NOT sealing: anyone could read it while commits are open. Committing 160 random bytes instead; visitor B reveals its own bid.
    visitor B committed
    housekeeping for round 8:
      docked
      claimBond: house bond back (0.00002 WETH)
      claimBond: visitor A (0.00002 WETH)
      claimBond: visitor B (0.00002 WETH)
      claimMakerBond: 0.000006 WETH to the maker, slashed false
  waiting for round 9 commit to close: block 52336186 -> 52336209 (about 46s)
    commit closed: timestamp(commitEnd) = 1791463497
    3 BidCommitted log(s); 3 to open with drand round 32886708
    drand round 32886708 fetched and verified against the pinned key after 1 s
    could not open 0xeEbf737F92C8F0d9070f35a7D9BAf416923bEcDf: does not decrypt (The signature or the ciphertext is not a valid curve point.). That bidder must self-reveal, or forfeits.
    could not open 0x70997970C51812dc3A010C7d01b50e0d17dc79C8: does not decrypt (The signature or the ciphertext is not a valid curve point.). That bidder must self-reveal, or forfeits.
    could not open 0x3C44CdDdB6a900fa2b585dd299e03d12FA4293BC: does not decrypt (The signature or the ciphertext is not a valid curve point.). That bidder must self-reveal, or forfeits.
    house self-revealed 120 bps (D-v2-13 fallback, nothing to decrypt) in block 52336210
    visitor A self-revealed 400 bps (its bid was not sealed: D-v2-13)
    visitor B self-revealed 250 bps (its bid was not sealed: D-v2-13)
  waiting for round 9 reveal to close: block 52336212 -> 52336239 (about 54s)
    outcome: winner 0x70997970C51812dc3A010C7d01b50e0d17dc79C8 at 250 bps, exclusive until block 52336253
    checkOffer passed: the offer was shipped, declared, funded and approved
  waiting for round 9 exclusive window to elapse: block 52336240 -> 52336253 (about 26s)
    round 9 settled: winner 0x70997970C51812dc3A010C7d01b50e0d17dc79C8 at 250 bps, winnerForfeited false, makerDefaulted false
    housekeeping for round 9:
      docked
      claimBond: house bond back (0.00002 WETH)
      claimBond: visitor A (0.00002 WETH)
      claimBond: visitor B (0.00002 WETH)
      claimMakerBond: 0.000006 WETH to the maker, slashed false
  Session over: 4 round(s). Table cursor at 10.
```

## The v2 live fill on the same fork

`scripts/run-live-fill.ts` with `LIVE_BOOK=v2`, after the preflight wrote the order for this room:

```
$ BASE_RPC_URL=http://127.0.0.1:8561 LIVE_V2_BOOK=0x6A700aC423c33583CbD417fa7C308f57C26Cbff5 \
    forge test --match-test test_PreflightV2_TheLiveRunFills -vv
[PASS] test_PreflightV2_TheLiveRunFills()
     wrote config/live-fill-v2.fork.json

$ LIVE_BOOK=v2 DRY_RUN=1 BASE_RPC_URL=http://127.0.0.1:8561 FORK_RPC_URL=http://127.0.0.1:8561 \
    LIVE_V2_BOOK=0x6A700aC423c33583CbD417fa7C308f57C26Cbff5 npx hardhat run scripts/run-live-fill.ts --network baseFork
  *** DRY RUN on a local Base fork. Nothing here is real money. ***
  Glasshouse v2 - live auction AND fill on the public room
  ------------------------------------------------------------
  room        0x6A700aC423c33583CbD417fa7C308f57C26Cbff5  (LIVE_V2_BOOK, a fork room)
  router      0x5c3baE054e8b4915a13726B397b1AeA864247DBf
  maker       0xeEbf737F92C8F0d9070f35a7D9BAf416923bEcDf, bond 0.000006 WETH (config/auction.json publicRoom)
  order       config/live-fill-v2.fork.json, LIVE_ROUND 1000000
  orderHash   0x4d910abea378409e1c96caa6ccdf8f53413536ac378a0e6229c13ba13926bd73
  fork: maker topped up to 0.000806 WETH
  approving WETH to the room (maker bond, F-v2-5)
  bidder keys written to ./.ephemeral-bidders.json (gitignored, sweepable if this run dies)
  0x4d12Af809b42968aaFb5be0BF07df1Ecf67244CC  winner, bids 400 bps
  0x02905fb2eb1229807b36Ca6DF62d2dB1a5AE1694  rival, bids 250 bps
  fork: bidders topped up to 1 ETH each (gas artifact only)
  shipping the strategy to Aqua
  opening bonded, sealed to drand round 32886784 (M = 12 s)
  opened in block 52336281; commitEnd 52336311, revealEnd 52336341, maker bond 0.000006 WETH escrowed
  committing sealed bids
  0x4d12Af80...  committed, sealed to round 32886784, 12 s past commitEnd
  0x02905fb2...  committed, sealed to round 32886784, 12 s past commitEnd
  waiting for the commit window to close: block 52336283 -> 52336312 (about 58s)
  waiting for drand round 32886784: published in about 11s
  drand round 32886784 fetched and verified; the maker opens the bids
  revealFor 0x4d12Af80...  decrypted 400 bps, opened by the maker
  revealFor 0x02905fb2...  decrypted 250 bps, opened by the maker
  waiting for the reveal window to close: block 52336320 -> 52336342 (about 44s)
  winner 0x4d12Af809b42968aaFb5be0BF07df1Ecf67244CC at 250 bps, exclusive until 52336356
  checkOffer passed: the offer is shipped, declared, held and approved
  the winner fills, inside its exclusive window, through the official Aqua
  WETH in 10000000000000, USDC out 24096 (the preflight's figure), block 52336344 <= 52336356
  waiting for the exclusive window to elapse: block 52336344 -> 52336357 (about 26s)
  ------------------------------------------------------------
  settled winner  0x4d12Af809b42968aaFb5be0BF07df1Ecf67244CC at 250 bps
  forfeited       false, maker defaulted false
  maker bond      0.000006 WETH back to 0xeEbf737F92C8F0d9070f35a7D9BAf416923bEcDf, slashed false
  ------------------------------------------------------------
  orderHash for the subgraph:  0x4d910abea378409e1c96caa6ccdf8f53413536ac378a0e6229c13ba13926bd73  (room 0x6A700aC423c33583CbD417fa7C308f57C26Cbff5)
```

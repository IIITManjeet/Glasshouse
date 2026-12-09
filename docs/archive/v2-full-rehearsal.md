# v2 full rehearsal: every piece on one fork, 2026-12-09

DEPLOY.md v2.3 ended with *"Still to run before asking for approval: one rehearsal with every
piece together on the same fork."* This is that run, and the log the approval is to be read
from (DECISIONS.md D-v2-11). **Local anvil fork only. Nothing here was sent to a live
network.** Every address below exists only on that fork and is throwaway.

It adds one thing the earlier logs could not have: the site. Phase 6 landed the room pages,
and its library (`web/lib/bid.ts`'s room functions) ran here against the same fork as the
keeper, followed by the verifier over everything both of them did.

Earlier logs, still valid for what they cover: [`v2-fork-rehearsal.md`](./v2-fork-rehearsal.md)
(the contracts through `rehearse-v2.ts`, gas and L1 fees) and
[`v2-keeper-fork-session.md`](./v2-keeper-fork-session.md) (the first keeper session).

## What ran

| Piece | How | Result |
|---|---|---|
| Fork | anvil 1.8.1, `--chain-id 8453 --block-time 2`, forked from the public `https://mainnet.base.org` at block 68,217,060 (no `BASE_RPC_URL` set) | |
| Deploy | `ignition/modules/GlasshouseV2.ts`, `--deployment-id rehearsal-v2-full` | factory `0x8A09DEe1a1b0dD6E07884B7A6e26Ed680FF536fc`, public room `0xc8580314810A8A240f7FdF2E159FBe46B81572d6` (created block 68,217,120) |
| Round table | `ROUNDS_V2_BOOK=<public room> forge test --match-test test_GenerateRoundsV2Table` | `config/rounds-v2.fork.json`, 300 rounds |
| Keeper | the real `scripts/keeper.ts`, `KEEPER_BOOK=v2 DRY_RUN=1`, the levers of DEPLOY.md v2.3 (K=4, 30/30/15, bond 0.00002 WETH, 2 visitors, dock round 2, open round 4 ten blocks late) | 4 rounds, every expected outcome, below |
| Site | `scripts/rehearse-site-v2.mjs`: the page's own `bid.ts` room functions, wallet replaced by anvil dev accounts | invite-only room, 10 checks passed, below |
| Verifier | `scripts/verify-run.mjs --factory <factory> --from 68217060` | **12 passed, 0 failed, 0 not applicable** |
| Pages | the static export served locally, `/rooms`, `/rooms/new`, `/room` for both rooms with `?rpc=&factory=&from=`, shot with `scripts/shoot-screens.mjs` at 1440 and 390 px | the rig's `scrollWidth` check: "no horizontal overflow at any width", for both rooms; `docs/screenshots/v2-*.png` |
| Escrow | `WETH.balanceOf(room)` on the fork after everything | **0** in both rooms |

Not covered, still: the subgraph has not indexed a fork. Its handlers pass under matchstick
(Phase 4); indexing a fork needs a local graph-node, which this session did not run.

## The keeper, on the public room

Same shape as the 2026-10-08 session, on a fresh fork and the post-D-v2-14 contracts (unrevealed
bonds burned, the router pinned). The lines below are every line of the keeper's log matching
`ROUND`, `openNext`, `settleAndOpenNext`, `revealFor`, `settled:`, `claimMakerBond`,
`MakerDefaulted`, `FALLBACK` or `Session over`, in order and unedited. A round's settlement and
its maker-bond claim are printed under the next round's heading, because the keeper settles
round N in the same call that opens round N+1.

```
  ROUND 0  0x7db4cef8…  (session round 1, queue index 0)
    openNext -> opened in block 68217210 (notBefore 68217210, on time)
    revealFor house: decrypted 161 bps (block 68217247)
    revealFor 0x70997970C51812dc3A010C7d01b50e0d17dc79C8: decrypted 400 bps (block 68217248)
    revealFor 0x3C44CdDdB6a900fa2b585dd299e03d12FA4293BC: decrypted 250 bps (block 68217249)
  ROUND 1  0xc47cb737…  (session round 2, queue index 1)  [rehearsal: dock in window]
    round 0 settled: winner 0x70997970C51812dc3A010C7d01b50e0d17dc79C8 at 250 bps, winnerForfeited false, makerDefaulted false
    settleAndOpenNext -> opened in block 68217286 (notBefore 68217286, on time)
      claimMakerBond: 0.000006 WETH to the maker, slashed false
    revealFor house: decrypted 138 bps (block 68217323)
    revealFor 0x70997970C51812dc3A010C7d01b50e0d17dc79C8: decrypted 400 bps (block 68217324)
    revealFor 0x3C44CdDdB6a900fa2b585dd299e03d12FA4293BC: decrypted 250 bps (block 68217325)
    MakerDefaulted: reason 1 (not shipped or docked), observed 0, required 1000000
  ROUND 2  0x1312a619…  (session round 3, queue index 2)
    round 1 settled: winner 0x70997970C51812dc3A010C7d01b50e0d17dc79C8 at 250 bps, winnerForfeited false, makerDefaulted true
    settleAndOpenNext -> opened in block 68217362 (notBefore 68217362, on time)
      claimMakerBond by the winner, visitor A: 0.000006 WETH, slashed true
    revealFor house: decrypted 168 bps (block 68217399)
    revealFor 0x70997970C51812dc3A010C7d01b50e0d17dc79C8: decrypted 400 bps (block 68217400)
    revealFor 0x3C44CdDdB6a900fa2b585dd299e03d12FA4293BC: decrypted 250 bps (block 68217401)
  ROUND 3  0x4aa70003…  (session round 4, queue index 3)  [rehearsal: opened late]
    round 2 settled: winner 0x70997970C51812dc3A010C7d01b50e0d17dc79C8 at 250 bps, winnerForfeited false, makerDefaulted false
    settleAndOpenNext -> opened in block 68217448 (notBefore 68217438, 10 late)
    D-v2-13 FALLBACK (house): drand round 34677085 is published at 1796834619, 10 s before commitEnd (1796834629).
    D-v2-13 FALLBACK (visitor A): drand round 34677085 is published at 1796834619, 10 s before commitEnd (1796834629).
    D-v2-13 FALLBACK (visitor B): drand round 34677085 is published at 1796834619, 10 s before commitEnd (1796834629).
      claimMakerBond: 0.000006 WETH to the maker, slashed false
    round 3 settled: winner 0x70997970C51812dc3A010C7d01b50e0d17dc79C8 at 250 bps, winnerForfeited false, makerDefaulted false
      claimMakerBond: 0.000006 WETH to the maker, slashed false
  Session over: 4 round(s). Table cursor at 4.
```

The house's own sealed bid is opened by the keeper too, but the house bids from the keeper's
account, so only the six visitor reveals count as opened by someone else. Every bidder bond came
back through `claimBond` on all four rounds (house, visitor A, visitor B, 0.00002 WETH each).
On round 3 nobody could open anyone's bid: each bidder revealed their own (D-v2-13).

## The site, on an invite-only room

`node scripts/rehearse-site-v2.mjs --rpc http://127.0.0.1:8545 --factory 0x8A09…36fc`, verbatim:

```
site v2 session on anvil/v1.8.1 at block 68217195, factory 0x8A09DEe1a1b0dD6E07884B7A6e26Ed680FF536fc
  creator 0x9965507d1a55bcc2695c58ba16fb37d819b0a4dc
  bidder A 0x976ea74026e726554db657fa54763abd0c3a0aa9
  bidder B 0x14dc79964da2c08b23698b3d3cc7ca32193d9955
  stranger 0x23618e81e3f5cdf7f54c3d65f7fbc0abf5b21e8f (not a member)

1. invite-only room 0x98cf9836752EDac556e11D47aC563dD64Bd3d05E, root 0xd2f601bb…, created in block 68217197
  ok  stranger's open refused before the wallet: "This room is invite-only and the wallet you are using is not on its list, or the invite link was made for another address. Nothing was sent."

3. round 0x57ce6cab… opened by the creator: commit to 68217228, reveal to 68217258, drand round 34676931
  ok  the round carries the timelock the page chose
  ok  no maker bond on a browser-opened round

4. bidder A bid 300 bps: sealed, readable 30 s after block commitEnd
  ok  bidder A's bid is sealed to the timelock

4. bidder B bid 220 bps: sealed, readable 30 s after block commitEnd
  ok  bidder B's bid is sealed to the timelock

5. drand round 34676931 fetched from a mirror and verified against the pinned key
  ok  the stranger decrypted both bids (300, 220 bps)

6. settled by the stranger: winner 0x976EA74026E726554dB657fA54763abd0C3a0aa9 at 300 bps, runner-up 220 bps
  ok  the round is settled
  ok  bidder A won at 300 bps
  ok  it clears at the runner-up's 220 bps
  ok  both BidRevealed events name the stranger as revealedBy

site v2 session passed. room 0x98cf9836752EDac556e11D47aC563dD64Bd3d05E, round 0x57ce6cabf30de00a3a4f1c551daf5c14abc669de3e051ae5c319ffd1de2978e8, settled at block 68217275
```

The drand beacon was the real quicknet one, fetched from the public mirrors and checked against
the pinned key: the fork's clock tracks wall time, so the round the page chose was published
for real about 30 s after bidding closed.

## The verifier over both

```
  room   0xc8580314810a8a240f7fdf2e159fbe46b81572d6  "Glasshouse" (RoomCreated at 68217120)
  room   0x98cf9836752edac556e11d47ac563dd64bd3d05e  "site session" (RoomCreated at 68217197)
  range  68217060 .. 68217674
  found  60 log(s), 5 auction(s)

  pass  LIFECYCLE        5 of 5 auction(s) ran open -> commit -> reveal -> settle. 14 commits, 14 reveals, 0 fills, 5 settlements.
  pass  REPLAY           5 settlement(s) re-derived from the raw reveals match what settle() emitted.
  pass  PRICE_SET_BY     5 of 5 settled auction(s) cleared at the RUNNER-UP's bid.
  pass  SITE_DERIVATION  web/lib/reserve-window.ts agrees with this replay over 5 row(s).
  pass  TRANSLITERATION
  pass  PHASE
  pass  RESERVE_RULE     room 0x98cf9836… 1 settled row; room 0xc8580314… 4 settled rows.
  pass  BONDS            bond dispositions never exceed commitments.
  pass  ROOMS            2 room(s) from RoomCreated, each with code and an inviteRoot() equal to the event's.
  pass  REVEALED_BY      8 reveal(s) were sent by someone other than the bidder, each on a timelocked round whose commit carried a ciphertext.
  pass  MAKER_BOND       4 bonded round(s): 1 maker default(s), 1 bond(s) slashed to the winner, 3 returned to the maker, 0 still held.
  pass  QUEUE            4 queued opening(s), each at or after its notBefore, after the previous queued round settled, at the stored queueIndex.

  12 passed, 0 failed, 0 not applicable, of 12 checks at block 68217674
```

## What the pages showed, and one thing measured

The public room's page (`docs/screenshots/v2-public-room-fork.png`) shows the keeper's four
rounds as the log describes them: bids "opened by" the house on the on-time rounds, none on the
late round (each bidder revealed their own, D-v2-13), the docked round's maker bond going to
the winner beside the failed offer check (reason 1, saw 0, needed 1,000,000), and the other
three bonds returned to the maker. The invite-only room's page
(`docs/screenshots/v2-invite-room-fork.png`) shows both bids opened by the stranger and the
220 bps clearing price.

The first captures sat on "Reading the room" past a 20 s settle. Measured rather than fixed
blind, and measured again for this log: an `eth_call` to the room answers in about 3 ms, while
an `eth_getLogs` on the factory over blocks 68,215,808 to 68,216,008 (below the fork point)
took 6.6 s and came back as `Fork Error: ... Max retries exceeded HTTP error 429 ... "request
limit reached"`. anvil proxies a span below its fork point to the upstream public endpoint,
which was rate limiting. The scan had no reason to reach there (nothing v2
exists below the factory's block), so v2 scans now take a floor: `?from=` on a fork, the
factory's deploy block on mainnet (`scanFloor()` in `web/lib/deployments.ts`). With it the same
pages loaded inside the settle time.

## Left for after approval

- The contracts are unchanged since the KupiaSec fix (df49f91); this run exercised that tree.
- `web/lib/deployments.ts` and `config/deployments.json` still hold zero for the factory and the
  public room. Step 5 fills both; `test/js/book-v2.test.js` fails if they disagree.
- After the Ignition deploy, `npm test` failed one test: the I-10 router pin
  (`test/GlasshouseBookV2.t.sol`, `GlasshouseRouterUntouchedTest`) reported "the path
  artifacts\GlasshouseRouter.sol\GlasshouseRouter.json is not allowed to be accessed". Hardhat's
  compile for the deploy had rewritten `artifacts/` and removed the Forge artifact the pin
  reads (`foundry.toml` pointed Forge at `artifacts/` too). Measured: Hardhat removes every
  folder in `artifacts/` it did not write on every compile, even one that compiles nothing,
  And with the file put back, the Hardhat runner still refused the read: its `fsPermissions`
  in `hardhat.config.ts` never listed the artifact (it does not read `foundry.toml`), so this
  pin had only ever passed under `forge test`, never under `npm test`. Fixed without touching
  what the pin checks: Forge writes to `out/`, the test reads from there, `hardhat.config.ts`
  grants that one file, and `test:solidity` runs `forge build` first. The pin passes with its digest
  unchanged, and fails (`router sources changed`) when one comment line is appended to
  `GlasshouseRouter.sol`.
- The compiler warns that `_offerFailure`'s `router` parameter shadows the immutable `router`
  (`GlasshouseBookV2.sol:655`). Harmless (the parameter is the auction's router, which D-v2-14
  pins equal to the immutable), noted so nobody is surprised by it at deploy.

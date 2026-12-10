# Deploying Glasshouse

Target: **Base mainnet (chain 8453)**. That is where the real Aqua lives, and there is
no public Aqua testnet, so a testnet deployment cannot exercise the Aqua path at all.
Base gas is cents, and a live address is what the subgraph and the demo both need.

Base Sepolia (84532) is available as a fallback in **signature mode** - `useAquaInsteadOfSignature`
is a MakerTraits bit handled in SwapVM core rather than an opcode, so the router runs
with no Aqua at all. That fallback cannot satisfy The Graph's live-data rule against real
Aqua activity, so it is a fallback and not the plan.

**What is already deployed**, so nobody has to grep for it:

| | |
|---|---|
| Site | <https://glasshouse-ashy.vercel.app> |
| `GlasshouseBook` | [`0xc4ea91Fe700918220423ac307C6B1c59650FFbfe`](https://basescan.org/address/0xc4ea91Fe700918220423ac307C6B1c59650FFbfe) |
| `GlasshouseRouter` | [`0x5c3baE054e8b4915a13726B397b1AeA864247DBf`](https://basescan.org/address/0x5c3baE054e8b4915a13726B397b1AeA864247DBf) |
| Subgraph | [`FPQdiZTAnR8ac6grgAF2x49bWqwDh87RzqUgQxAvoY2y`](https://thegraph.com/explorer/subgraphs/FPQdiZTAnR8ac6grgAF2x49bWqwDh87RzqUgQxAvoY2y) |
| Open query URL | `https://api.studio.thegraph.com/query/1758826/glasshouse/version/latest` |

Both contracts are on Base mainnet (8453) from block 50,965,408.

**v2 is deployed, and no round has run on it yet.** On explicit instruction (D-v2-11),
2026-12-10: `GlasshouseBookFactory` [`0x4Dc5824A28958aC7971047bafe1912893AAB1C59`](https://basescan.org/address/0x4Dc5824A28958aC7971047bafe1912893AAB1C59) from
block 68,425,345, and the public room [`0xB2C83500cac74855da5bBae2FEe92D69A506020d`](https://basescan.org/address/0xB2C83500cac74855da5bBae2FEe92D69A506020d),
created in block 68,425,369. Both checked on chain after the deploy: code equal to the build,
`aqua()` and `router()` equal to the config, the room's invite root zero (public). Not yet
done: source verification, the v2 subgraph, the first keeper session (v2.5 to v2.8).
See [v2: the room factory and the public room](#v2-the-room-factory-and-the-public-room).

**Two environment variables on the Vercel project**, both optional and both public by
construction -- the site is a static export, so every `NEXT_PUBLIC_*` value is inlined into a
chunk anyone can download:

| | |
|---|---|
| `NEXT_PUBLIC_SUBGRAPH_URL` | The **Studio** query URL. Never the Gateway one: a Gateway URL carries its API key in the path, and this value ships to the browser (`web/lib/subgraph.ts`). Currently set. |
| `NEXT_PUBLIC_RPC_URL` | A dedicated Base endpoint, to move off the public one before a demo. Unset, every visitor reads `https://mainnet.base.org` from their own IP and can be rate limited (-32016 / 429). Setting it also disables the two-member fallback pool in `web/lib/chain.ts`, because a caller-chosen endpoint is honoured exactly rather than substituted -- which is what keeps the source chip honest. Only use a key that is domain-allowlisted or expendable. |

`GRAPH_API_KEY` belongs in **neither**. It is a Gateway key for `scripts/cross-check-subgraph.mjs`,
`scripts/reserve-advisor.mjs` and the MCP server in `.mcp.json`, and nothing in this repo loads a
dotenv file for those -- they read `process.env` directly, so it has to be exported in the shell.

## 0. Before anything

Hardhat 3 does **not** auto-load `.env`. Provide configuration variables as environment
variables of the same name, or through the encrypted keystore:

```bash
npx hardhat keystore set BASE_RPC_URL
npx hardhat keystore set DEPLOYER_PRIVATE_KEY
npx hardhat keystore set ETHERSCAN_API_KEY
```

Then set the deployer address as `owner` in `ignition/parameters/chain-8453.json`. It is
the zero address on purpose, so that preflight fails rather than deploying a router whose
`rescueFunds` nobody can call.

> `owner` governs `rescueFunds` only. The router holds no user balances in normal
> operation - Aqua keeps maker tokens in the maker's own wallet - so this is a recovery
> path for stuck tokens, not custody. `GlasshouseBook` has no owner at all.

## 1. Build and check

```bash
npm run build          # ~7 min cold, ~14 s warm; viaIR is on
npm run size           # EIP-170 guard
npx hardhat test solidity
```

## 2. Preflight

```bash
node scripts/preflight.mjs 8453
```

This verifies the RPC is actually on the chain you think it is, that `owner` is set and
funded, that WETH has code, and **that the Aqua address in the parameter file has code on
Base**. That last one matters: the Aqua address is a deterministic address carried from
research notes, not something the npm package ships. A router pointed at an address with
no code would deploy successfully, cost real gas, and fail later when a swap tried to
source balances.

Do not proceed if anything says FAIL.

## 3. Deploy

```bash
npx hardhat ignition deploy ignition/modules/Glasshouse.ts \
  --network base \
  --parameters ignition/parameters/chain-8453.json
```

Deploys `GlasshouseBook` and `GlasshouseRouter`. There is no ordering constraint between
them: a maker's program references the Book by address, and the router does not know
about it.

Record both addresses in `run.md` immediately. The subgraph, the UI and the demo all key
off them.

## 4. Verify

```bash
npx hardhat verify --network base <router> \
  <aqua> <weth> <owner> "GlasshouseRouter" "1.0.0"
npx hardhat verify --network base <book>
```

Verified source is not optional here. The whole argument is that anyone can read what the
gate does; an unverified contract undercuts it.

## 5. Auction parameters

Canonical set in [`config/auction.json`](./config/auction.json). None of these are guesses:

| Parameter | Value | Why |
|---|---|---|
| `commitBlocks` | 30 (60 s) | Total lockup budget of 150 s, against the 300 s ladder we attack |
| `revealBlocks` | 30 (60 s) | Same budget. Must be generous: the bond escrows at commit, so a bidder who misses the reveal forfeits it |
| `exclusiveBlocks` | 15 (30 s) | Simulated, see [`docs/design/window-sizing.md`](./docs/design/window-sizing.md). The window is a free option; the long end costs the maker and the short end is indifferent, so 30 s is what a human winner needs to sign |
| `reserveBps` | 50 | Covers the 44 bps of staleness risk the maker carries over the lockup on a volatile pair. Below that, running the auction is worse than posting a limit order |
| `maxBps` | 500 | The cap the maker signs. 10x the reserve leaves room for real competition |
| `bond` | `>= maxBps * notional / 10000` | Makes a winner no-show unprofitable |

## 6. Two live runs, in this order

**Run A - bonded, our own accounts.** Proves the parts that involve money changing hands:
`claimForfeit` after an evidenced no-show, and `claimUnrevealed` after a withheld reveal.
Use the `advocated` windows and a non-zero bond. Nobody outside the team can lose funds.

**Run B - unbonded, invited bidders.** The headline auction, with `bond = 0` and the
`humanDemo` windows. No approvals to sign, and nobody can lose money by being slow with a
wallet. State on the page that the advocated configuration is the shorter one.

For each run:

1. Ship a small strategy through the real Aqua, with `GlasshouseAuction(book, maxBps)`
   before the swap curve.
2. Open the auction from the maker:

   ```bash
   cast send $BOOK "open(bytes32,address,address,uint40,uint40,uint40,uint24,uint24,uint128)" $ORDER_HASH $ROUTER $TOKEN_IN 30 30 15 50 500 $BOND --rpc-url $BASE_RPC_URL --private-key $MAKER_KEY
   ```

3. Each bidder takes their commitment **from the contract**, never by hand-packing it. A
   wrongly packed commitment can never be revealed, and with a bond posted that loses it:

   ```bash
   COMMITMENT=$(cast call $BOOK "commitmentFor(address,uint24,bytes32)(bytes32)" $BIDDER $BPS $SALT --rpc-url $BASE_RPC_URL)
   cast send $BOOK "commit(address,bytes32,bytes32)" $MAKER $ORDER_HASH $COMMITMENT --rpc-url $BASE_RPC_URL --private-key $BIDDER_KEY
   ```

   With a bond, approve `tokenIn` to the Book first - `commit` pulls it.

4. After `commitEnd`, each bidder reveals with the same `bps` and `salt`:

   ```bash
   cast send $BOOK "reveal(address,bytes32,uint24,bytes32)" $MAKER $ORDER_HASH $BPS $SALT --rpc-url $BASE_RPC_URL --private-key $BIDDER_KEY
   ```

5. After `revealEnd`, read the result and fill as the winner:

   ```bash
   cast call $BOOK "outcome(address,bytes32)((uint8,address,uint24,uint40))" $MAKER $ORDER_HASH --rpc-url $BASE_RPC_URL
   ```

6. After the exclusive window, `settle`, then `claimBond` per bidder, and
   `claimForfeit` / `claimUnrevealed` where they apply.

Use dust amounts. The point is real events at a real address, not volume.

## 7. The keeper

Keeps a live round on the board. It opens each round from `config/rounds.json` in order,
places one house bid at index 0, reveals it, settles, and moves on.

```bash
# Rehearse first, on a fork. Never the first thing you point at mainnet.
DRY_RUN=1 BASE_RPC_URL=http://127.0.0.1:8545 npx hardhat run scripts/keeper.ts --network baseFork

# Then a bounded live session, and watch the board before going further.
KEEPER_MAX_ROUNDS=3 npx hardhat run scripts/keeper.ts --network base

# Paced, for the days after: one round roughly every 20 minutes.
KEEPER_PAUSE_BLOCKS=600 npx hardhat run scripts/keeper.ts --network base
```

| Variable | Default | What it does |
|---|---|---|
| `KEEPER_MAX_ROUNDS` | all remaining | Stop after N rounds. Use it for the first live run. |
| `KEEPER_PAUSE_BLOCKS` | `0` | Blocks to wait between rounds. `0` runs them back to back. |
| `DRY_RUN` | unset | Refuses to run unless the node reports itself as a fork. |
| `KEEPER_BOOK` | `v1` | `v2` runs the v2 public room instead (see v2.8). `v1` is this keeper, unchanged. |

**`KEEPER_PAUSE_BLOCKS` exists because unpaced is wrong for anything but a live demo.**
A round is ~135 blocks, so 300 rounds back to back exhaust the table in about 22 hours —
start it on Friday and the board is dead by Sunday. At 2 s/block, `600` gives a round
every ~20 minutes and stretches the table over about five days.

**Check `.keeper-state.json` before a mainnet run.** It is gitignored and records
`nextRound`, so a file left behind by a fork rehearsal makes the keeper skip ahead. That
matters more than it sounds: `newestOpenedRound()` in `web/lib/chain.ts` tests round 0 and
gives up if it is not open, so a keeper starting at round 4 leaves the board showing the
cold snapshot **permanently** while burning real rounds. Delete the file to start at 0.

**Do not let the machine sleep.** The keeper resumes from state on restart, but a reveal
window missed while it was asleep leaves a sealed house bid that never opens — the exact
behaviour the mechanism exists to punish, displayed on the board.

---

# v2: the room factory and the public room

`docs/design/v2.md` §9, as runbook. v2 adds a factory and the Books it creates; the v1 Book
and the router above are not redeployed and keep working exactly as they do (§2). Every
address lives in [`config/deployments.json`](./config/deployments.json); until step 5 the v2
entries there are zero-address placeholders.

> **The approval gate (D-v2-11).** Steps 1-3 run now, against a local fork only. **Step 4
> is a stop.** Nothing from step 5 on is run until the user has read the fork rehearsal log
> and said, explicitly and in writing, to deploy. Steps 5-9 are written down so they are
> ready, not so they can be run. No v2 transaction has been sent to any live network.

## v2.1 Build and sizes

```bash
npm run build && npm run size
```

The log must show `GlasshouseBookV2` (13,895 B), `GlasshouseBookFactory` (15,003 B) and the
**unchanged** `GlasshouseRouter` (21,108 B, 3,468 B headroom). `GlasshouseRouterUntouchedTest`
pins the router's sources and settings (I-10).

## v2.2 Tests

```bash
forge test                                  # unit, fuzz, invariant, and the fork suite
forge test --match-path 'test/fork/*' -vv   # the fork suite alone
```

The fork tests fork `BASE_RPC_URL`, falling back to the public `https://mainnet.base.org`
like `AquaBaseFork`; without a reachable RPC they skip visibly rather than pass.
`test/fork/AquaBaseForkV2.t.sol` is §3.9's fork list: the bonded headline fill, F-v2-1
(a hook-bearing order is unfillable until its round opens), default by docking, default by
an unfunded wallet, and `openNext` on a pre-shipped order that then really fills.

`forge test` rewrites `config/rounds.json` through `GenerateRounds`. In a CRLF checkout that
is a line-ending-only change: restore it, never commit it.

## v2.3 Fork rehearsal

Everything below talks to `127.0.0.1:8545` and nothing else.

```bash
anvil --fork-url "${BASE_RPC_URL:-https://mainnet.base.org}" --chain-id 8453

BASE_RPC_URL=http://127.0.0.1:8545 node scripts/preflight.mjs 8453

npx hardhat ignition deploy ignition/modules/GlasshouseV2.ts --network baseFork \
  --parameters ignition/parameters/chain-8453.json --deployment-id rehearsal-v2-fork

BASE_RPC_URL=http://127.0.0.1:8545 V2_FACTORY=<factory> node scripts/preflight.mjs 8453
ROUNDS_V2_BOOK=<public room> forge test --match-test test_GenerateRoundsV2Table -vv
npx hardhat run scripts/rehearse-v2.ts --network baseFork
```

**Always pass `--deployment-id rehearsal-…`.** The fork reports chain 8453, so without it
Ignition would write the throwaway fork deployment into `ignition/deployments/chain-8453/`,
beside the real v1 journal. `rehearsal-*` directories are gitignored, and so is
`config/rounds-v2.fork.json`, the round table built for the fork's room.

`scripts/rehearse-v2.ts` refuses anything but anvil on chain 8453. On the room Ignition
deployed, it ships three orders to the real Aqua, enqueues all three in one `enqueue` with
the house maker bond and a drand timelock, opens them with `openNext`/`settleAndOpenNext`,
has two bidders commit real quicknet ciphertexts that the keeper account decrypts and opens
with `revealFor`, fills rounds 1 and 3 through the live router, docks round 2 mid-window to
produce `MakerDefaulted` and the winner's claim of the maker bond, claims every bond, and
checks the room's escrow is empty. It logs the gas and L1 data fee of every transaction.

**The log: [`docs/archive/v2-fork-rehearsal.md`](./docs/archive/v2-fork-rehearsal.md).**

### The v2 keeper on the fork (Phase 5)

The real keeper replaces `rehearse-v2.ts` for this step. Run anvil with `--block-time 2`
so the fork makes blocks on Base's clock by itself (the keeper waits for blocks and for drand
in wall time, like it will on mainnet), deploy and generate the table as above, then:

```bash
anvil --fork-url "${BASE_RPC_URL:-https://mainnet.base.org}" --chain-id 8453 --block-time 2

KEEPER_BOOK=v2 DRY_RUN=1 BASE_RPC_URL=http://127.0.0.1:8545 KEEPER_V2_BOOK=<public room> \
  KEEPER_COMMIT_BLOCKS=30 KEEPER_REVEAL_BLOCKS=30 KEEPER_MAX_ROUNDS=4 KEEPER_K=4 \
  KEEPER_BOND_WEI=20000000000000 KEEPER_DRY_RUN_VISITORS=2 \
  KEEPER_DRY_RUN_DOCK_ROUND=2 KEEPER_DRY_RUN_LATE_ROUND=4 KEEPER_DRY_RUN_LATE_BLOCKS=10 \
  npx hardhat run scripts/keeper.ts --network baseFork
```

The `KEEPER_DRY_RUN_*` levers add two visitor bidders (anvil dev accounts) so `revealFor`
has other people's bids to open, have the maker dock round 2 inside the winner's window, and
open round 4 ten blocks late so its drand round is already public at `commitEnd` and the
D-v2-13 fallback fires. The keeper refuses all of them, and `KEEPER_V2_BOOK`, without
`DRY_RUN=1`.

**The keeper's log: [`docs/archive/v2-keeper-fork-session.md`](./docs/archive/v2-keeper-fork-session.md).**
`MakerDefaulted` on the docked round with the winner taking the maker bond, clean claims on
the other three, and the fallback on the late round.

The v2 live fill rehearses the same way: `BASE_RPC_URL=<fork> LIVE_V2_BOOK=<room> forge test
--match-test test_PreflightV2_TheLiveRunFills` writes `config/live-fill-v2.fork.json`, then
`LIVE_BOOK=v2 DRY_RUN=1 BASE_RPC_URL=<fork> LIVE_V2_BOOK=<room> npx hardhat run
scripts/run-live-fill.ts --network baseFork`.

`verify-run.mjs --factory` (Phase 7) reads every room the fork factory created and checks
the v2 rules; against a `rehearse-v2.ts` rehearsal it passed 12 of 12 (the rehearsal log
has it). Run it after every rehearsal:

```sh
node scripts/verify-run.mjs --rpc http://127.0.0.1:8545 --factory <fork factory> --from <fork block>
```

### Every piece together, and the site (Phase 6)

The rehearsal the approval is read from: on one fork, the Ignition deploy, the real keeper
with the levers above, the site's own room path, and `verify-run.mjs --factory` over all of it
(12 of 12). The site's path runs the functions the room pages call, from `web/lib/bid.ts`,
with anvil dev accounts standing in for the wallet:

```sh
node scripts/rehearse-site-v2.mjs --rpc http://127.0.0.1:8545 --factory <fork factory>
```

It makes an invite-only room, has a stranger refused before the wallet, seals two bids to the
real drand beacon, has the stranger decrypt and open both, and settles. The pages themselves
read a fork with `?rpc=<fork>&factory=<fork factory>&from=<a block after the fork point>`;
without `from`, a log scan reaching below the fork point is proxied upstream by anvil.

**The log: [`docs/archive/v2-full-rehearsal.md`](./docs/archive/v2-full-rehearsal.md).**
The subgraph handlers pass under matchstick (Phase 4) but have not indexed a fork.

## v2.4 Stop. User approval.

Read the rehearsal log. Deploy only on an explicit, written instruction (D-v2-11).

Given 2026-12-10. The deploy in v2.5 ran the same day, signed by the developer.

## v2.5 Base mainnet deploy (after approval)

```bash
node scripts/preflight.mjs 8453
npx hardhat ignition deploy ignition/modules/GlasshouseV2.ts --network base \
  --parameters ignition/parameters/chain-8453.json
npx hardhat verify --network base <factory> \
  0x1111113CCf1426A8E30e2bfF5E005d929bF6a90a 0x5c3baE054e8b4915a13726B397b1AeA864247DBf
npx hardhat verify --network base <public room> \
  0x0000000000000000000000000000000000000000000000000000000000000000 \
  0x1111113CCf1426A8E30e2bfF5E005d929bF6a90a 0x5c3baE054e8b4915a13726B397b1AeA864247DBf
```

Preflight now checks the factory's Aqua argument has code and matches
`config/deployments.json`. The public room is created by the factory, so it is verified with
the constructor arguments the factory passed, `(bytes32(0), aqua, router)`; both constructors
take the router since D-v2-14 pinned each Book to one. Then record the factory, the public
room and the deploy block in `config/deployments.json` (`base.v2`), in `web/lib/deployments.ts`
(`V2`; `test/js/book-v2.test.js` fails until the two agree), in this file and in
`subgraph/README.md`; run `node scripts/preflight.mjs 8453` again, which now reads the
deployed factory's `aqua()` back; and generate the v2 round table:

```bash
forge test --match-test test_GenerateRoundsV2Table -vv   # writes config/rounds-v2.json
```

## v2.6 Subgraph v2 (after approval)

`graph codegen && graph build && graph test`, deploy to Studio as a **new subgraph,
`glasshouse-v2`**, not a new version of `glasshouse`, publish it to the network (an Arbitrum
One transaction, as before), wait for sync, then run
`scripts/cross-check-subgraph.mjs --id <v2 subgraph id> --factory <factory> --book <v1 Book>`
against it. It matches auctions by the subgraph's Book-prefixed id, so it needs the 2.0.0
schema and refuses the v0.9 deployment.

Why a new subgraph (decided 2026-12-10): the live site reads
`.../glasshouse/version/latest`, a pointer that follows the newest version. A 2.0.0 version of
`glasshouse` would move the live v1 board onto Book-prefixed ids its `auctionId` cannot find,
before v2.7 has changed it. As `glasshouse-v2`, v1 keeps its index until the board moves, and
the rooms read theirs from `NEXT_PUBLIC_SUBGRAPH_V2_URL`.

```sh
cd subgraph
npx graph codegen && npx graph build
npx graph test -d          # Windows: Docker (matchstick has no Windows binary)
npx graph deploy glasshouse-v2 --version-label v2.0.0
```

## v2.7 Site (after approval)

The rooms pages need nothing more than `web/lib/deployments.ts` (v2.5): with a real factory
there, `/rooms` lists rooms from its logs. Set `NEXT_PUBLIC_SUBGRAPH_V2_URL` to the v2 version's
Studio query URL so `/rooms` reads the index (and counts auctions) instead.

Then the live board. Point `NEXT_PUBLIC_SUBGRAPH_URL` at the v2 version only together with the
v1 board's id change: `web/lib/subgraph.ts` `auctionId` must grow the Book prefix the 2.0.0
schema uses, or every timeline lookup misses. The public room becomes the front page.
Re-emit `/evidence` with `verify-run.mjs --emit --factory <factory> --book <v1 Book>`, so the
legacy room is verified beside the new ones.

## v2.8 Keeper (after approval)

One bounded, watched mainnet session with dust, bonded and timelocked
(`KEEPER_MAX_ROUNDS=3`), then paced. House defaults for the public room are in
`config/auction.json` under `publicRoom` (D-v2-12):

| | Value | Basis |
|---|---|---|
| `K` | 12 | rounds per `enqueue` batch |
| `makerBondWei` | 6,000,000,000,000 (0.000006 WETH) | about three rounds of a bidder's gas with the first (cold) reveal, measured on the fork; the rehearsal ran at the earlier 5e12, sized on the mean reveal; arithmetic in `config/auction.json` and the rehearsal log |
| `tipWei` | 0 | while the house keeper runs; a small tip once it is meant to run unattended |

One WETH approval from the maker to the room must cover `K * (makerBond + tip)` (F-v2-5);
the keeper approves `2 * K * (makerBond + tip + house bond)` so the house's own bidder bonds
fit too.

```bash
KEEPER_BOOK=v2 KEEPER_MAX_ROUNDS=3 npx hardhat run scripts/keeper.ts --network base
```

The room comes from `config/deployments.json` and the orders from `config/rounds-v2.json`
(v2.5). Extra variables for v2, beside the v1 ones:

| Variable | Default | What it does |
|---|---|---|
| `KEEPER_K` | `publicRoom.K` (12) | rounds shipped and enqueued per batch, capped by `KEEPER_MAX_ROUNDS` |
| `KEEPER_MAKER_BOND_WEI` | `publicRoom.makerBondWei` | maker bond per round, in WETH |
| `KEEPER_TIP_WEI` | `publicRoom.tipWei` (0) | tip paid to whoever calls `openNext` |
| `KEEPER_TLOCK` | on | `0` opens rounds without a timelock (D-v2-6 says on by default) |
| `KEEPER_TLOCK_MARGIN_S` | `config/drand.json` M | margin M of §4.3; 12 s for the advocated windows, 30 s otherwise |

**`KEEPER_PAUSE_BLOCKS` is also the slack for a late round.** A queued round's drand round is
fixed at `enqueue` (D-v2-13), and a round opened late settles late, which delays the next
one. With a pause of at least the lateness, the next round still opens at its `notBefore`;
with none, lateness carries forward and the keeper falls back to unsealed bids until it is
absorbed. The keeper's state lives in `.keeper-state.v2.json` (and `.v2.dryrun.json` on a fork);
stopping mid-batch leaves the rest of the batch queued with its bonds escrowed, and a re-run
continues it.

## v2.9 Documents (after approval)

`CHANGELOG.md` `[2.0.0]`; README "Future work" rewritten as "Built in v2", with what each
item still does not prove; `docs/design/LLD.md` re-versioned or superseded by `LLD-v2.md`;
`docs/README.md` index updated.

There is still no rollback. A wrong v2 Book means a v3 Book; v2 programs keep resolving on v2.

---

## Rollback

There is none, by design. `GlasshouseBook` has no owner, no admin and no upgrade path -
that is what makes the "nobody can change what `outcome()` returns" claim true. A mistake
means deploying a new Book and pointing new programs at it; existing auctions on the old
Book continue to resolve exactly as they were going to.

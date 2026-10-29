import { network } from "hardhat";
import {
  createPublicClient,
  createWalletClient,
  custom,
  encodeFunctionData,
  encodeAbiParameters,
  formatEther,
  formatUnits,
  getAbiItem,
  getAddress,
  parseEventLogs,
  toHex,
  type Hex,
  type PublicClient,
  type TransactionReceipt,
} from "viem";
import { base } from "viem/chains";
import { randomBytes } from "node:crypto";
import { existsSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

import { basePublicClient, baseTransport, waitForBlock, waitForDrandRound, rpc } from "./lib/chain.ts";
import { acquireLock } from "./lib/state-lock.ts";
import { decrypt, encrypt, timeOfRound } from "../web/lib/tlock.ts";
import { bidsToOpen, openSealedBids, roundSpan, saltFor, scheduleBatch, sealBid, type Committed, type OnChainBid } from "./lib/keeper-v2.ts";

/**
 * THE KEEPER: keeps a live auction on the board.
 *
 *   npx hardhat run scripts/keeper.ts --network base                      # v1 Book (the default)
 *   KEEPER_BOOK=v2 npx hardhat run scripts/keeper.ts --network base       # the v2 public room
 *   DRY_RUN=1 BASE_RPC_URL=http://127.0.0.1:8545 npx hardhat run scripts/keeper.ts --network baseFork
 *
 * TWO BOOKS, ONE ENTRY POINT. `KEEPER_BOOK` picks the Book: `v1` (the default, and exactly
 * the keeper this file has always been, against the v1 Book and config/rounds.json) or `v2`
 * (the public room from config/deployments.json, config/rounds-v2.json, a queue, a maker
 * bond and timelocked bids; docs/design/v2.md §8.1). The default stays v1 until the v2 room
 * is deployed and an operator chooses to switch: a deployments file changing should not
 * silently move a running keeper to another contract. The v2 session is described above
 * `runKeeperV2` below; everything between here and there is the v1 keeper, unchanged.
 *
 * WHY THIS EXISTS. A sealed-bid auction is only legible while it is happening: bids
 * sealing, then opening, then a clearing price resolving. A board showing one settled
 * auction from last Tuesday demonstrates nothing. So this opens a fresh round
 * continuously, and a visitor arriving at any moment finds one accepting bids.
 *
 * IT IS ALSO THE HOUSE BIDDER, and that is disclosed on the page rather than hidden.
 * A second-price auction with ONE bidder clears at the reserve, so a lone visitor would
 * never see the mechanism do the only thing that makes it interesting. The house bids
 * once, at commitIdx 0 -- the FIRST commit of every round, before any visitor can have
 * acted -- so it cannot react to anyone. Bids are sealed, so it could not read a rival's
 * bid even if it wanted to, and it never reveals early.
 *
 * WINDOWS are the `humanDemo` set from config/auction.json (60/60/15), not the advocated
 * 30/30/15. A person needs time for two wallet signatures; 60 blocks is two minutes.
 *
 * EVERY ROUND NEEDS A DISTINCT ORDER, because Aqua.ship and Book.open each reject a hash
 * they have already seen. config/rounds.json is the table of them, built by upstream's own
 * MakerTraitsLib in test/fork/GenerateRounds.t.sol. Nothing is packed here.
 */

const AQUA = "0x1111113CCf1426A8E30e2bfF5E005d929bF6a90a" as const;
const BOOK = "0xc4ea91Fe700918220423ac307C6B1c59650FFbfe" as const;
const ROUTER = "0x5c3baE054e8b4915a13726B397b1AeA864247DBf" as const;
const MAKER = "0xeEbf737F92C8F0d9070f35a7D9BAf416923bEcDf" as const;
const WETH = "0x4200000000000000000000000000000000000006" as const;
const USDC = "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913" as const;

// config/auction.json, "humanDemo": longer windows because people sign with a wallet.
//
// Overridable for unattended runs. Two minutes to commit suits a demo someone is watching,
// but a visitor who arrives at a random moment usually lands between rounds and leaves. A
// longer commit window keeps a round biddable most of the time; a longer reveal window
// gives someone who stepped away time to come back. The Book accepts any positive window.
const COMMIT_BLOCKS = BigInt(process.env.KEEPER_COMMIT_BLOCKS ?? 60);
const REVEAL_BLOCKS = BigInt(process.env.KEEPER_REVEAL_BLOCKS ?? 60);
const EXCLUSIVE_BLOCKS = 15n;
const RESERVE_BPS = 50;
const MAX_BPS = 500;
/**
 * THE BOND, NORMALLY ZERO AND DELIBERATELY SETTABLE.
 *
 * Every round this project has ever opened used bond = 0, which left claimBond,
 * claimForfeit and claimUnrevealed unexercised on any chain and verify-run's BONDS check
 * reading "n/a" rather than passing. It was the last contract surface with no live
 * evidence behind it.
 *
 * Zero stays the default because a bond is a cost to BIDDERS: the Book pulls it from the
 * bidder at commit (GlasshouseBook.sol:172), and a demo that charges strangers to look at
 * it is a demo nobody enters. KEEPER_BOND_WEI opens a bonded round on purpose.
 *
 * THE HOUSE GETS IT BACK, and which function returns it is worth knowing before spending
 * anything. `claimBond` is blocked for a winner who forfeited -- but settle() only sets
 * winnerForfeited when someone ELSE actually filled (`a.filledBy != 0 && != a.best`,
 * line 277), and a keeper round is never filled. So the flag stays false, the clean path
 * applies, and the house reclaims its own bond. If a round ever DID get filled by a
 * rival, the maker would collect it through claimForfeit instead -- and the maker is the
 * same address here, so the money comes home either way.
 *
 * Denominated in tokenIn, which is WETH for these rounds, and pulled by the BOOK rather
 * than by Aqua -- a different spender from the two the pre-flight already approves.
 */
const BOND = BigInt(process.env.KEEPER_BOND_WEI ?? 0);

// Declared depth per round. Deliberately small: several rounds are shippable at once and
// each one advertises this much, so the SUM must stay inside what the maker actually
// holds. Advertising depth we do not have would be the same dishonesty the page spends
// its provenance system avoiding.
const BALANCE_WETH = 400_000_000_000_000n; // 0.0004 WETH
const BALANCE_USDC = 1_000_000n; // 1 USDC, at ~2500 USDC/WETH

// The house bid, drawn from a band well under maxBps so a visitor can always outbid it.
// Disclosed on the page: this is a participant, not a thumb on the scale.
const HOUSE_MIN_BPS = 60;
const HOUSE_MAX_BPS = 200;

const GAS = {
  approve: 100_000n,
  ship: 400_000n,
  open: 300_000n,
  commit: 200_000n,
  reveal: 250_000n,
  settle: 200_000n,
  dock: 200_000n,
  claimBond: 120_000n,
} as const;

// THE FORK AND MAINNET MUST NOT SHARE A STATE FILE.
//
// `nextRound` is a cursor into config/rounds.json, and the fork deliberately runs at
// chainId 8453 with the same Book address as mainnet -- so nothing about the connection
// distinguishes a rehearsal from the real thing. With one shared file, rehearsing round 0
// on a fork advances the cursor to 1, and the next mainnet run silently skips round 0: the
// rehearsal would consume the very round it was rehearsing. DRY_RUN is the only signal
// that separates them, so it picks the file.
//
// v2 keeps its own pair of files for the same reason: its cursor is into a different table
// (config/rounds-v2.json), and it also holds the batch it has queued.
const BOOK_VERSION = process.env.KEEPER_BOOK ?? "v1";
if (BOOK_VERSION !== "v1" && BOOK_VERSION !== "v2") {
  throw new Error(`KEEPER_BOOK must be "v1" or "v2", not "${BOOK_VERSION}"`);
}
const STATE_FILE = new URL(
  `../.keeper-state${BOOK_VERSION === "v2" ? ".v2" : ""}${process.env.DRY_RUN === "1" ? ".dryrun" : ""}.json`,
  import.meta.url,
);
const ROUNDS = JSON.parse(readFileSync(new URL("../config/rounds.json", import.meta.url), "utf8"));
const bookAbi = JSON.parse(
  readFileSync(new URL("../subgraph/abis/GlasshouseBook.json", import.meta.url), "utf8"),
) as any;

const erc20Abi = [
  { type: "function", name: "approve", stateMutability: "nonpayable", inputs: [{ name: "s", type: "address" }, { name: "a", type: "uint256" }], outputs: [{ type: "bool" }] },
  { type: "function", name: "allowance", stateMutability: "view", inputs: [{ name: "o", type: "address" }, { name: "s", type: "address" }], outputs: [{ type: "uint256" }] },
  { type: "function", name: "balanceOf", stateMutability: "view", inputs: [{ name: "a", type: "address" }], outputs: [{ type: "uint256" }] },
] as const;

const orderTuple = {
  type: "tuple",
  components: [
    { name: "maker", type: "address" },
    { name: "traits", type: "uint256" },
    { name: "data", type: "bytes" },
  ],
} as const;

const aquaAbi = [
  { type: "function", name: "ship", stateMutability: "nonpayable", inputs: [{ name: "app", type: "address" }, { name: "strategy", type: "bytes" }, { name: "tokens", type: "address[]" }, { name: "amounts", type: "uint256[]" }], outputs: [{ type: "bytes32" }] },
  { type: "function", name: "dock", stateMutability: "nonpayable", inputs: [{ name: "app", type: "address" }, { name: "strategyHash", type: "bytes32" }, { name: "tokens", type: "address[]" }], outputs: [] },
] as const;

const link = (h: string) => `    https://basescan.org/tx/${h}`;
const houseBid = () => HOUSE_MIN_BPS + Math.floor(Math.random() * (HOUSE_MAX_BPS - HOUSE_MIN_BPS + 1));

/**
 * The keeper's memory, written BEFORE the transaction it describes.
 *
 * A round's salt exists only in this process, and a reveal without it is impossible --
 * the bond would be forfeit and, worse, the round would sit unrevealed on the board
 * looking exactly like the withheld-reveal attack the mechanism exists to punish. So the
 * salt is persisted before the commit is sent, and a restart resumes rather than
 * abandoning.
 */
function loadState() {
  if (!existsSync(STATE_FILE)) return { nextRound: 0, active: [] as any[] };
  return JSON.parse(readFileSync(STATE_FILE, "utf8"));
}
// WRITE TEMP, THEN RENAME. A plain writeFileSync truncates the file before the new
// content lands, so a process killed mid-write (a crash, the machine losing power)
// leaves a half-written, unparseable state file -- and the salt for whatever round was
// active is gone with it. rename(2)/MoveFileEx are each a single filesystem operation on
// both POSIX and Windows, so the file on disk is always either the old, complete state or
// the new, complete state, never something in between. The temp name carries our own PID
// so two keepers (impossible once the lock below is held, but cheap insurance) never
// collide on the scratch file.
const STATE_PATH = fileURLToPath(STATE_FILE);
function saveState(s: any) {
  const tmp = `${STATE_PATH}.tmp-${process.pid}`;
  writeFileSync(tmp, JSON.stringify(s, null, 2));
  renameSync(tmp, STATE_PATH);
}

async function main() {
  // ACQUIRED BEFORE ANYTHING ELSE TOUCHES THE STATE FILE, and before the network
  // connection even opens -- a second keeper against the same file should be refused
  // fast, not after it has already dialed a provider. See scripts/lib/state-lock.ts for
  // why this is safe against two processes starting at once and against a lock left
  // behind by a keeper that crashed.
  const lock = acquireLock(STATE_FILE);
  try {
    if (BOOK_VERSION === "v2") await runKeeperV2();
    else await runKeeper();
  } finally {
    lock.release();
  }
}

async function runKeeper() {
  const conn = await network.create();
  const DRY_RUN = process.env.DRY_RUN === "1";

  if (DRY_RUN) {
    const version = String(await conn.provider.request({ method: "web3_clientVersion" }));
    if (!/anvil|hardhat/i.test(version)) {
      throw new Error(`DRY_RUN=1 but the node reports "${version}". Refusing: this would spend real money.`);
    }
    await conn.provider.request({ method: "anvil_impersonateAccount", params: [MAKER] } as any);
    await conn.provider.request({ method: "anvil_setBalance", params: [MAKER, "0xde0b6b3a7640000"] } as any);
    console.log("\n  *** DRY RUN on a local fork. Nothing here is real money. ***");
  }

  const [nodeAccount] = (await conn.provider.request({ method: "eth_accounts" })) as `0x${string}`[];
  const account = DRY_RUN ? (MAKER as `0x${string}`) : nodeAccount;
  const maker = getAddress(account);
  if (maker !== getAddress(MAKER)) {
    throw new Error(`the keystore account is ${maker}, but every order in config/rounds.json was built for ${MAKER}. The order hash includes the maker, so these rounds are not yours to open.`);
  }

  const pub = basePublicClient();
  const wallet = createWalletClient({ account, chain: base, transport: custom(conn.provider) });
  const send = async (to: `0x${string}`, data: `0x${string}`, gas: bigint, what: string) => {
    const hash = await wallet.sendTransaction({ to, data, gas });
    const r = await rpc(() => pub.waitForTransactionReceipt({ hash }), `receipt for ${what}`);
    if (r.status !== "success") throw new Error(`${what} REVERTED: https://basescan.org/tx/${hash}`);
    return r;
  };

  const head0 = await rpc(() => pub.getBlockNumber(), "head");
  const eth = await rpc(() => pub.getBalance({ address: maker }), "eth");
  const usdc = await rpc(
    () => pub.readContract({ address: USDC, abi: erc20Abi, functionName: "balanceOf", args: [maker], blockNumber: head0 }),
    "usdc",
  );

  console.log("\n  Glasshouse keeper");
  console.log("  ------------------------------------------------------------");
  console.log(`  maker      ${maker}`);
  console.log(`  balance    ${formatEther(eth)} ETH, ${formatUnits(usdc, 6)} USDC`);
  console.log(`  windows    commit ${COMMIT_BLOCKS} / reveal ${REVEAL_BLOCKS} / exclusive ${EXCLUSIVE_BLOCKS} blocks${process.env.KEEPER_COMMIT_BLOCKS || process.env.KEEPER_REVEAL_BLOCKS ? " (overridden)" : " (humanDemo)"}`);
  console.log(`  house bid  ${HOUSE_MIN_BPS}-${HOUSE_MAX_BPS} bps, always commitIdx 0, disclosed on the page`);
  console.log(`  rounds     ${ROUNDS.rounds.length} precomputed`);
  console.log("  ------------------------------------------------------------\n");

  // One approval covers every round: ship moves nothing, and each fill pulls only what it
  // needs. Sized to the declared depth, not to infinity.
  //
  // BOTH TOKENS, not just USDC. `ship` declares depth in the pair, so Aqua needs an
  // allowance for each side; this checked only USDC and the WETH leg was left to whatever
  // the maker happened to have approved previously. When that ran out the first round of a
  // session reverted with custom error 0x879f237b carrying the router and the order hash --
  // which reads like "this strategy was already shipped" and is not that at all. Found on a
  // fork after a fill had consumed the standing WETH allowance; on mainnet it would have hit
  // once, on the first round, and sent the operator hunting for a duplicate.
  for (const [token, label, depth] of [
    [USDC, "USDC", BALANCE_USDC],
    [WETH, "WETH", BALANCE_WETH],
  ] as const) {
    const allowance = await rpc(
      () => pub.readContract({ address: token, abi: erc20Abi, functionName: "allowance", args: [maker, AQUA], blockNumber: head0 }),
      `${label} allowance`,
    );
    if (allowance < depth * 10n) {
      console.log(`  approving ${label} to Aqua`);
      const r = await send(token, encodeFunctionData({ abi: erc20Abi, functionName: "approve", args: [AQUA, depth * 100n] }), GAS.approve, `approve ${label}`);
      console.log(link(r.transactionHash));
    }
  }

  // THE BOND'S SPENDER IS THE BOOK, NOT AQUA. The pre-flight above approves Aqua for the
  // depth it ships; commit() pulls the bond with transferFrom to the BOOK. Different
  // spender, different allowance, and missing it would revert the house's own commit
  // after ship and open had already been paid for.
  if (BOND > 0n) {
    const bookAllowance = await rpc(
      () => pub.readContract({ address: WETH, abi: erc20Abi, functionName: "allowance", args: [maker, BOOK], blockNumber: head0 }),
      "WETH allowance to the Book",
    );
    if (bookAllowance < BOND * 4n) {
      console.log(`  approving WETH to the Book for bonds (${formatEther(BOND)} per round)`);
      const r = await send(WETH, encodeFunctionData({ abi: erc20Abi, functionName: "approve", args: [BOOK, BOND * 20n] }), GAS.approve, "approve WETH to Book");
      console.log(link(r.transactionHash));
    }
    console.log(`  bond       ${formatEther(BOND)} WETH per bidder, reclaimed after settle`);
  }

  const state = loadState();
  // Bounded runs: a rehearsal wants one round, not three hundred, and an operator may
  // want a fixed session rather than something that runs until the table is exhausted.
  const maxRounds = Number(process.env.KEEPER_MAX_ROUNDS ?? ROUNDS.rounds.length);
  const stopAfter = state.nextRound + maxRounds;

  // PACING. Rounds run back to back by default, which is right while you are watching one
  // happen and wrong for the days afterwards: 300 rounds at ~135 blocks each is about 22
  // hours, so an unpaced keeper started on Friday has exhausted the table by Sunday and
  // leaves judges a dead board with no round to watch.
  //
  // KEEPER_PAUSE_BLOCKS spreads them. At ~2 s/block, 600 blocks is a round roughly every
  // 20 minutes and stretches the table across four or five days, with the board never
  // worse than "the last round settled a few minutes ago".
  //
  // Default 0 -- unpaced -- because that is what a rehearsal and a live demo both want, and
  // a pacing default that surprised someone mid-demo would be worse than none.
  const pauseBlocks = BigInt(process.env.KEEPER_PAUSE_BLOCKS ?? 0);
  if (pauseBlocks > 0n) {
    console.log(`  Pacing: ~${pauseBlocks} blocks between rounds (~${Number(pauseBlocks) * 2 / 60} min at 2 s/block).`);
  }
  let stop = false;
  for (const sig of ["SIGINT", "SIGTERM"]) {
    process.on(sig, () => {
      console.log(`\n  ${sig}: finishing the round in flight, then stopping.`);
      stop = true;
    });
  }

  // WHAT ONE ROUND COSTS, so the loop can refuse to start one it cannot finish.
  // Everything except `approve`, which is a one-off across the whole session.
  const ROUND_GAS = GAS.ship + GAS.open + GAS.commit + GAS.reveal + GAS.settle + GAS.dock;

  while (!stop && state.nextRound < ROUNDS.rounds.length && state.nextRound < stopAfter) {
    // STOP BETWEEN ROUNDS, NEVER INSIDE ONE.
    //
    // The balance was read once at startup and never again, so a long session simply ran
    // until a transaction failed for want of gas -- and where it failed decided how bad it
    // was. Dying after `commit` and before `reveal` leaves the house's bid sealed forever
    // on a live round: the board shows an auction nobody can settle, carrying exactly the
    // shape of the withheld-reveal attack this mechanism exists to punish, performed by
    // the house. The keeper's own header calls that the one failure worth engineering
    // against, and then the loop did not check.
    //
    // Checked per round rather than once, because the gas price moves and 227 rounds is
    // long enough for it to matter. The floor is two rounds' worth, so the run stops with
    // a round's margin in hand instead of on the exact wei.
    const gasPrice = await rpc(() => pub.getGasPrice(), "gas price");
    const roundCost = ROUND_GAS * gasPrice;
    const onHand = await rpc(() => pub.getBalance({ address: maker }), "balance before round");
    if (onHand < roundCost * 2n) {
      console.log(
        `\n  STOPPING BEFORE ROUND ${ROUNDS.rounds[state.nextRound].round}: ${formatEther(onHand)} ETH left, ` +
        `and one round costs about ${formatEther(roundCost)} at ${gasPrice} wei.`,
      );
      console.log("  Nothing is half-open: the previous round settled and docked before this check.");
      console.log(`  Top the maker up and re-run; the cursor is saved at ${state.nextRound}.\n`);
      break;
    }

    const spec = ROUNDS.rounds[state.nextRound];
    const order = { maker: MAKER, traits: BigInt(spec.traits), data: spec.data as `0x${string}` };
    const orderHash = spec.orderHash as `0x${string}`;
    console.log("");
    console.log(`  ROUND ${spec.round}  ${orderHash.slice(0, 18)}` + "\u2026");

    // WHAT ALREADY HAPPENED TO THIS ROUND, ASKED BEFORE ANYTHING IS SENT.
    //
    // `nextRound` only advances after settle AND dock, so any interruption -- Ctrl-C, a
    // laptop sleeping, a dropped RPC -- leaves the cursor pointing at a round that is
    // partly done. The loop used to restart such a round from `ship`, which Aqua rejects
    // for a strategy it already holds, and the keeper was then stuck on that round
    // forever. That is the "fork round generation is partly stuck" entry in TODO.md, and
    // it is the reason a long mainnet run could not be left unattended.
    //
    // THE REVERT SELECTOR CANNOT BE USED TO DETECT THIS. 0x879f237b carries the router and
    // the order hash and reads like a duplicate-strategy error, but a430add established it
    // ALSO fires for a missing token allowance -- the two are indistinguishable from the
    // error alone, and that ambiguity already cost this project an afternoon. So progress
    // is recorded in the state file and confirmed against the Book, never inferred from a
    // revert.
    const onChain = (await rpc(
      () => pub.readContract({ address: BOOK, abi: bookAbi, functionName: "auctions", args: [maker, orderHash] }),
      "auction state",
    )) as any;
    const alreadyOpen = BigInt(onChain.commitEnd) !== 0n;
    const resumed = (state.active ?? []).find(
      (a: any) => String(a.orderHash).toLowerCase() === orderHash.toLowerCase(),
    );

    let salt: `0x${string}`;
    let bps: number;
    let commitEnd: bigint;
    let revealEnd: bigint;

    if (alreadyOpen) {
      commitEnd = BigInt(onChain.commitEnd);
      revealEnd = BigInt(onChain.revealEnd);
      console.log(`    RESUMING a round already open on chain (commit to ${commitEnd}, reveal to ${revealEnd})`);

      if (!resumed) {
        // THE SALT IS GONE, so the house can neither commit nor reveal on this round.
        // Saying so out loud matters: an unrevealed commit carries the withheld-reveal
        // shape this mechanism exists to punish, and a keeper that quietly moved on would
        // leave one on the board with no explanation. The round is still driven to settled
        // and docked rather than left open forever.
        console.error("    the salt for this round is not in the state file, so the house bid cannot be revealed.");
        console.error("    driving it to settled and docked anyway rather than leaving it open.");
        salt = ("0x" + "00".repeat(32)) as `0x${string}`;
        bps = 0;
      } else {
        salt = resumed.salt;
        bps = resumed.bps;
      }
    } else {
      // The salt is written down BEFORE the commit that depends on it.
      salt = toHex(randomBytes(32));
      bps = houseBid();
      state.active = [{ round: spec.round, orderHash, salt, bps, shipped: false }];
      saveState(state);

      // --- ship + open ---------------------------------------------------------------
      if (!resumed?.shipped) {
        try {
          await send(
            AQUA,
            encodeFunctionData({ abi: aquaAbi, functionName: "ship", args: [ROUTER, encodeAbiParameters([orderTuple], [order]), [WETH, USDC], [BALANCE_WETH, BALANCE_USDC]] }),
            GAS.ship, "ship",
          );
        } catch (e: any) {
          // SKIP THE ROUND, DO NOT RETRY IT. Whatever the cause -- a strategy Aqua already
          // holds from a run whose state file is gone, or anything else -- retrying is
          // exactly what turned one bad round into a permanently stuck keeper. There are
          // 300 rounds in the table and losing one costs nothing.
          console.error(`    ship failed for round ${spec.round}: ${String(e.message ?? e).slice(0, 120)}`);
          console.error("    SKIPPING this round. A strategy Aqua already holds can never be re-shipped.");
          state.nextRound = spec.round + 1;
          state.active = [];
          saveState(state);
          continue;
        }
        // Recorded BEFORE open, so an interruption in between is recoverable: the next run
        // reads `shipped` and goes straight to open instead of re-shipping.
        state.active = [{ round: spec.round, orderHash, salt, bps, shipped: true }];
        saveState(state);
      }

      const opened = await send(
        BOOK,
        encodeFunctionData({ abi: bookAbi, functionName: "open", args: [orderHash, ROUTER, WETH, COMMIT_BLOCKS, REVEAL_BLOCKS, EXCLUSIVE_BLOCKS, RESERVE_BPS, MAX_BPS, BOND] }),
        GAS.open, "open",
      );
      const ev = parseEventLogs({ abi: bookAbi, eventName: "AuctionOpened", logs: opened.logs })[0] as any;
      if (!ev) throw new Error("open() emitted no AuctionOpened");
      commitEnd = BigInt(ev.args.commitEnd);
      revealEnd = BigInt(ev.args.revealEnd);
      console.log(`    open · commit to ${commitEnd}, reveal to ${revealEnd}`);
      console.log(link(opened.transactionHash));
    }

    // --- the house bid, first commit of the round ------------------------------------
    //
    // Skipped when this round already carries our commit, which is the normal state of a
    // resume. `commitment` reads zero for a bidder the Book has never seen on this round.
    const existingBid = (await rpc(
      () => pub.readContract({ address: BOOK, abi: bookAbi, functionName: "bids", args: [maker, orderHash, maker] }),
      "existing house bid",
    )) as any;
    // `let`, NOT `const`. These describe what is sealed on chain RIGHT NOW, and the commit
    // below changes that. Read once into a const, the reveal step further down still saw
    // the pre-commit value, decided nothing of ours was sealed, skipped the reveal, and
    // let the round settle with NO WINNER -- every round, silently, on a keeper whose
    // whole job is to keep a live bid on the board. Caught by running a fresh round after
    // the resume path worked, which is the case that looked least likely to break.
    let hasCommitted = BigInt(existingBid.commitment) !== 0n;
    const hasRevealed = Boolean(existingBid.revealed);

    if (hasCommitted) {
      console.log(`    house bid already committed${hasRevealed ? " and revealed" : ""}, not re-sending`);
    } else if ((await rpc(() => pub.getBlockNumber(), "head before commit")) > commitEnd) {
      console.error("    the commit window closed before the house could bid on this round.");
    } else {
      const commitment = await rpc(
        () => pub.readContract({ address: BOOK, abi: bookAbi, functionName: "commitmentFor", args: [maker, bps, salt] }),
        "commitmentFor",
      );
      const c = await send(BOOK, encodeFunctionData({ abi: bookAbi, functionName: "commit", args: [maker, orderHash, commitment] }), GAS.commit, "house commit");
      hasCommitted = true;
      console.log("    house bid sealed (commitIdx 0)");
      console.log(link(c.transactionHash));
    }

    // --- reveal ----------------------------------------------------------------------
    const atReveal = await waitForBlock(pub, commitEnd + 1n, `round ${spec.round} commit to close`);
    if (hasRevealed) {
      console.log("    house bid was already revealed before this run, nothing to send");
    } else if (!hasCommitted) {
      console.log("    no house bid sealed on this round, so there is nothing to reveal");
    } else if (atReveal > revealEnd) {
      console.error(`    MISSED the reveal window for round ${spec.round}. Moving on.`);
    } else {
      const r = await send(BOOK, encodeFunctionData({ abi: bookAbi, functionName: "reveal", args: [maker, orderHash, bps, salt] }), GAS.reveal, "house reveal");
      console.log(`    house bid revealed: ${bps} bps`);
      console.log(link(r.transactionHash));
    }

    // --- settle, then dock so the declared depth does not accumulate ------------------
    await waitForBlock(pub, revealEnd + EXCLUSIVE_BLOCKS + 1n, `round ${spec.round} exclusive to elapse`);
    // A resumed round may already be settled, and settle() reverts on a second call.
    const beforeSettle = (await rpc(
      () => pub.readContract({ address: BOOK, abi: bookAbi, functionName: "auctions", args: [maker, orderHash] }),
      "auction state before settle",
    )) as any;
    if (beforeSettle.settled) {
      console.log("    already settled before this run, not re-settling");
    } else {
      const s = await send(BOOK, encodeFunctionData({ abi: bookAbi, functionName: "settle", args: [maker, orderHash] }), GAS.settle, "settle");
      const settled = parseEventLogs({ abi: bookAbi, eventName: "AuctionSettled", logs: s.logs })[0] as any;
      console.log(`    settled · winner ${settled?.args.winner ?? "?"} at ${settled?.args.clearingBps ?? "?"} bps`);
      console.log(link(s.transactionHash));
    }

    // Docking returns the strategy's declared balance to zero. Without it every past
    // round stays fillable forever at the base price, and the depth this maker advertises
    // grows without bound while what it actually holds does not.
    try {
      await send(AQUA, encodeFunctionData({ abi: aquaAbi, functionName: "dock", args: [ROUTER, orderHash, [WETH, USDC]] }), GAS.dock, "dock");
      console.log("    docked");
    } catch (e: any) {
      console.error(`    dock failed (not fatal): ${String(e.message ?? e).slice(0, 90)}`);
    }

    // THE BOND COMES BACK. Left unclaimed it simply sits in the Book forever, which is
    // not a loss the contract intends and not a state worth demonstrating. Non-fatal for
    // the same reason dock is: the round is already settled and correct, and a keeper
    // that aborts a session over a recoverable claim is worse than one that says so.
    if (BOND > 0n && hasCommitted) {
      try {
        const cb = await send(BOOK, encodeFunctionData({ abi: bookAbi, functionName: "claimBond", args: [maker, orderHash] }), GAS.claimBond, "claimBond");
        console.log(`    bond reclaimed (${formatEther(BOND)} WETH)`);
        console.log(link(cb.transactionHash));
      } catch (e: any) {
        console.error(`    claimBond failed (not fatal, the bond is still claimable): ${String(e.message ?? e).slice(0, 90)}`);
      }
    }

    state.nextRound = spec.round + 1;
    state.active = [];
    saveState(state);

    // AFTER the state write, so a keeper killed during the pause resumes at the next round
    // rather than replaying the one it just finished -- open() reverts AlreadyOpened, which
    // would strand the loop. And skipped when stopping, so Ctrl-C does not have to wait out
    // a twenty-minute sleep before the process exits.
    if (pauseBlocks > 0n && !stop && state.nextRound < ROUNDS.rounds.length && state.nextRound < stopAfter) {
      const resumeAt = (await pub.getBlockNumber()) + pauseBlocks;
      await waitForBlock(pub, resumeAt, `the pause before round ${state.nextRound}`);
    }
  }

  console.log(state.nextRound >= ROUNDS.rounds.length
    ? "\n  Out of precomputed rounds. Re-run test/fork/GenerateRounds.t.sol for more.\n"
    : "\n  Stopped.\n");
}

// =====================================================================================
// THE v2 KEEPER (KEEPER_BOOK=v2), docs/design/v2.md §8.1.
// =====================================================================================
//
// A SESSION, in the order it happens:
//
//   1. approve: Aqua for both legs (as v1), and the room for WETH, sized to the batch's
//      maker bonds, tips and house bonds (F-v2-5);
//   2. ship a batch of K orders from config/rounds-v2.json (K from config/auction.json
//      `publicRoom`); each is unfillable until its round opens (F-v2-1, §3.2);
//   3. `enqueue` them in one transaction, `notBefore` spaced by the round span plus
//      KEEPER_PAUSE_BLOCKS, each with the house maker bond, the tip, and a `tlockRound`
//      predicted by §4.3 for an open exactly at `notBefore`;
//   4. per round: `openNext` at `notBefore` (or `settleAndOpenNext` when the previous round
//      settles in the same block), unless someone else already opened it; the house bid,
//      first commit of the round, sealed to the drand round -- or, if that round is already
//      public at commitEnd, NOT sealed (D-v2-13: 160 random bytes and a self-reveal); wait
//      for the beacon; `revealFor` every bid it can decrypt; self-reveal the house bid if
//      nothing opened it; `checkOffer` in the winner's window; `settle`; then dock and claim
//      (`claimBond`, `claimMakerBond`, `claimUnrevealed`).
//
// THE STATE FILE is written before each transaction that depends on it, as in v1: the
// batch's schedule before `enqueue`, the house salt before its commit. A restart resumes
// the batch, reading what already happened from the Book rather than from the file. The
// state-file race noted in TODO.md is not fixed here; scripts/lib/state-lock.ts still
// refuses a second keeper on the same file.
//
// REHEARSAL LEVERS, honoured only with DRY_RUN=1 on a local anvil fork, and refused
// otherwise. They exist so one fork session shows every path §9 step 3 asks for:
//   KEEPER_DRY_RUN_VISITORS=n     n anvil dev accounts bid each round after the house, with
//                                 the same sealing rule, so `revealFor` has others to open;
//   KEEPER_DRY_RUN_DOCK_ROUND=i   the maker docks round i (1-based, this session) inside the
//                                 winner's window, so `checkOffer` emits MakerDefaulted;
//   KEEPER_DRY_RUN_LATE_ROUND=i   round i is opened KEEPER_DRY_RUN_LATE_BLOCKS (default 10)
//                                 blocks after its `notBefore`, so D-v2-13's fallback fires.

const V2_GAS = {
  approve: 100_000n,
  wrap: 100_000n,
  ship: 400_000n,
  enqueueBase: 120_000n,
  enqueuePerRound: 230_000n,
  openNext: 350_000n,
  settleAndOpenNext: 400_000n,
  commit: 250_000n,
  reveal: 200_000n,
  checkOffer: 150_000n,
  settle: 200_000n,
  dock: 200_000n,
  claim: 150_000n,
} as const;

const aquaViewAbi = [
  { type: "function", name: "rawBalances", stateMutability: "view", inputs: [{ name: "maker", type: "address" }, { name: "app", type: "address" }, { name: "strategyHash", type: "bytes32" }, { name: "token", type: "address" }], outputs: [{ name: "balance", type: "uint248" }, { name: "tokensCount", type: "uint8" }] },
] as const;
const wethDepositAbi = [{ type: "function", name: "deposit", stateMutability: "payable", inputs: [], outputs: [] }] as const;
const AQUA_DOCKED = 0xff;
const MAKER_DEFAULT_REASON: Record<number, string> = {
  1: "not shipped or docked",
  2: "declared balance below minOffer",
  3: "wallet balance below minOffer",
  4: "allowance to Aqua below minOffer",
};

type V2Round = {
  round: number; // the table's round number
  session: number; // 1-based position in this session
  orderHash: Hex;
  notBefore?: number;
  tlockRound?: number;
  queueIndex?: number;
  bps?: number;
  salt?: Hex;
  sealed?: boolean;
  done?: boolean;
};
type V2State = { version: 2; book: string; nextRound: number; sessionRounds: number; enqueued: boolean; batch: V2Round[] };

/** A visitor on the fork (KEEPER_DRY_RUN_VISITORS): an anvil dev account with its own salt. */
type Visitor = { name: string; address: Hex; bps: number; bids: Map<string, { salt: Hex; sealed: boolean }> };

async function runKeeperV2() {
  const readJson = (p: string) => JSON.parse(readFileSync(new URL(`../${p}`, import.meta.url), "utf8"));
  const DRY_RUN = process.env.DRY_RUN === "1";
  const env = (k: string) => process.env[k];

  // --- rehearsal levers: fork only -------------------------------------------------------
  const levers = ["KEEPER_DRY_RUN_VISITORS", "KEEPER_DRY_RUN_DOCK_ROUND", "KEEPER_DRY_RUN_LATE_ROUND", "KEEPER_DRY_RUN_LATE_BLOCKS", "KEEPER_V2_BOOK"];
  if (!DRY_RUN) {
    const set = levers.filter((k) => env(k));
    if (set.length) throw new Error(`${set.join(", ")} ${set.length > 1 ? "are" : "is"} for a fork rehearsal (DRY_RUN=1) only. Refusing to start against a live network with ${set.length > 1 ? "them" : "it"} set.`);
  }
  const VISITORS = Number(env("KEEPER_DRY_RUN_VISITORS") ?? 0);
  const DOCK_ROUND = Number(env("KEEPER_DRY_RUN_DOCK_ROUND") ?? 0);
  const LATE_ROUND = Number(env("KEEPER_DRY_RUN_LATE_ROUND") ?? 0);
  const LATE_BLOCKS = Number(env("KEEPER_DRY_RUN_LATE_BLOCKS") ?? 10);
  if (!(VISITORS >= 0 && VISITORS <= 3)) throw new Error("KEEPER_DRY_RUN_VISITORS is 0 to 3");

  // --- where things are ------------------------------------------------------------------
  const DEP = readJson("config/deployments.json").base;
  const AQUA2 = getAddress(DEP.external.aqua) as Hex;
  const WETH2 = getAddress(DEP.external.weth) as Hex;
  const USDC2 = getAddress(DEP.external.usdc) as Hex;
  const ROUTER2 = getAddress(DEP.v2.router) as Hex;
  const MAKER2 = getAddress(DEP.accounts.houseMaker) as Hex;
  const ZERO = "0x0000000000000000000000000000000000000000";
  const recorded = getAddress(DEP.v2.publicRoom);
  // A fork rehearsal deploys its own throwaway room (DEPLOY.md v2.3) and names it here;
  // a live run takes the address from config/deployments.json and nowhere else.
  const ROOM = getAddress(env("KEEPER_V2_BOOK") ?? recorded) as Hex;
  if (ROOM === ZERO) {
    throw new Error("the v2 public room is a zero-address placeholder in config/deployments.json (not deployed). On a fork, set KEEPER_V2_BOOK to the room Ignition deployed.");
  }
  const tablePath = DRY_RUN && existsSync(new URL("../config/rounds-v2.fork.json", import.meta.url)) ? "config/rounds-v2.fork.json" : "config/rounds-v2.json";
  if (!existsSync(new URL(`../${tablePath}`, import.meta.url))) {
    throw new Error(`${tablePath} does not exist. Generate it for this room: ROUNDS_V2_BOOK=${ROOM} forge test --match-test test_GenerateRoundsV2Table (DEPLOY.md v2.3 / v2.5).`);
  }
  const TABLE = readJson(tablePath);
  if (getAddress(TABLE.book) !== ROOM) throw new Error(`${tablePath} was built for the Book ${TABLE.book}, not ${ROOM}. Every order names its Book; these cannot be auctioned here.`);
  if (getAddress(TABLE.maker) !== MAKER2) throw new Error(`${tablePath} was built for the maker ${TABLE.maker}, not ${MAKER2}.`);

  const book2Abi = readJson("subgraph/abis/GlasshouseBookV2.json") as any;
  const AUCTION = readJson("config/auction.json");
  const DRAND = readJson("config/drand.json");
  const HOUSE = AUCTION.publicRoom;

  const W = { commitBlocks: Number(COMMIT_BLOCKS), revealBlocks: Number(REVEAL_BLOCKS), exclusiveBlocks: Number(EXCLUSIVE_BLOCKS) };
  const BLOCK_SECONDS = Number(AUCTION.basis.blockSeconds);
  const advocatedWindows = W.commitBlocks === AUCTION.advocated.commitBlocks && W.revealBlocks === AUCTION.advocated.revealBlocks;
  const TLOCK = env("KEEPER_TLOCK") !== "0" && AUCTION.tlock?.defaultOn !== false;
  const M = Number(env("KEEPER_TLOCK_MARGIN_S") ?? DRAND.margins[advocatedWindows ? "advocated" : "humanDemo"].M);
  if (TLOCK && M + 3 >= W.revealBlocks * BLOCK_SECONDS) {
    throw new Error(`a timelock margin of ${M} s leaves no time to reveal in a ${W.revealBlocks * BLOCK_SECONDS} s reveal window (§4.3)`);
  }
  const MAKER_BOND = BigInt(env("KEEPER_MAKER_BOND_WEI") ?? HOUSE.makerBondWei);
  const TIP = BigInt(env("KEEPER_TIP_WEI") ?? HOUSE.tipWei ?? 0);
  const K = Number(env("KEEPER_K") ?? HOUSE.K);
  const pauseBlocks = Number(env("KEEPER_PAUSE_BLOCKS") ?? 0);
  if (!(K >= 1)) throw new Error(`K must be at least 1, not ${K}`);

  // --- the node ------------------------------------------------------------------------
  const conn = await network.create();
  const request = (method: string, params: unknown[] = []) => conn.provider.request({ method, params } as any) as Promise<any>;
  if (DRY_RUN) {
    const version = String(await request("web3_clientVersion"));
    const chainId = Number(await request("eth_chainId"));
    if (!/anvil|hardhat/i.test(version) || chainId !== 8453) {
      throw new Error(`DRY_RUN=1 but the node reports "${version}" on chain ${chainId}. Refusing: this runs only on a local fork of Base.`);
    }
    if (!/127\.0\.0\.1|localhost/.test(env("BASE_RPC_URL") ?? "")) {
      throw new Error(`DRY_RUN=1 needs BASE_RPC_URL pointed at the local fork too, or reads would come from real Base while writes go to the fork. It is "${env("BASE_RPC_URL") ?? "unset"}".`);
    }
    await request("anvil_impersonateAccount", [MAKER2]);
    await request("anvil_setBalance", [MAKER2, "0xde0b6b3a7640000"]);
    console.log("\n  *** DRY RUN on a local fork. Nothing here is real money. ***");
  }
  const [nodeAccount] = (await request("eth_accounts")) as Hex[];
  const maker = getAddress(DRY_RUN ? MAKER2 : nodeAccount) as Hex;
  if (maker !== MAKER2) throw new Error(`the keystore account is ${maker}, but every order in ${tablePath} was built for ${MAKER2}.`);

  // One-second polling against a local fork, so a wait for notBefore - 1 ends within a
  // block of it rather than within viem's default interval. Public endpoints keep the
  // shared client's sockets.
  const local = /127\.0\.0\.1|localhost/.test(env("BASE_RPC_URL") ?? "");
  const pub: PublicClient = local
    ? (createPublicClient({ chain: base, transport: baseTransport(), pollingInterval: 1_000 }) as PublicClient)
    : basePublicClient();
  const wallet = createWalletClient({ chain: base, transport: custom(conn.provider) });
  const call = (fn: string, args: unknown[] = []) => encodeFunctionData({ abi: book2Abi, functionName: fn, args });
  const send = async (from: Hex, to: Hex, data: Hex, gas: bigint, what: string, value = 0n): Promise<TransactionReceipt> => {
    const hash = await wallet.sendTransaction({ account: from, to, data, gas, value, chain: base });
    const r = await rpc(() => pub.waitForTransactionReceipt({ hash }), `receipt for ${what}`);
    if (r.status !== "success") throw new Error(`${what} REVERTED: https://basescan.org/tx/${hash}`);
    return r;
  };
  /** A write that may legitimately fail (a claim already made, a dock already done):
   *  reported, not fatal, because the round itself is already correct on chain. */
  const trySend = async (from: Hex, to: Hex, data: Hex, gas: bigint, what: string) => {
    try {
      return await send(from, to, data, gas, what);
    } catch (e: any) {
      console.error(`    ${what} failed (not fatal): ${String(e.shortMessage ?? e.message ?? e).split("\n")[0].slice(0, 140)}`);
      return null;
    }
  };
  const head = () => rpc(() => pub.getBlockNumber({ cacheTime: 0 }), "head");
  const auction = (orderHash: Hex) =>
    rpc(() => pub.readContract({ address: ROOM, abi: book2Abi, functionName: "auctions", args: [maker, orderHash] }), "auction") as Promise<any>;
  const bidOf = (orderHash: Hex, bidder: Hex) =>
    rpc(() => pub.readContract({ address: ROOM, abi: book2Abi, functionName: "bids", args: [maker, orderHash, bidder] }), "bid") as Promise<any>;
  const balances = async (orderHash: Hex, token: Hex) =>
    (await rpc(() => pub.readContract({ address: AQUA2, abi: aquaViewAbi, functionName: "rawBalances", args: [maker, ROUTER2, orderHash, token] }), "rawBalances")) as readonly [bigint, number];
  const erc20 = (token: Hex, fn: "balanceOf" | "allowance", args: unknown[]) =>
    rpc(() => pub.readContract({ address: token, abi: erc20Abi, functionName: fn, args } as any), `${fn}`) as Promise<bigint>;
  /** waitForBlock gives up after five minutes; a paced keeper legitimately waits longer. */
  const waitUntil = async (target: bigint, what: string): Promise<bigint> => {
    for (;;) {
      try {
        return await waitForBlock(pub, target, what);
      } catch (e: any) {
        if (!/in time/.test(String(e?.message))) throw e;
        console.log(`  still waiting for ${what} (block ${target})`);
      }
    }
  };
  const ts = (n: bigint) => rpc(() => pub.getBlock({ blockNumber: n }), "block").then((b) => Number(b.timestamp));
  const short = (h: string) => `${h.slice(0, 10)}…`;

  // --- banner ------------------------------------------------------------------------------
  const ethBal = await rpc(() => pub.getBalance({ address: maker }), "eth");
  console.log("\n  Glasshouse keeper v2 (the public room)");
  console.log("  ------------------------------------------------------------");
  console.log(`  room       ${ROOM}${ROOM !== recorded ? "  (KEEPER_V2_BOOK, fork rehearsal)" : ""}`);
  console.log(`  maker      ${maker}, ${formatEther(ethBal)} ETH`);
  console.log(`  table      ${tablePath}, ${TABLE.rounds.length} rounds`);
  console.log(`  windows    commit ${W.commitBlocks} / reveal ${W.revealBlocks} / exclusive ${W.exclusiveBlocks} blocks, pause ${pauseBlocks}`);
  console.log(`  batch      K = ${K}, maker bond ${formatEther(MAKER_BOND)} WETH, tip ${formatEther(TIP)} WETH, house bond ${formatEther(BOND)} WETH`);
  console.log(`  timelock   ${TLOCK ? `drand quicknet, M = ${M} s (${advocatedWindows ? "advocated" : "humanDemo"})` : "OFF (KEEPER_TLOCK=0): plain commit-reveal"}`);
  console.log(`  house bid  ${HOUSE_MIN_BPS}-${HOUSE_MAX_BPS} bps, always commitIdx 0, disclosed on the page`);
  if (DRY_RUN && (VISITORS || DOCK_ROUND || LATE_ROUND)) {
    console.log(`  rehearsal  ${VISITORS} visitor bidder(s)${DOCK_ROUND ? `; maker docks round ${DOCK_ROUND} inside the window` : ""}${LATE_ROUND ? `; round ${LATE_ROUND} opened ${LATE_BLOCKS} blocks late` : ""}`);
  }
  console.log("  ------------------------------------------------------------\n");

  // --- state -------------------------------------------------------------------------------
  const loadV2 = (): V2State => {
    if (!existsSync(STATE_FILE)) return { version: 2, book: ROOM, nextRound: 0, sessionRounds: 0, enqueued: false, batch: [] };
    const s = JSON.parse(readFileSync(STATE_FILE, "utf8"));
    if (s.version !== 2 || getAddress(s.book) !== ROOM) {
      throw new Error(`${STATE_PATH} belongs to ${s.book ?? "another keeper"}, not ${ROOM}. Move it aside; it may hold house salts.`);
    }
    return s;
  };
  const state = loadV2();
  state.sessionRounds = 0;
  const save = () => saveState(state);
  const maxRounds = Number(env("KEEPER_MAX_ROUNDS") ?? TABLE.rounds.length);

  let stop = false;
  for (const sig of ["SIGINT", "SIGTERM"]) {
    process.on(sig, () => {
      console.log(`\n  ${sig}: finishing the round in flight, then stopping. Queued rounds stay queued.`);
      stop = true;
    });
  }

  // --- visitors (fork only) ------------------------------------------------------------------
  const visitors: Visitor[] = [];
  if (DRY_RUN && VISITORS > 0) {
    const accounts = (await request("eth_accounts")) as Hex[];
    const bidsBps = [400, 250, 320];
    for (let i = 0; i < VISITORS; i++) {
      const v: Visitor = { name: String.fromCharCode(65 + i), address: getAddress(accounts[i + 1]) as Hex, bps: bidsBps[i], bids: new Map() };
      await send(v.address, WETH2, encodeFunctionData({ abi: wethDepositAbi, functionName: "deposit" }), V2_GAS.wrap, `visitor ${v.name}: wrap`, 10n ** 16n);
      await send(v.address, WETH2, encodeFunctionData({ abi: erc20Abi, functionName: "approve", args: [ROOM, 10n ** 16n] }), V2_GAS.approve, `visitor ${v.name}: approve`);
      visitors.push(v);
      console.log(`  visitor ${v.name} ${v.address} bids ${v.bps} bps every round (anvil dev account)`);
    }
  }

  // --- approvals and balances ----------------------------------------------------------------
  // Aqua, both legs, exactly as the v1 keeper does and for the same reason.
  for (const [token, label, depth] of [[USDC2, "USDC", BALANCE_USDC], [WETH2, "WETH", BALANCE_WETH]] as const) {
    if ((await erc20(token, "allowance", [maker, AQUA2])) < depth * BigInt(K) * 2n) {
      const r = await send(maker, token, encodeFunctionData({ abi: erc20Abi, functionName: "approve", args: [AQUA2, depth * BigInt(K) * 10n] }), V2_GAS.approve, `approve ${label} to Aqua`);
      console.log(`  approved ${label} to Aqua`);
      console.log(link(r.transactionHash));
    }
  }
  // F-v2-5: the maker bond, the tip and the house's own bidder bond all leave the maker's
  // WETH through the ROOM, so one allowance must cover a whole batch of them.
  const perRoundWeth = MAKER_BOND + TIP + BOND;
  const batchWeth = perRoundWeth * BigInt(K);
  if (batchWeth > 0n && (await erc20(WETH2, "allowance", [maker, ROOM])) < batchWeth) {
    const r = await send(maker, WETH2, encodeFunctionData({ abi: erc20Abi, functionName: "approve", args: [ROOM, batchWeth * 2n] }), V2_GAS.approve, "approve WETH to the room");
    console.log(`  approved WETH to the room for ${formatEther(batchWeth * 2n)} (two batches of maker bond + tip + house bond)`);
    console.log(link(r.transactionHash));
  }
  const needWeth = batchWeth + BALANCE_WETH;
  let wethHeld = await erc20(WETH2, "balanceOf", [maker]);
  if (wethHeld < needWeth) {
    if (!DRY_RUN) throw new Error(`the maker holds ${formatEther(wethHeld)} WETH and one batch needs ${formatEther(needWeth)} (bonds, tips and the declared depth). Wrap more first: scripts/wrap-weth.ts.`);
    await send(maker, WETH2, encodeFunctionData({ abi: wethDepositAbi, functionName: "deposit" }), V2_GAS.wrap, "fork: maker wraps WETH", needWeth * 2n - wethHeld);
    wethHeld = await erc20(WETH2, "balanceOf", [maker]);
    console.log(`  fork: maker wrapped WETH, now ${formatEther(wethHeld)}`);
  }
  // The offer check reads the maker's USDC wallet against minOffer (§3.1): holding less than
  // one round's declared depth would make the house its own defaulter.
  const usdcHeld = await erc20(USDC2, "balanceOf", [maker]);
  if (usdcHeld < BALANCE_USDC) {
    if (!DRY_RUN) throw new Error(`the maker holds ${formatUnits(usdcHeld, 6)} USDC; each round promises minOffer ${formatUnits(BALANCE_USDC, 6)}. checkOffer would flag the house itself.`);
    await request("anvil_dealERC20", [maker, USDC2, toHex(BALANCE_USDC * 10n)]);
    console.log(`  fork: maker dealt ${formatUnits(BALANCE_USDC * 10n, 6)} USDC (anvil_dealERC20)`);
  }

  const ROUND_GAS = V2_GAS.ship + V2_GAS.enqueuePerRound + V2_GAS.settleAndOpenNext + V2_GAS.commit + 3n * V2_GAS.reveal + V2_GAS.checkOffer + V2_GAS.dock + 3n * V2_GAS.claim;

  // --- one batch: ship, schedule, enqueue -------------------------------------------------------
  async function planBatch(previous: { revealEnd: bigint } | null): Promise<boolean> {
    const remaining = Math.min(maxRounds - state.sessionRounds, TABLE.rounds.length - state.nextRound);
    if (remaining <= 0) return false;
    const count = Math.min(K, remaining);

    // A queue this keeper does not know about would open BEFORE the new batch, in the
    // maker's order (§3.2). Refuse rather than guess: the maker withdraws or runs them out.
    const [qLen, qHead] = await Promise.all([
      rpc(() => pub.readContract({ address: ROOM, abi: book2Abi, functionName: "queueLength", args: [maker] }), "queueLength") as Promise<bigint>,
      rpc(() => pub.readContract({ address: ROOM, abi: book2Abi, functionName: "queueHead", args: [maker] }), "queueHead") as Promise<bigint>,
    ]);
    if (qHead < qLen) {
      throw new Error(`the room already holds ${qLen - qHead} unopened queued round(s) for ${maker} that this state file does not know. They would open first. withdrawQueued them, or restore the state file that queued them.`);
    }

    console.log(`  BATCH: shipping ${count} orders from table round ${state.nextRound}`);
    const shipped: V2Round[] = [];
    while (shipped.length < count && state.nextRound < TABLE.rounds.length) {
      const spec = TABLE.rounds[state.nextRound];
      const orderHash = spec.orderHash as Hex;
      state.nextRound += 1;
      const [, tokensCount] = await balances(orderHash, USDC2);
      const opened = BigInt((await auction(orderHash)).commitEnd) !== 0n;
      if (opened || tokensCount === AQUA_DOCKED) {
        console.log(`    round ${spec.round} ${short(orderHash)} was already ${opened ? "opened" : "docked"} by an earlier run; skipping it`);
        continue;
      }
      if (tokensCount === 0) {
        const order = { maker, traits: BigInt(spec.traits), data: spec.data as Hex };
        const r = await trySend(maker, AQUA2, encodeFunctionData({ abi: aquaAbi, functionName: "ship", args: [ROUTER2, encodeAbiParameters([orderTuple], [order]), [WETH2, USDC2], [BALANCE_WETH, BALANCE_USDC]] }), V2_GAS.ship, `ship round ${spec.round}`);
        if (!r) {
          console.error(`    SKIPPING round ${spec.round}: a strategy Aqua will not take can never be re-shipped.`);
          continue;
        }
        console.log(`    shipped round ${spec.round} ${short(orderHash)}`);
      } else {
        console.log(`    round ${spec.round} ${short(orderHash)} already shipped (an interrupted run), using it`);
      }
      shipped.push({ round: spec.round, session: 0, orderHash });
      state.batch = shipped;
      state.enqueued = false;
      save();
    }
    if (!shipped.length) return false;

    // The schedule. The first round opens a few blocks out, or when the previous queued
    // round can settle, whichever is later; §4.3 turns each notBefore into a drand round.
    const now = await rpc(() => pub.getBlock(), "block");
    const earliest = Number(now.number) + 3;
    const afterPrevious = previous ? Number(previous.revealEnd) + W.exclusiveBlocks + 1 + pauseBlocks : 0;
    const slots = scheduleBatch({
      ref: { number: now.number, timestamp: now.timestamp },
      firstNotBefore: Math.max(earliest, afterPrevious),
      count: shipped.length,
      windows: W,
      pauseBlocks,
      marginSeconds: TLOCK ? M : 3,
      blockSeconds: BLOCK_SECONDS,
    });
    shipped.forEach((r, i) => {
      r.notBefore = slots[i].notBefore;
      r.tlockRound = TLOCK ? slots[i].tlockRound : 0;
    });
    save(); // the schedule is on disk before the enqueue that commits to it

    const queued = shipped.map((r) => ({
      orderHash: r.orderHash,
      notBefore: r.notBefore!,
      tip: TIP,
      params: {
        router: ROUTER2, commitBlocks: W.commitBlocks, revealBlocks: W.revealBlocks, tokenIn: WETH2,
        exclusiveBlocks: W.exclusiveBlocks, reserveBps: RESERVE_BPS, maxBps: MAX_BPS, bond: BOND,
        makerBond: MAKER_BOND, offerToken: USDC2, tlockRound: BigInt(r.tlockRound!), minOffer: BALANCE_USDC,
      },
    }));
    const rcpt = await send(maker, ROOM, call("enqueue", [queued, []]), V2_GAS.enqueueBase + V2_GAS.enqueuePerRound * BigInt(queued.length), `enqueue ${queued.length}`);
    const ev = parseEventLogs({ abi: book2Abi, eventName: "RoundsEnqueued", logs: rcpt.logs })[0] as any;
    const fromIndex = Number(ev.args.fromIndex);
    shipped.forEach((r, i) => (r.queueIndex = fromIndex + i));
    state.enqueued = true;
    save();
    console.log(`  enqueued ${queued.length} rounds at queue index ${fromIndex}, block ${rcpt.blockNumber}`);
    console.log(link(rcpt.transactionHash));
    for (const r of shipped) {
      const tl = r.tlockRound ? `, drand round ${r.tlockRound} (published ${timeOfRound(r.tlockRound)})` : "";
      console.log(`    round ${r.round}: notBefore ${r.notBefore}${tl}`);
    }
    return true;
  }

  // --- one round ------------------------------------------------------------------------------
  type Open = { commitEnd: bigint; revealEnd: bigint; openBlock: bigint; tlockRound: number; makerBond: bigint };

  async function openRound(r: V2Round, prev: V2Round | null, prevOpen: Open | null): Promise<Open> {
    let a = await auction(r.orderHash);
    if (BigInt(a.commitEnd) === 0n) {
      const late = DRY_RUN && LATE_ROUND === r.session ? LATE_BLOCKS : 0;
      // Not before notBefore, and not before the previous queued round can settle: a late
      // round settles late, and openNext reverts PreviousRoundOpen until it has.
      const settleable = prev && prevOpen ? prevOpen.revealEnd + BigInt(W.exclusiveBlocks) + 1n : 0n;
      const planned = BigInt(r.notBefore! + late);
      const due = planned > settleable ? planned : settleable;
      if (due > planned) console.log(`    the previous round settles at block ${settleable}, after notBefore; opening then`);
      if (late) console.log(`    REHEARSAL: opening ${late} blocks after notBefore ${r.notBefore}, on purpose (D-v2-13)`);
      // Sent at due - 1 so it lands IN block `due`: the margin the schedule promised is
      // spent at two seconds a block from notBefore on.
      await waitUntil(due - 1n, `round ${r.round} to be due`);
      a = await auction(r.orderHash);
      if (BigInt(a.commitEnd) === 0n) {
        const prevA = prev ? await auction(prev.orderHash) : null;
        const settleBoth = prevA && !prevA.settled;
        const fn = settleBoth ? "settleAndOpenNext" : "openNext";
        const args = settleBoth ? [maker, prev!.orderHash] : [maker];
        let rcpt: TransactionReceipt | null = null;
        try {
          rcpt = await send(maker, ROOM, call(fn, args), settleBoth ? V2_GAS.settleAndOpenNext : V2_GAS.openNext, fn);
        } catch (e) {
          // Someone else may have opened it (openNext is permissionless and tipped).
          a = await auction(r.orderHash);
          if (BigInt(a.commitEnd) === 0n) throw e;
          console.log("    opened by someone else while the keeper was sending; carrying on");
        }
        if (rcpt) {
          const settled = parseEventLogs({ abi: book2Abi, eventName: "AuctionSettled", logs: rcpt.logs })[0] as any;
          if (settled) logSettled(prev!, settled.args);
          const op = parseEventLogs({ abi: book2Abi, eventName: "AuctionOpened", logs: rcpt.logs })[0] as any;
          if (!op || op.args.orderHash.toLowerCase() !== r.orderHash.toLowerCase()) {
            throw new Error(`${fn} opened ${op?.args.orderHash ?? "nothing"}, not round ${r.round} ${r.orderHash}: the queue is not in the order this keeper enqueued.`);
          }
          console.log(`    ${fn} -> opened in block ${rcpt.blockNumber} (notBefore ${r.notBefore}${rcpt.blockNumber > BigInt(r.notBefore!) ? `, ${rcpt.blockNumber - BigInt(r.notBefore!)} late` : ", on time"})`);
          console.log(link(rcpt.transactionHash));
          a = await auction(r.orderHash);
        }
      } else {
        console.log("    already opened by someone else (openNext is permissionless)");
      }
    } else {
      console.log(`    RESUMING: already open on chain (commit to ${a.commitEnd})`);
    }
    const commitEnd = BigInt(a.commitEnd);
    return { commitEnd, revealEnd: BigInt(a.revealEnd), openBlock: commitEnd - BigInt(W.commitBlocks), tlockRound: Number(a.tlockRound), makerBond: BigInt(a.makerBond) };
  }

  function logSettled(r: V2Round, args: any) {
    const winner = args.winner === ZERO ? "none" : args.winner;
    console.log(`    round ${r.round} settled: winner ${winner} at ${args.clearingBps} bps, winnerForfeited ${args.winnerForfeited}, makerDefaulted ${args.makerDefaulted}`);
  }

  /** The ciphertext for one bid, with D-v2-13 applied and said out loud. */
  async function seal(who: string, o: Open, salt: Hex) {
    if (o.tlockRound === 0) return { ciphertext: "0x" as Hex, sealed: false };
    const ref = { number: o.openBlock, timestamp: await ts(o.openBlock) };
    const s = sealBid({ tlockRound: o.tlockRound, commitEnd: o.commitEnd, ref, salt, encrypt, randomBytes: (n) => new Uint8Array(randomBytes(n)), blockSeconds: BLOCK_SECONDS });
    const v = s.staleness;
    if (s.sealed) {
      console.log(`    ${who}: sealed to drand round ${o.tlockRound}, published ${v.margin} s after commitEnd (timestamp ${v.commitEndAt})`);
    } else {
      console.log(`    D-v2-13 FALLBACK (${who}): drand round ${o.tlockRound} is published at ${v.publishedAt}, ${-v.margin} s ${v.margin === 0 ? "exactly at" : "before"} commitEnd (${v.commitEndAt}).`);
      console.log(`      NOT sealing: anyone could read it while commits are open. Committing 160 random bytes instead; ${who} reveals its own bid.`);
    }
    return { ciphertext: toHex(s.ciphertext), sealed: s.sealed };
  }

  async function houseCommit(r: V2Round, o: Open) {
    const existing = await bidOf(r.orderHash, maker);
    if (BigInt(existing.commitment) !== 0n) {
      console.log("    house bid already committed, not re-sending");
      return;
    }
    if ((await head()) >= o.commitEnd) {
      console.error("    the commit window closed before the house could bid on this round.");
      return;
    }
    if (r.salt === undefined) {
      r.bps = houseBid();
      r.salt = saltFor(r.bps, new Uint8Array(randomBytes(29)));
    }
    const { ciphertext, sealed } = await seal("house", o, r.salt);
    r.sealed = sealed;
    save(); // the salt is on disk BEFORE the commit that depends on it
    const commitment = await rpc(() => pub.readContract({ address: ROOM, abi: book2Abi, functionName: "commitmentFor", args: [maker, r.bps, r.salt] }), "commitmentFor") as Hex;
    const c = await send(maker, ROOM, call("commit", [maker, r.orderHash, commitment, ciphertext, []]), V2_GAS.commit, "house commit");
    const ev = parseEventLogs({ abi: book2Abi, eventName: "BidCommitted", logs: c.logs })[0] as any;
    console.log(`    house bid committed (commitIdx ${ev?.args.commitIdx}, ${ciphertext === "0x" ? "no timelock" : sealed ? "160 B sealed" : "160 random bytes"})`);
    console.log(link(c.transactionHash));
  }

  async function visitorsCommit(r: V2Round, o: Open) {
    for (const v of visitors) {
      if ((await head()) >= o.commitEnd) break;
      const salt = saltFor(v.bps, new Uint8Array(randomBytes(29)));
      const { ciphertext, sealed } = await seal(`visitor ${v.name}`, o, salt);
      const commitment = await rpc(() => pub.readContract({ address: ROOM, abi: book2Abi, functionName: "commitmentFor", args: [v.address, v.bps, salt] }), "commitmentFor") as Hex;
      await send(v.address, ROOM, call("commit", [maker, r.orderHash, commitment, ciphertext, []]), V2_GAS.commit, `visitor ${v.name} commit`);
      v.bids.set(r.orderHash, { salt, sealed });
      console.log(`    visitor ${v.name} committed`);
    }
  }

  /** §4.8: wait for the beacon, open every bid that opens, `revealFor` each. */
  async function revealAll(r: V2Round, o: Open) {
    await waitUntil(o.commitEnd + 1n, `round ${r.round} commit to close`);
    const T = await ts(o.commitEnd);
    console.log(`    commit closed: timestamp(commitEnd) = ${T}`);
    if (o.tlockRound !== 0) {
      const logs = parseEventLogs({
        abi: book2Abi, eventName: "BidCommitted",
        logs: await rpc(() => pub.getLogs({
          address: ROOM, event: getAbiItem({ abi: book2Abi, name: "BidCommitted" }) as any,
          args: { maker, orderHash: r.orderHash }, fromBlock: o.openBlock, toBlock: o.commitEnd,
        }), "BidCommitted logs"),
      }) as any[];
      const committed: Committed[] = logs.map((l) => ({ bidder: getAddress(l.args.bidder) as Hex, commitIdx: Number(l.args.commitIdx), ciphertext: l.args.ciphertext }));
      const onChain = new Map<string, OnChainBid>();
      for (const c of committed) {
        const b = await bidOf(r.orderHash, c.bidder);
        onChain.set(c.bidder.toLowerCase(), { commitment: b.commitment, revealed: b.revealed });
      }
      const toOpen = bidsToOpen(committed, onChain);
      console.log(`    ${committed.length} BidCommitted log(s); ${toOpen.length} to open with drand round ${o.tlockRound}`);
      if (toOpen.length) {
        // Leave the last few blocks of the reveal window for self-reveals.
        const blocksLeft = Number(o.revealEnd - (await head())) - 6;
        const started = Date.now();
        let signature: Uint8Array | null = null;
        try {
          signature = await waitForDrandRound(o.tlockRound, { deadline: Date.now() + Math.max(0, blocksLeft) * BLOCK_SECONDS * 1000 });
          console.log(`    drand round ${o.tlockRound} fetched and verified against the pinned key after ${((Date.now() - started) / 1000).toFixed(0)} s`);
        } catch (e: any) {
          console.error(`    drand round ${o.tlockRound} unavailable before the reveal deadline (${e?.message ?? e}). Every bidder must self-reveal (§4.2).`);
        }
        if (signature) {
          const a = await auction(r.orderHash);
          const { opened, skipped } = openSealedBids({ signature, bids: toOpen, onChain, reserveBps: Number(a.reserveBps), maxBps: Number(a.maxBps), decrypt });
          for (const s of skipped) console.log(`    could not open ${s.bidder}: ${s.reason}. That bidder must self-reveal, or forfeits.`);
          for (const b of opened) {
            if ((await head()) >= o.revealEnd) break;
            const rc = await trySend(maker, ROOM, call("revealFor", [maker, r.orderHash, b.bidder, b.bps, b.salt]), V2_GAS.reveal, `revealFor ${b.bidder}`);
            if (rc) console.log(`    revealFor ${b.bidder === maker ? "house" : b.bidder}: decrypted ${b.bps} bps (block ${rc.blockNumber})`);
          }
        }
      }
    }

    // The house always reveals: the keeper kept the salt, and nothing about drand being
    // late or the round being stale excuses a sealed house bid left on the board.
    const mine = await bidOf(r.orderHash, maker);
    if (BigInt(mine.commitment) !== 0n && !mine.revealed) {
      if (!r.salt || r.bps === undefined) {
        console.error("    the house salt is not in the state file; its bid cannot be revealed.");
      } else if ((await head()) >= o.revealEnd) {
        console.error(`    MISSED the reveal window for round ${r.round}.`);
      } else {
        const why = r.sealed === false ? "D-v2-13 fallback, nothing to decrypt" : "the timelock did not open it";
        const rc = await send(maker, ROOM, call("reveal", [maker, r.orderHash, r.bps, r.salt]), V2_GAS.reveal, "house reveal");
        console.log(`    house self-revealed ${r.bps} bps (${why}) in block ${rc.blockNumber}`);
      }
    }
    for (const v of visitors) {
      const mineV = v.bids.get(r.orderHash);
      if (!mineV) continue;
      const b = await bidOf(r.orderHash, v.address);
      if (b.revealed || (await head()) >= o.revealEnd) continue;
      await send(v.address, ROOM, call("reveal", [maker, r.orderHash, v.bps, mineV.salt]), V2_GAS.reveal, `visitor ${v.name} reveal`);
      console.log(`    visitor ${v.name} self-revealed ${v.bps} bps${mineV.sealed ? "" : " (its bid was not sealed: D-v2-13)"}`);
    }
  }

  /** In the winner's window: the rehearsal dock, then the house's own offer check (§4.8). */
  async function offerCheck(r: V2Round, o: Open) {
    await waitUntil(o.revealEnd + 1n, `round ${r.round} reveal to close`);
    const out = (await rpc(() => pub.readContract({ address: ROOM, abi: book2Abi, functionName: "outcome", args: [maker, r.orderHash] }), "outcome")) as any;
    console.log(`    outcome: winner ${out.winner === ZERO ? "none" : out.winner} at ${out.clearingBps} bps, exclusive until block ${out.exclusiveUntil}`);
    if (DRY_RUN && DOCK_ROUND === r.session) {
      const d = await send(maker, AQUA2, encodeFunctionData({ abi: aquaAbi, functionName: "dock", args: [ROUTER2, r.orderHash, [WETH2, USDC2]] }), V2_GAS.dock, "rehearsal dock");
      console.log(`    REHEARSAL: the maker docks INSIDE the winner's window (block ${d.blockNumber})`);
    }
    const a = await auction(r.orderHash);
    if (o.makerBond === 0n || a.best === ZERO || a.filledBy !== ZERO) {
      console.log(`    checkOffer not applicable (${o.makerBond === 0n ? "no maker bond" : a.best === ZERO ? "no winner" : "already filled"})`);
      return;
    }
    if ((await head()) >= o.revealEnd + BigInt(W.exclusiveBlocks)) {
      console.error("    the winner's window closed before the offer check could run.");
      return;
    }
    const rc = await trySend(maker, ROOM, call("checkOffer", [maker, r.orderHash]), V2_GAS.checkOffer, "checkOffer");
    if (!rc) return;
    const ev = parseEventLogs({ abi: book2Abi, eventName: "MakerDefaulted", logs: rc.logs })[0] as any;
    if (ev) {
      console.log(`    MakerDefaulted: reason ${ev.args.reason} (${MAKER_DEFAULT_REASON[Number(ev.args.reason)] ?? "?"}), observed ${ev.args.observed}, required ${ev.args.required}`);
    } else {
      console.log("    checkOffer passed: the offer was shipped, declared, funded and approved");
    }
    console.log(link(rc.transactionHash));
  }

  async function settleAlone(r: V2Round, o: Open) {
    await waitUntil(o.revealEnd + BigInt(W.exclusiveBlocks), `round ${r.round} exclusive window to elapse`);
    const a = await auction(r.orderHash);
    if (a.settled) {
      console.log("    already settled (settle is permissionless)");
      return;
    }
    const rc = await send(maker, ROOM, call("settle", [maker, r.orderHash]), V2_GAS.settle, "settle");
    const ev = parseEventLogs({ abi: book2Abi, eventName: "AuctionSettled", logs: rc.logs })[0] as any;
    logSettled(r, ev.args);
    console.log(link(rc.transactionHash));
  }

  /** After settle: dock, then every claim this keeper (or a fork visitor) is owed. */
  async function finish(r: V2Round) {
    const a = await auction(r.orderHash);
    if (!a.settled) {
      console.log(`    round ${r.round} is not settled yet; housekeeping waits`);
      return;
    }
    console.log(`    housekeeping for round ${r.round}:`);
    const [, tokensCount] = await balances(r.orderHash, USDC2);
    if (tokensCount !== AQUA_DOCKED && tokensCount !== 0) {
      if (await trySend(maker, AQUA2, encodeFunctionData({ abi: aquaAbi, functionName: "dock", args: [ROUTER2, r.orderHash, [WETH2, USDC2]] }), V2_GAS.dock, "dock")) console.log("      docked");
    } else {
      console.log("      already docked");
    }
    const mine = await bidOf(r.orderHash, maker);
    if (BigInt(a.bond) > 0n && mine.revealed && !mine.bondClaimed && !(a.winnerForfeited && a.best === maker)) {
      if (await trySend(maker, ROOM, call("claimBond", [maker, r.orderHash]), V2_GAS.claim, "claimBond")) console.log(`      claimBond: house bond back (${formatEther(BigInt(a.bond))} WETH)`);
    }
    for (const v of visitors) {
      const b = await bidOf(r.orderHash, v.address);
      if (BigInt(a.bond) > 0n && b.revealed && !b.bondClaimed) {
        if (await trySend(v.address, ROOM, call("claimBond", [maker, r.orderHash]), V2_GAS.claim, `visitor ${v.name} claimBond`)) console.log(`      claimBond: visitor ${v.name} (${formatEther(BigInt(a.bond))} WETH)`);
      }
    }
    // Silence still forfeits (v1's rule), but the bond is burned rather than paid to the
    // maker, or paid to the winner if the maker defaulted (D-v2-3). Anyone may call it;
    // the keeper sends it from the maker only because that account already has gas.
    if (BigInt(a.bond) > 0n) {
      const logs = parseEventLogs({
        abi: book2Abi, eventName: "BidCommitted",
        logs: await rpc(() => pub.getLogs({ address: ROOM, event: getAbiItem({ abi: book2Abi, name: "BidCommitted" }) as any, args: { maker, orderHash: r.orderHash }, fromBlock: BigInt(a.commitEnd) - BigInt(W.commitBlocks), toBlock: BigInt(a.commitEnd) }), "BidCommitted logs"),
      }) as any[];
      for (const l of logs) {
        const b = await bidOf(r.orderHash, l.args.bidder);
        if (b.revealed || b.bondClaimed) continue;
        if (await trySend(maker, ROOM, call("claimUnrevealed", [maker, r.orderHash, l.args.bidder]), V2_GAS.claim, "claimUnrevealed")) {
          console.log(`      claimUnrevealed: ${l.args.bidder} never revealed; bond ${a.makerDefaulted ? "to the winner (maker defaulted)" : "burned"}`);
        }
      }
    }
    if (BigInt(a.makerBond) > 0n && !a.makerBondClaimed) {
      const to = a.makerDefaulted ? getAddress(a.best) : maker;
      const v = visitors.find((x) => x.address === to);
      if (to === maker) {
        const rc = await trySend(maker, ROOM, call("claimMakerBond", [maker, r.orderHash]), V2_GAS.claim, "claimMakerBond");
        if (rc) {
          const ev = parseEventLogs({ abi: book2Abi, eventName: "MakerBondClaimed", logs: rc.logs })[0] as any;
          console.log(`      claimMakerBond: ${formatEther(ev.args.amount)} WETH to ${ev.args.to === maker ? "the maker" : ev.args.to}, slashed ${ev.args.slashed}`);
        }
      } else if (v) {
        const rc = await trySend(v.address, ROOM, call("claimMakerBond", [maker, r.orderHash]), V2_GAS.claim, `visitor ${v.name} claimMakerBond`);
        if (rc) {
          const ev = parseEventLogs({ abi: book2Abi, eventName: "MakerBondClaimed", logs: rc.logs })[0] as any;
          console.log(`      claimMakerBond by the winner, visitor ${v.name}: ${formatEther(ev.args.amount)} WETH, slashed ${ev.args.slashed}`);
        }
      } else {
        console.log(`      the maker defaulted: its bond (${formatEther(BigInt(a.makerBond))} WETH) is the winner's, ${to}, to claim`);
      }
    }
    r.done = true;
    save();
  }

  // --- the session loop -------------------------------------------------------------------------
  let prevRound: V2Round | null = null;
  let prevOpen: Open | null = null;
  const resuming = state.batch.length > 0 && state.batch.some((r) => !r.done);
  if (resuming && !state.enqueued) {
    console.log("  an earlier run shipped a batch but did not record its enqueue; re-planning it");
    state.nextRound -= state.batch.length; // planBatch re-reads them and reuses the shipped ones
    state.batch = [];
  } else if (resuming) {
    console.log(`  RESUMING a batch of ${state.batch.length} (${state.batch.filter((r) => r.done).length} done)`);
  }

  while (!stop) {
    if (!state.batch.length || state.batch.every((r) => r.done)) {
      if (state.sessionRounds >= maxRounds) break;
      state.batch = [];
      if (!(await planBatch(prevOpen))) break;
    }
    const batch = state.batch;
    for (let i = 0; i < batch.length && !stop; i++) {
      const r = batch[i];
      if (r.done) {
        prevRound = r;
        continue;
      }
      state.sessionRounds += 1;
      r.session = state.sessionRounds;

      const gasPrice = await rpc(() => pub.getGasPrice(), "gas price");
      const onHand = await rpc(() => pub.getBalance({ address: maker }), "balance");
      if (onHand < ROUND_GAS * gasPrice * 2n) {
        console.log(`\n  STOPPING BEFORE ROUND ${r.round}: ${formatEther(onHand)} ETH left, a round costs about ${formatEther(ROUND_GAS * gasPrice)}.`);
        console.log(`  The rest of the batch stays queued, its bonds escrowed in the room. Top up and re-run to continue, or withdrawQueued.`);
        stop = true;
        break;
      }

      console.log("");
      console.log(`  ROUND ${r.round}  ${short(r.orderHash)}  (session round ${r.session}, queue index ${r.queueIndex})${DOCK_ROUND === r.session && DRY_RUN ? "  [rehearsal: dock in window]" : ""}${LATE_ROUND === r.session && DRY_RUN ? "  [rehearsal: opened late]" : ""}`);
      const o = await openRound(r, prevRound && !prevRound.done ? prevRound : null, prevOpen);
      console.log(`    commit to ${o.commitEnd}, reveal to ${o.revealEnd}, exclusive to ${o.revealEnd + BigInt(W.exclusiveBlocks)}; maker bond ${formatEther(o.makerBond)} WETH; tlockRound ${o.tlockRound}`);

      await houseCommit(r, o);
      await visitorsCommit(r, o);
      // The previous round settled when this one opened (or before); tidy it up while
      // this one takes bids.
      if (prevRound && !prevRound.done) await finish(prevRound);

      await revealAll(r, o);
      await offerCheck(r, o);

      const next = batch[i + 1];
      const settleBlock = o.revealEnd + BigInt(W.exclusiveBlocks) + 1n;
      // With no pause the next round is due the block this one can settle, and
      // settleAndOpenNext does both. Otherwise settle now and open the next at its notBefore.
      if (!next || BigInt(next.notBefore!) > settleBlock || stop) await settleAlone(r, o);
      prevRound = r;
      prevOpen = o;
      save();
    }
    if (prevRound && !prevRound.done) {
      if (prevOpen && !(await auction(prevRound.orderHash)).settled) await settleAlone(prevRound, prevOpen);
      await finish(prevRound);
    }
    if (stop) break;
  }

  const left = state.batch.filter((r) => !r.done).length;
  console.log(left ? `\n  Stopped with ${left} round(s) of the batch still queued. Re-run to continue them.\n` : `\n  Session over: ${state.sessionRounds} round(s). Table cursor at ${state.nextRound}.\n`);
}

main().catch((e) => {
  console.error(e);
  process.exitCode = 1;
});

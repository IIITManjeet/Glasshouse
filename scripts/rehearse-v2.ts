import { network } from "hardhat";
import {
  createPublicClient,
  createWalletClient,
  custom,
  encodeAbiParameters,
  encodeFunctionData,
  formatEther,
  formatGwei,
  getAddress,
  keccak256,
  encodePacked,
  parseEventLogs,
  serializeTransaction,
  toHex,
  concat,
  type Hex,
  type TransactionReceipt,
} from "viem";
import { base } from "viem/chains";
import { randomBytes } from "node:crypto";
import { readFileSync } from "node:fs";
import { encrypt, decrypt, roundAt, timeOfRound, fetchSignature, CIPHERTEXT_LEN } from "../web/lib/tlock.ts";

/**
 * THE v2 FORK REHEARSAL (docs/design/v2.md §9 step 3), against a LOCAL ANVIL FORK ONLY.
 *
 *   anvil --fork-url <Base RPC> --chain-id 8453
 *   npx hardhat ignition deploy ignition/modules/GlasshouseV2.ts --network baseFork \
 *     --parameters ignition/parameters/chain-8453.json --deployment-id rehearsal-v2-fork
 *   ROUNDS_V2_BOOK=<PublicRoom> forge test --match-test test_GenerateRoundsV2Table
 *   npx hardhat run scripts/rehearse-v2.ts --network baseFork
 *
 * What it runs, on the room the Ignition module deployed:
 *   - three rounds shipped to the real Aqua and enqueued in ONE `enqueue`, each with a maker
 *     bond (config/auction.json `publicRoom`) and a timelock round, opened by the keeper
 *     account with `openNext` / `settleAndOpenNext`;
 *   - two bidders per round committing real drand quicknet ciphertexts (web/lib/tlock.ts);
 *     the keeper waits for the round, fetches and verifies the signature, decrypts every
 *     BidCommitted ciphertext and calls `revealFor` (§4.8);
 *   - the winner really fills rounds 1 and 3 through the live router and the real Aqua;
 *   - on round 2 the maker docks mid-window, `checkOffer` flags MakerDefaulted reason 1,
 *     and after settle the winner collects the maker bond;
 *   - every bond claimed, and the room's escrow checked empty.
 * Every transaction's gas is logged, with its L1 data fee from the GasPriceOracle
 * predeploy, and the D-v2-12 maker-bond arithmetic is printed from those receipts.
 *
 * WHY THIS SCRIPT AND NOT THE KEEPER: the keeper is v1 until Phase 5, and the verifier's
 * --factory mode arrives in Phase 7. This stands in for both on the fork so the factory,
 * the room, the queue, the maker bond and the timelock are exercised end to end before
 * any mainnet transaction (D-v2-11). Re-run §9 step 3 with the real keeper once it exists.
 *
 * REFUSES anything that is not anvil reporting chain 8453. The maker is impersonated, the
 * bidders are anvil's unlocked dev accounts, nothing is signed with a real key.
 */

// --- where things are ----------------------------------------------------------------

const DEPLOYMENT_ID = process.env.REHEARSAL_DEPLOYMENT_ID ?? "rehearsal-v2-fork";
const readJson = (p: string) => JSON.parse(readFileSync(new URL(`../${p}`, import.meta.url), "utf8"));

const ignitionAddrs = readJson(`ignition/deployments/${DEPLOYMENT_ID}/deployed_addresses.json`);
const FACTORY = getAddress(ignitionAddrs["GlasshouseV2#GlasshouseBookFactory"]);
const ROOM = getAddress(ignitionAddrs["GlasshouseV2#PublicRoom"]);

const DEP = readJson("config/deployments.json").base;
const AQUA = getAddress(DEP.external.aqua);
const WETH = getAddress(DEP.external.weth);
const USDC = getAddress(DEP.external.usdc);
const GAS_ORACLE = getAddress(DEP.external.gasPriceOracle);
const ROUTER = getAddress(DEP.v2.router);
const MAKER = getAddress(DEP.accounts.houseMaker);

const ROUNDS = readJson("config/rounds-v2.fork.json");
if (getAddress(ROUNDS.book) !== ROOM) {
  throw new Error(`config/rounds-v2.fork.json was built for ${ROUNDS.book}, not this deployment's room ${ROOM}. Re-run GenerateRounds with ROUNDS_V2_BOOK=${ROOM}.`);
}

const AUCTION = readJson("config/auction.json");
const W = AUCTION.advocated;
const COMMIT_BLOCKS = BigInt(W.commitBlocks);
const REVEAL_BLOCKS = BigInt(W.revealBlocks);
const EXCLUSIVE_BLOCKS = BigInt(W.exclusiveBlocks);
const BLOCK_SECONDS = Number(AUCTION.basis.blockSeconds);
const M = Number(readJson("config/drand.json").margins.advocated.M);

const HOUSE = AUCTION.publicRoom;
const MAKER_BOND = BigInt(HOUSE?.makerBondWei ?? process.env.REHEARSAL_MAKER_BOND_WEI ?? "10000000000000");
const TIP = BigInt(HOUSE?.tipWei ?? 0);

// Dust, as the keeper ships (scripts/keeper.ts BALANCE_*).
const BALANCE_WETH = 400_000_000_000_000n; // 0.0004 WETH
const BALANCE_USDC = 1_000_000n; // 1 USDC
const SWAP_AMOUNT = 10_000_000_000_000n; // 0.00001 WETH
const BID_BOND = (BALANCE_WETH * BigInt(W.maxBps)) / 10_000n; // the bond rule, on the declared depth
const BIDS = [400, 250] as const;
const N_ROUNDS = 3;
const DOCK_ROUND = 1; // zero-based: the second round is the one the maker walks away from

// Taker data is the same 42 bytes for every order of this shape except the trailing
// recipient; test/fork/LiveFillPreflight.t.sol test_Preflight_TakerDataDiffersOnlyInTheRecipient
// pins the prefix, which is also what scripts/run-live-fill.ts splices.
const TAKER_DATA_PREFIX = "0x001400140014001400140014001400140014000000c1" as const;

// --- ABIs ----------------------------------------------------------------------------

const bookAbi = readJson("subgraph/abis/GlasshouseBookV2.json");
const factoryAbi = readJson("subgraph/abis/GlasshouseBookFactory.json");
const erc20Abi = [
  { type: "function", name: "approve", stateMutability: "nonpayable", inputs: [{ name: "s", type: "address" }, { name: "a", type: "uint256" }], outputs: [{ type: "bool" }] },
  { type: "function", name: "balanceOf", stateMutability: "view", inputs: [{ name: "a", type: "address" }], outputs: [{ type: "uint256" }] },
  { type: "function", name: "deposit", stateMutability: "payable", inputs: [], outputs: [] },
] as const;
const orderTuple = { type: "tuple", components: [{ name: "maker", type: "address" }, { name: "traits", type: "uint256" }, { name: "data", type: "bytes" }] } as const;
const routerAbi = [
  { type: "function", name: "hash", stateMutability: "view", inputs: [{ ...orderTuple, name: "order" }], outputs: [{ type: "bytes32" }] },
  {
    type: "function", name: "swap", stateMutability: "nonpayable",
    inputs: [{ ...orderTuple, name: "order" }, { name: "amount", type: "uint256" }, { name: "takerTraitsAndData", type: "bytes" }],
    outputs: [{ name: "amountIn", type: "uint256" }, { name: "amountOut", type: "uint256" }, { name: "orderHash", type: "bytes32" }],
  },
] as const;
const aquaAbi = [
  { type: "function", name: "ship", stateMutability: "nonpayable", inputs: [{ name: "app", type: "address" }, { name: "strategy", type: "bytes" }, { name: "tokens", type: "address[]" }, { name: "amounts", type: "uint256[]" }], outputs: [{ type: "bytes32" }] },
  { type: "function", name: "dock", stateMutability: "nonpayable", inputs: [{ name: "app", type: "address" }, { name: "strategyHash", type: "bytes32" }, { name: "tokens", type: "address[]" }], outputs: [] },
] as const;
const oracleAbi = [
  { type: "function", name: "getL1Fee", stateMutability: "view", inputs: [{ name: "data", type: "bytes" }], outputs: [{ type: "uint256" }] },
] as const;

// --- plumbing ------------------------------------------------------------------------

const conn = await network.create();
const provider = conn.provider as any;
const pub = createPublicClient({ chain: base, transport: custom(provider) });
const wallet = createWalletClient({ chain: base, transport: custom(provider) });
const rpc = (method: string, params: unknown[] = []) => provider.request({ method, params });

type Row = { label: string; gas: bigint; l1Fee: bigint; block: bigint };
const rows: Row[] = [];

const line = (s = "") => console.log(s);
const section = (s: string) => { line(); line(`== ${s} ${"=".repeat(Math.max(0, 76 - s.length))}`); };

/**
 * The L1 data fee Base would charge for this transaction. Anvil's impersonated
 * transactions carry no real signature, so the transaction is re-serialized with 65 random
 * signature bytes, which is what a real one costs after compression.
 */
async function l1FeeOf(hash: Hex): Promise<bigint> {
  const tx = await pub.getTransaction({ hash });
  const serialized = serializeTransaction(
    {
      type: "eip1559", chainId: 8453, nonce: tx.nonce, to: tx.to!, value: tx.value, data: tx.input, gas: tx.gas,
      maxFeePerGas: tx.maxFeePerGas ?? tx.gasPrice!, maxPriorityFeePerGas: tx.maxPriorityFeePerGas ?? 0n,
    },
    { r: toHex(randomBytes(32)), s: toHex(randomBytes(32)), yParity: 1 },
  );
  return pub.readContract({ address: GAS_ORACLE, abi: oracleAbi, functionName: "getL1Fee", args: [serialized] });
}

/**
 * BASE'S CLOCK, NOT ANVIL'S. On Base a block is 2 s, so block number and timestamp move
 * together and §4.3 can turn a block into a drand round. Anvil's clock is wall time plus
 * whatever `anvil_mine` added, so the minutes this script spends waiting for drand would
 * leak into block timestamps and every later round's timestamps would drift ahead of its
 * block number. (The first rehearsal ran that way and showed what drift does: see
 * docs/archive/v2-fork-rehearsal.md.) Once `clock` is set, every block gets
 * `clock.ts + 2 s * (number - clock.number)`, exactly.
 */
let clock: { number: bigint; ts: bigint } | null = null;
/** Straight from the node: viem's getBlockNumber caches for a polling interval. */
const headNow = async () => BigInt(await rpc("eth_blockNumber"));
async function pace() {
  if (!clock) return;
  const latest: any = await rpc("eth_getBlockByNumber", ["latest", false]);
  const head = BigInt(latest.number);
  const want = clock.ts + (head + 1n - clock.number) * BigInt(BLOCK_SECONDS);
  if (want <= BigInt(latest.timestamp)) throw new Error(`clock drift: block ${head} is at ${BigInt(latest.timestamp)}, model wants ${want} next`);
  await rpc("evm_setNextBlockTimestamp", [toHex(want)]);
}

async function send(from: Hex, to: Hex, data: Hex, label: string, value = 0n): Promise<TransactionReceipt> {
  await pace();
  const hash = await wallet.sendTransaction({ account: from, to, data, value, chain: base });
  const r = await pub.waitForTransactionReceipt({ hash });
  if (r.status !== "success") throw new Error(`${label} REVERTED (${hash})`);
  const l1Fee = await l1FeeOf(hash);
  rows.push({ label, gas: r.gasUsed, l1Fee, block: r.blockNumber });
  line(`  ${label.padEnd(44)} gas ${r.gasUsed.toString().padStart(9)}   L1 fee ${formatEther(l1Fee)} ETH   block ${r.blockNumber}`);
  return r;
}

const call = (fn: string, args: unknown[] = []) => encodeFunctionData({ abi: bookAbi, functionName: fn, args });

/** Advance to `target` at Base's 2 s per block, so block timestamps keep the pace §4.3 assumes. */
async function mineTo(target: bigint) {
  const head = await headNow();
  if (target <= head) return;
  await pace();
  await rpc("anvil_mine", [toHex(target - head), toHex(BLOCK_SECONDS)]);
}

const auction = (orderHash: Hex) =>
  pub.readContract({ address: ROOM, abi: bookAbi, functionName: "auctions", args: [MAKER, orderHash] }) as Promise<any>;

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

// --- run -----------------------------------------------------------------------------

const version = String(await rpc("web3_clientVersion"));
const chainId = Number(await rpc("eth_chainId"));
if (!/anvil/i.test(version) || chainId !== 8453) {
  throw new Error(`refusing: node reports "${version}" on chain ${chainId}. This rehearsal runs only on a local anvil fork of Base.`);
}

section("0. the fork");
const nodeInfo: any = await rpc("anvil_nodeInfo").catch(() => null);
const forkBlock = BigInt(nodeInfo?.forkConfig?.forkBlockNumber ?? 0);
const fb = await pub.getBlock({ blockNumber: forkBlock, includeTransactions: true });
line(`  node               ${version}`);
line(`  chain id           ${chainId}`);
line(`  fork block         ${forkBlock} (timestamp ${fb.timestamp})`);
line(`  head at start      ${await headNow()}`);
line("  *** LOCAL FORK. Nothing here is a live-network transaction. ***");

section("1. what Ignition deployed (GlasshouseV2 module, --deployment-id " + DEPLOYMENT_ID + ")");
const journal = readFileSync(new URL(`../ignition/deployments/${DEPLOYMENT_ID}/journal.jsonl`, import.meta.url), "utf8")
  .split("\n").filter(Boolean).map((l) => JSON.parse(l));
for (const e of journal) {
  if (e.type === "TRANSACTION_SEND" && e.transaction?.hash) {
    const r = await pub.getTransactionReceipt({ hash: e.transaction.hash });
    const l1Fee = await l1FeeOf(e.transaction.hash);
    rows.push({ label: `ignition ${e.futureId}`, gas: r.gasUsed, l1Fee, block: r.blockNumber });
    line(`  ${e.futureId.padEnd(44)} gas ${r.gasUsed.toString().padStart(9)}   L1 fee ${formatEther(l1Fee)} ETH   block ${r.blockNumber}`);
  }
}
const factoryAqua = await pub.readContract({ address: FACTORY, abi: factoryAbi, functionName: "aqua" });
const room0 = await pub.readContract({ address: FACTORY, abi: factoryAbi, functionName: "roomAt", args: [0n] });
const roomAqua = await pub.readContract({ address: ROOM, abi: bookAbi, functionName: "aqua" });
const roomRoot = await pub.readContract({ address: ROOM, abi: bookAbi, functionName: "inviteRoot" });
line(`  factory            ${FACTORY}  (${((await pub.getCode({ address: FACTORY }))!.length - 2) / 2} B runtime)`);
line(`  public room        ${ROOM}  (${((await pub.getCode({ address: ROOM }))!.length - 2) / 2} B runtime)`);
line(`  factory.aqua()     ${factoryAqua}`);
line(`  factory.roomAt(0)  ${room0}`);
line(`  room.aqua()        ${roomAqua}`);
line(`  room.inviteRoot()  ${roomRoot}`);
line(`  router (live, untouched) ${ROUTER}`);
if (getAddress(room0 as string) !== ROOM || getAddress(roomAqua as string) !== AQUA || getAddress(factoryAqua as string) !== AQUA) {
  throw new Error("the deployment does not match the module's intent");
}

section("2. parties");
const [, bidderA, bidderB, keeper] = (await rpc("eth_accounts")) as Hex[];
await rpc("anvil_impersonateAccount", [MAKER]);
await rpc("anvil_setBalance", [MAKER, toHex(10n ** 18n)]);
await rpc("anvil_dealERC20", [MAKER, USDC, toHex(BALANCE_USDC * 10n)]);
line(`  maker (impersonated house maker) ${MAKER}`);
line(`  bidder A (wins)                  ${bidderA}`);
line(`  bidder B                         ${bidderB}`);
line(`  keeper (opens, reveals, checks)  ${keeper}`);
line(`  maker bond ${formatEther(MAKER_BOND)} WETH ${HOUSE ? "(config/auction.json publicRoom)" : "(PROVISIONAL: no publicRoom in config/auction.json yet)"}, tip ${formatEther(TIP)} WETH`);
line(`  bidder bond ${formatEther(BID_BOND)} WETH (maxBps x declared WETH depth), windows ${COMMIT_BLOCKS}/${REVEAL_BLOCKS}/${EXCLUSIVE_BLOCKS}, tlock margin M = ${M} s`);
line();

const MAX = 2n ** 255n;
await send(MAKER, WETH, encodeFunctionData({ abi: erc20Abi, functionName: "deposit" }), "maker: wrap WETH", 10n ** 17n);
await send(MAKER, WETH, encodeFunctionData({ abi: erc20Abi, functionName: "approve", args: [AQUA, MAX] }), "maker: approve WETH to Aqua");
await send(MAKER, USDC, encodeFunctionData({ abi: erc20Abi, functionName: "approve", args: [AQUA, MAX] }), "maker: approve USDC to Aqua");
await send(MAKER, WETH, encodeFunctionData({ abi: erc20Abi, functionName: "approve", args: [ROOM, MAX] }), "maker: approve WETH to room (F-v2-5)");
for (const [who, name] of [[bidderA, "A"], [bidderB, "B"]] as const) {
  await send(who, WETH, encodeFunctionData({ abi: erc20Abi, functionName: "deposit" }), `bidder ${name}: wrap WETH`, 10n ** 16n);
  await send(who, WETH, encodeFunctionData({ abi: erc20Abi, functionName: "approve", args: [ROOM, MAX] }), `bidder ${name}: approve WETH to room`);
}
await send(bidderA, WETH, encodeFunctionData({ abi: erc20Abi, functionName: "approve", args: [ROUTER, MAX] }), "bidder A: approve WETH to router");

section(`3. ship ${N_ROUNDS} orders to the real Aqua, then one enqueue`);
const orders = ROUNDS.rounds.slice(0, N_ROUNDS).map((r: any) => ({ maker: MAKER, traits: BigInt(r.traits), data: r.data as Hex, orderHash: r.orderHash as Hex }));
for (const [i, o] of orders.entries()) {
  const onChain = await pub.readContract({ address: ROUTER, abi: routerAbi, functionName: "hash", args: [o] });
  if (onChain !== o.orderHash) throw new Error(`router.hash(round ${i}) = ${onChain}, table says ${o.orderHash}`);
  const strategy = encodeAbiParameters([orderTuple], [o]);
  await send(MAKER, AQUA, encodeFunctionData({ abi: aquaAbi, functionName: "ship", args: [ROUTER, strategy, [WETH, USDC], [BALANCE_WETH, BALANCE_USDC]] }), `maker: ship round ${i + 1}`);
}

// Round i opens at open0 + i * roundBlocks: settleAndOpenNext runs at the first block after
// the previous window, and every step below mines to an absolute target. The timelock round
// is fixed at enqueue (it is part of OpenParams), so it is predicted from that schedule with
// §4.3's rule, tlockRound = roundAt(T + M) with T = timestamp(commitEnd + 1).
const head0 = await pub.getBlock();
clock = { number: head0.number, ts: head0.timestamp };
const open0 = head0.number + 2n; // enqueue mines head+1, openNext head+2
const roundBlocks = COMMIT_BLOCKS + REVEAL_BLOCKS + EXCLUSIVE_BLOCKS + 1n;
const schedule = orders.map((o: any, i: number) => {
  const openAt = open0 + BigInt(i) * roundBlocks;
  const tEst = Number(head0.timestamp) + Number(openAt + COMMIT_BLOCKS + 1n - head0.number) * BLOCK_SECONDS;
  return { ...o, openAt, tlockRound: roundAt(tEst + M), tEst };
});
const queued = schedule.map((s: any) => ({
  orderHash: s.orderHash,
  notBefore: Number(s.openAt),
  tip: TIP,
  params: {
    router: ROUTER, commitBlocks: Number(COMMIT_BLOCKS), revealBlocks: Number(REVEAL_BLOCKS), tokenIn: WETH,
    exclusiveBlocks: Number(EXCLUSIVE_BLOCKS), reserveBps: W.reserveBps, maxBps: W.maxBps, bond: BID_BOND,
    makerBond: MAKER_BOND, offerToken: USDC, tlockRound: BigInt(s.tlockRound), minOffer: BALANCE_USDC,
  },
}));
await send(MAKER, ROOM, call("enqueue", [queued, []]), `maker: enqueue ${N_ROUNDS} rounds`);
for (const [i, s] of schedule.entries()) line(`    round ${i + 1}: notBefore ${s.openAt}, tlockRound ${s.tlockRound} (published ${timeOfRound(s.tlockRound)}, T+M est. ${s.tEst + M})`);

// --- the rounds ----------------------------------------------------------------------

const summary: string[] = [];
for (const [i, s] of schedule.entries()) {
  section(`round ${i + 1} of ${N_ROUNDS}${i === DOCK_ROUND ? "  (the maker docks mid-window)" : ""}`);
  await mineTo(s.openAt - 1n);
  if (i === 0) await send(keeper, ROOM, call("openNext", [MAKER]), `keeper: openNext (round ${i + 1})`);
  else await send(keeper, ROOM, call("settleAndOpenNext", [MAKER, schedule[i - 1].orderHash]), `keeper: settleAndOpenNext (${i} -> ${i + 1})`);

  const a0 = await auction(s.orderHash);
  line(`    opened: commitEnd ${a0.commitEnd}, revealEnd ${a0.revealEnd}, queueIndex ${a0.queueIndex}, makerBond ${formatEther(a0.makerBond)}, tlockRound ${a0.tlockRound}`);
  // A queued round's tlockRound was fixed at enqueue. If the round opened late, that drand
  // round may already be out, and a ciphertext to it is readable the moment it is committed.
  const openTs = Number((await pub.getBlock()).timestamp);
  const sealedFor = timeOfRound(s.tlockRound) - openTs;
  line(`    sealed? drand round ${s.tlockRound} publishes ${sealedFor} s after the opening block${sealedFor <= 0 ? "  ** ALREADY PUBLIC: bids would be readable at commit **" : ""}`);

  // Two sealed bids, each with its salt encrypted to the round: salt = bps << 232 | 29 random bytes (§4.4).
  for (const [who, bps, name] of [[bidderA, BIDS[0], "A"], [bidderB, BIDS[1], "B"]] as const) {
    const salt = concat([toHex(bps, { size: 3 }), toHex(randomBytes(29))]);
    const ciphertext = toHex(encrypt(s.tlockRound, salt));
    if ((ciphertext.length - 2) / 2 !== CIPHERTEXT_LEN) throw new Error("ciphertext length");
    const commitment = keccak256(encodePacked(["address", "uint24", "bytes32"], [who, bps, salt]));
    await send(who, ROOM, call("commit", [MAKER, s.orderHash, commitment, ciphertext, []]), `bidder ${name}: commit + 160 B ciphertext`);
  }

  await mineTo(BigInt(a0.commitEnd) + 1n);
  const T = Number((await pub.getBlock({ blockNumber: BigInt(a0.commitEnd) + 1n })).timestamp);
  line(`    T = timestamp(commitEnd + 1) = ${T}; roundAt(T + M) = ${roundAt(T + M)}; round in the auction ${s.tlockRound}`);

  // The keeper's reveal (§4.8): wait for the round, verify its signature, open every bid.
  const started = Date.now();
  let signature: Uint8Array | null = null;
  while (!signature) {
    try {
      signature = await fetchSignature(s.tlockRound);
    } catch {
      if (Date.now() - started > 15 * 60_000) throw new Error(`drand round ${s.tlockRound} not available after 15 min`);
      await sleep(3000);
    }
  }
  line(`    drand round ${s.tlockRound} fetched and verified after ${((Date.now() - started) / 1000).toFixed(0)} s of wall clock`);
  const logs = parseEventLogs({
    abi: bookAbi, eventName: "BidCommitted",
    logs: await pub.getLogs({ address: ROOM, fromBlock: s.openAt, toBlock: BigInt(a0.commitEnd) }),
  }).filter((l: any) => l.args.orderHash === s.orderHash);
  for (const l of logs as any[]) {
    const salt = toHex(decrypt(signature, l.args.ciphertext));
    const bps = parseInt(salt.slice(2, 8), 16);
    await send(keeper, ROOM, call("revealFor", [MAKER, s.orderHash, l.args.bidder, bps, salt]), `keeper: revealFor ${l.args.bidder === getAddress(bidderA) ? "A" : "B"} (decrypted ${bps} bps)`);
  }

  await mineTo(BigInt(a0.revealEnd) + 1n);
  const out = (await pub.readContract({ address: ROOM, abi: bookAbi, functionName: "outcome", args: [MAKER, s.orderHash] })) as any;
  line(`    outcome: winner ${out.winner}, clearing ${out.clearingBps} bps, exclusive until ${out.exclusiveUntil}`);

  if (i === DOCK_ROUND) {
    await send(MAKER, AQUA, encodeFunctionData({ abi: aquaAbi, functionName: "dock", args: [ROUTER, s.orderHash, [WETH, USDC]] }), "maker: dock INSIDE the window");
    const r = await send(keeper, ROOM, call("checkOffer", [MAKER, s.orderHash]), "keeper: checkOffer");
    const ev = parseEventLogs({ abi: bookAbi, eventName: "MakerDefaulted", logs: r.logs }) as any[];
    if (ev.length !== 1) throw new Error("expected MakerDefaulted");
    line(`    MakerDefaulted: reason ${ev[0].args.reason} (1 = not shipped or docked), observed ${ev[0].args.observed}, required ${ev[0].args.required}`);
  } else {
    const r = await send(keeper, ROOM, call("checkOffer", [MAKER, s.orderHash]), "keeper: checkOffer (self-check)");
    line(`    checkOffer passed: ${r.logs.length} events emitted`);
    const f = await send(bidderA, ROUTER, encodeFunctionData({
      abi: routerAbi, functionName: "swap", args: [{ maker: MAKER, traits: s.traits, data: s.data }, SWAP_AMOUNT, concat([TAKER_DATA_PREFIX, bidderA])],
    }), "bidder A: fill through router + Aqua");
    const filled = parseEventLogs({ abi: bookAbi, eventName: "AuctionFilled", logs: f.logs }) as any[];
    line(`    AuctionFilled: taker ${filled[0].args.taker}, WETH in ${filled[0].args.amountIn}, USDC out ${filled[0].args.amountOut}`);
  }
  await mineTo(BigInt(a0.revealEnd) + EXCLUSIVE_BLOCKS + 1n);
}

section("settle the last round, claim everything, dock");
await send(keeper, ROOM, call("settle", [MAKER, schedule[N_ROUNDS - 1].orderHash]), `keeper: settle (round ${N_ROUNDS})`);
for (const [i, s] of schedule.entries()) {
  const a = await auction(s.orderHash);
  line(`  round ${i + 1}: settled ${a.settled}, filledBy ${a.filledBy}, makerDefaulted ${a.makerDefaulted}, winnerForfeited ${a.winnerForfeited}`);
  await send(bidderA, ROOM, call("claimBond", [MAKER, s.orderHash]), `bidder A: claimBond (round ${i + 1})`);
  await send(bidderB, ROOM, call("claimBond", [MAKER, s.orderHash]), `bidder B: claimBond (round ${i + 1})`);
  if (a.makerDefaulted) {
    const refused = await pub.simulateContract({ account: MAKER, address: ROOM, abi: bookAbi, functionName: "claimMakerBond", args: [MAKER, s.orderHash] })
      .then(() => false).catch(() => true);
    line(`    maker's own claimMakerBond refused: ${refused}`);
    if (!refused) throw new Error("a defaulted maker could reclaim its bond");
    const r = await send(bidderA, ROOM, call("claimMakerBond", [MAKER, s.orderHash]), `bidder A: claimMakerBond, slashed (round ${i + 1})`);
    const ev = parseEventLogs({ abi: bookAbi, eventName: "MakerBondClaimed", logs: r.logs }) as any[];
    line(`    MakerBondClaimed: to ${ev[0].args.to}, amount ${formatEther(ev[0].args.amount)} WETH, slashed ${ev[0].args.slashed}`);
    summary.push(`round ${i + 1}: maker docked mid-window, MakerDefaulted reason 1, winner took the maker bond`);
  } else {
    await send(MAKER, ROOM, call("claimMakerBond", [MAKER, s.orderHash]), `maker: claimMakerBond (round ${i + 1})`);
    await send(MAKER, AQUA, encodeFunctionData({ abi: aquaAbi, functionName: "dock", args: [ROUTER, s.orderHash, [WETH, USDC]] }), `maker: dock after settle (round ${i + 1})`);
    summary.push(`round ${i + 1}: filled by the winner inside the window, maker bond returned`);
  }
}
const escrow = await pub.readContract({ address: WETH, abi: erc20Abi, functionName: "balanceOf", args: [ROOM] });
line(`  room WETH escrow after every claim: ${escrow}`);
if (escrow !== 0n) throw new Error("escrow not empty");

// --- D-v2-12 -------------------------------------------------------------------------

section("gas per call (receipts above, averaged)");
const avg = (prefix: RegExp) => {
  const m = rows.filter((r) => prefix.test(r.label));
  return { n: m.length, gas: m.reduce((s, r) => s + r.gas, 0n) / BigInt(m.length || 1), l1: m.reduce((s, r) => s + r.l1Fee, 0n) / BigInt(m.length || 1) };
};
const kinds: [string, RegExp][] = [
  ["enqueue (3 rounds)", /enqueue/], ["openNext", /: openNext/], ["settleAndOpenNext", /settleAndOpenNext/],
  ["commit + ciphertext", /: commit/], ["revealFor", /revealFor/], ["checkOffer (pass)", /checkOffer \(self/],
  ["checkOffer (default)", /checkOffer$/], ["fill (swap)", /fill through/], ["settle", /: settle \(/],
  ["claimBond", /claimBond/], ["claimMakerBond", /claimMakerBond/], ["ship", /: ship/], ["dock", /: dock/],
];
for (const [name, re] of kinds) {
  const a = avg(re);
  if (a.n) line(`  ${name.padEnd(24)} n=${a.n}  gas ${a.gas.toString().padStart(8)}  L1 fee ${formatEther(a.l1)} ETH`);
}

section("D-v2-12: the public room's maker bond, from these receipts");
const baseFee = fb.baseFeePerGas ?? 0n;
const tips = (fb.transactions as any[])
  .filter((t) => t.type === "eip1559" && t.maxPriorityFeePerGas !== undefined)
  .map((t) => { const cap = t.maxFeePerGas - baseFee; return t.maxPriorityFeePerGas < cap ? t.maxPriorityFeePerGas : cap; })
  .filter((x: bigint) => x >= 0n)
  .sort((x: bigint, y: bigint) => (x < y ? -1 : x > y ? 1 : 0));
const medianTip = tips.length ? tips[Math.floor(tips.length / 2)] : 0n;
const gasPrice = baseFee + medianTip;
const c = avg(/: commit/), r = avg(/revealFor/), k = avg(/claimBond/);
const l2Gas = c.gas + r.gas + k.gas;
const l1Round = c.l1 + r.l1 + k.l1;
const perRound = l2Gas * gasPrice + l1Round;
line(`  fork block ${forkBlock}: baseFeePerGas ${baseFee} wei (${formatGwei(baseFee)} gwei)`);
line(`  median priority fee of its ${tips.length} EIP-1559 txs: ${medianTip} wei; L2 gas price = ${gasPrice} wei`);
line(`  bidder gas per round = commit ${c.gas} + reveal ${r.gas} + claimBond ${k.gas} = ${l2Gas}`);
line(`  L2 cost per round = ${l2Gas} x ${gasPrice} = ${l2Gas * gasPrice} wei`);
line(`  L1 data fee per round = ${c.l1} + ${r.l1} + ${k.l1} = ${l1Round} wei`);
line(`  per round = ${perRound} wei; three rounds = ${3n * perRound} wei = ${formatEther(3n * perRound)} ETH`);

section("summary");
for (const s of summary) line(`  ${s}`);
line(`  transactions: ${rows.length}, total gas ${rows.reduce((s, x) => s + x.gas, 0n)}`);
line("  every step on a LOCAL anvil fork; no live-network transaction was sent.");

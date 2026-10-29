#!/usr/bin/env node
// Pre-deploy checks. Run this BEFORE `hardhat ignition deploy` against a real chain.
//
// WHY THIS EXISTS: the Aqua address in the parameter file is a deterministic address
// carried over from research notes, not something the npm package ships. Deploying a
// router pointed at an address with no code there would succeed, cost real gas, and
// fail silently later when a swap tried to source balances. Everything checked here is
// cheap to check and expensive to get wrong.
//
//   node scripts/preflight.mjs 8453
//
// Reads the RPC URL from BASE_RPC_URL (8453) or BASE_SEPOLIA_RPC_URL (84532).
//
// v2 (ignition/modules/GlasshouseV2.ts) passes the same `aqua` parameter to
// GlasshouseBookFactory, and every room the factory creates reads it for the maker-bond
// offer check. A factory pointed at an address with no code would create Books whose
// every bonded `open` reverts, and the factory is immutable, so the whole v2 deployment
// would have to be redone. So the factory's Aqua argument is checked here as its own
// line, against config/deployments.json too, and once a factory is recorded there its
// on-chain `aqua()` is read back and checked the same way.

import { readFile, readdir } from "node:fs/promises";
import { join } from "node:path";

const LIMIT = 24576;

const CHAINS = {
  "8453": { name: "Base mainnet", rpcEnv: "BASE_RPC_URL", fallback: "https://mainnet.base.org", needsAqua: true },
  "84532": { name: "Base Sepolia", rpcEnv: "BASE_SEPOLIA_RPC_URL", fallback: "https://sepolia.base.org", needsAqua: false },
};

const chainId = process.argv[2];
const chain = CHAINS[chainId];
if (!chain) {
  console.error(`usage: node scripts/preflight.mjs <${Object.keys(CHAINS).join("|")}>`);
  process.exit(2);
}

// Matches hardhat.config.ts: the public endpoint is the default, since an RPC URL is not
// a secret and requiring one is a way for a deploy to fail before it sends anything.
const rpc = process.env[chain.rpcEnv] || chain.fallback;

let failures = 0;
const pass = (msg) => console.log(`  ok    ${msg}`);
const fail = (msg) => {
  console.log(`  FAIL  ${msg}`);
  failures++;
};
const warn = (msg) => console.log(`  warn  ${msg}`);

async function rpcCall(method, params) {
  const res = await fetch(rpc, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
  });
  const json = await res.json();
  if (json.error) throw new Error(`${method}: ${json.error.message}`);
  return json.result;
}

const isZero = (addr) => /^0x0{40}$/i.test(addr);

async function hasCode(addr) {
  const code = await rpcCall("eth_getCode", [addr, "latest"]);
  return code && code !== "0x";
}

// --- bytecode budget, from the local artifacts -------------------------------------

async function* walk(dir) {
  let entries;
  try {
    entries = await readdir(dir, { withFileTypes: true });
  } catch {
    return;
  }
  for (const e of entries) {
    const p = join(dir, e.name);
    if (e.isDirectory()) yield* walk(p);
    else if (e.name.endsWith(".json")) yield p;
  }
}

async function artifactSize(contractName) {
  for await (const file of walk("artifacts")) {
    let artifact;
    try {
      artifact = JSON.parse(await readFile(file, "utf8"));
    } catch {
      continue;
    }
    if (artifact.contractName !== contractName) continue;
    const bytecode = artifact.deployedBytecode?.object ?? artifact.deployedBytecode;
    if (typeof bytecode !== "string") continue;
    return (bytecode.replace(/^0x/, "").length / 2) | 0;
  }
  return null;
}

// --- v2: the factory's Aqua argument -----------------------------------------------

// `aqua()` on GlasshouseBookFactory: `cast sig "aqua()"`.
const AQUA_SELECTOR = "0xfe6a8705";

async function checkFactoryAqua(aquaParam) {
  let deployments = null;
  try {
    deployments = JSON.parse(await readFile("config/deployments.json", "utf8"));
  } catch {
    warn("config/deployments.json not readable; skipping the cross-check against it");
  }
  const entry = deployments && Object.values(deployments).find((d) => d && d.chainId === Number(chainId));

  if (chain.needsAqua) {
    if (isZero(aquaParam)) fail("v2: the factory's aqua argument is zero, so no room could ever take a maker bond");
    else if (await hasCode(aquaParam)) pass(`v2: the factory's aqua argument ${aquaParam} has code`);
    else fail(`v2: the factory's aqua argument ${aquaParam} has NO CODE on ${chain.name}. The factory is immutable; do not deploy it.`);
  } else if (isZero(aquaParam)) {
    warn("v2: the factory's aqua argument is zero, so its rooms refuse every bonded open (NoEvidencePath)");
  }

  if (entry?.external?.aqua) {
    if (aquaParam.toLowerCase() === entry.external.aqua.toLowerCase()) pass("v2: aqua argument matches config/deployments.json");
    else fail(`v2: aqua argument ${aquaParam} differs from config/deployments.json (${entry.external.aqua})`);
  }

  // After deploy step 5: read the recorded factory's immutable back and check it too.
  // V2_FACTORY names one that is not recorded, such as a fork rehearsal's.
  const factory = process.env.V2_FACTORY || entry?.v2?.factory;
  if (factory && !isZero(factory)) {
    if (!(await hasCode(factory))) {
      fail(`v2: factory ${factory} in config/deployments.json has NO CODE on ${chain.name}`);
    } else {
      const word = await rpcCall("eth_call", [{ to: factory, data: AQUA_SELECTOR }, "latest"]);
      const onChain = `0x${word.slice(-40)}`;
      if (!(await hasCode(onChain))) fail(`v2: the deployed factory's aqua() ${onChain} has NO CODE`);
      else if (onChain.toLowerCase() !== aquaParam.toLowerCase()) fail(`v2: the deployed factory's aqua() ${onChain} differs from the parameter ${aquaParam}`);
      else pass(`v2: deployed factory ${factory} reads aqua() ${onChain}, which has code`);
    }
  }
}

// --- v2: the factory's router argument ---------------------------------------------

// `router()` on GlasshouseBookFactory: `cast sig "router()"`. Every Book is pinned to it,
// so a wrong one makes every room unusable, and it cannot be changed after deploy.
const ROUTER_SELECTOR = "0xf887ea40";

async function checkFactoryRouter(routerParam) {
  if (!routerParam || isZero(routerParam)) {
    fail("v2: the factory's router argument is missing or zero, so no room could ever open");
    return;
  }
  if (await hasCode(routerParam)) pass(`v2: the factory's router argument ${routerParam} has code`);
  else fail(`v2: the factory's router argument ${routerParam} has NO CODE on ${chain.name}. The factory is immutable; do not deploy it.`);

  let deployments = null;
  try {
    deployments = JSON.parse(await readFile("config/deployments.json", "utf8"));
  } catch {
    return; // already warned by checkFactoryAqua
  }
  const entry = Object.values(deployments).find((d) => d && d.chainId === Number(chainId));
  if (entry?.v2?.router) {
    if (routerParam.toLowerCase() === entry.v2.router.toLowerCase()) pass("v2: router argument matches config/deployments.json");
    else fail(`v2: router argument ${routerParam} differs from config/deployments.json (${entry.v2.router})`);
  }

  const factory = process.env.V2_FACTORY || entry?.v2?.factory;
  if (factory && !isZero(factory) && (await hasCode(factory))) {
    const word = await rpcCall("eth_call", [{ to: factory, data: ROUTER_SELECTOR }, "latest"]);
    const onChain = `0x${word.slice(-40)}`;
    if (onChain.toLowerCase() !== routerParam.toLowerCase()) fail(`v2: the deployed factory's router() ${onChain} differs from the parameter ${routerParam}`);
    else pass(`v2: deployed factory ${factory} reads router() ${onChain}`);
  }
}

// --- run ---------------------------------------------------------------------------

console.log(`\npreflight: ${chain.name} (chain ${chainId})\n`);

const params = JSON.parse(await readFile(`ignition/parameters/chain-${chainId}.json`, "utf8")).$global;

const reported = await rpcCall("eth_chainId", []);
if (parseInt(reported, 16) === Number(chainId)) pass(`RPC reports chain ${chainId}`);
else fail(`RPC reports chain ${parseInt(reported, 16)}, expected ${chainId} -- wrong endpoint`);

if (isZero(params.owner)) {
  fail("owner is the zero address. Set it to the deployer before deploying.");
} else if (await hasCode(params.owner)) {
  warn(`owner ${params.owner} is a contract. Intended?`);
} else {
  const wei = BigInt(await rpcCall("eth_getBalance", [params.owner, "latest"]));
  const eth = Number(wei) / 1e18;
  if (wei === 0n) fail(`owner ${params.owner} has no ETH on ${chain.name}`);
  else pass(`owner ${params.owner} holds ${eth.toFixed(6)} ETH`);
}

if (await hasCode(params.weth)) pass(`WETH ${params.weth} has code`);
else fail(`WETH ${params.weth} has NO CODE on ${chain.name}`);

if (chain.needsAqua) {
  if (isZero(params.aqua)) {
    fail("aqua is the zero address, but this chain is meant to use the real Aqua.");
  } else if (await hasCode(params.aqua)) {
    pass(`Aqua ${params.aqua} has code`);
  } else {
    fail(`Aqua ${params.aqua} has NO CODE on ${chain.name}. Do not deploy against it.`);
  }
} else if (isZero(params.aqua)) {
  pass("aqua is zero, as intended: signature mode, no Aqua on this chain");
}

await checkFactoryAqua(params.aqua);
if (chain.needsAqua) await checkFactoryRouter(params.router);

for (const name of ["GlasshouseRouter", "GlasshouseBookFactory", "GlasshouseBookV2"]) {
  const size = await artifactSize(name);
  if (size === null) warn(`no ${name} artifact found. Run \`npm run build\` first.`);
  else if (size > LIMIT) fail(`${name} is ${size} B, over the EIP-170 limit of ${LIMIT}`);
  else pass(`${name} is ${size} B, ${LIMIT - size} under the limit`);
}

console.log("");
if (failures > 0) {
  console.log(`${failures} check(s) failed. Do not deploy.\n`);
  process.exit(1);
}
console.log("All checks passed. Safe to deploy.\n");

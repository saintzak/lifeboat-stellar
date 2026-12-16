import { execFileSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { delimiter, resolve } from "node:path";
import { homedir } from "node:os";

const ROOT = resolve(import.meta.dirname, "..");
const DEPLOYER_PATH = resolve(ROOT, ".testnet-deployer.json");
const PROOFS_PATH = resolve(ROOT, "deployments", "testnet-proofs.json");
const LEDGERS_TO_EXTEND = process.env.LIFEBOAT_TTL_LEDGERS || "500000";

if (!existsSync(DEPLOYER_PATH)) {
  throw new Error(
    "Missing .testnet-deployer.json in repo root. Run `npm run deploy:testnet` first or set up deployer credentials.",
  );
}
if (!existsSync(PROOFS_PATH)) {
  throw new Error("Missing deployments/testnet-proofs.json.");
}

const deployer = JSON.parse(readFileSync(DEPLOYER_PATH, "utf8"));
const proofs = JSON.parse(readFileSync(PROOFS_PATH, "utf8"));

const cargoBin = resolve(homedir(), ".cargo", "bin");
const childEnv = {
  ...process.env,
  PATH: `${cargoBin}${delimiter}${process.env.PATH ?? ""}`,
  STELLAR_ACCOUNT: deployer.secret,
};

function runExtend(label, extraArgs) {
  const args = [
    "contract",
    "extend",
    "--network",
    "testnet",
    "--ledgers-to-extend",
    LEDGERS_TO_EXTEND,
    "--ttl-ledger-only",
    ...extraArgs,
  ];
  const out = execFileSync("stellar", args, {
    cwd: ROOT,
    env: childEnv,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
  }).trim();
  console.log(`EXTENDED ${label}: ttl_ledger=${out}`);
}

const targets = [
  ["mldsa-verifier WASM", ["--wasm-hash", proofs.contracts.mldsaVerifier.wasmHash]],
  ["lifeboat-factory WASM", ["--wasm-hash", proofs.contracts.lifeboatFactory.wasmHash]],
  ["lifeboat-account WASM", ["--wasm-hash", proofs.contracts.lifeboatAccountWasm.wasmHash]],
  ["mldsa-verifier contract", ["--contract-id", proofs.contracts.mldsaVerifier.contractId]],
  ["lifeboat-factory contract", ["--contract-id", proofs.contracts.lifeboatFactory.contractId]],
  ["showcase primary vault", ["--contract-id", proofs.showcasePrimaryVault.address]],
  ["showcase recovery vault", ["--contract-id", proofs.showcaseRecoveryVault.address]],
];

for (const [label, extraArgs] of targets) {
  runExtend(label, extraArgs);
}

console.log(`ALL_${targets.length}_TTL_EXTENSIONS_VERIFIED`);

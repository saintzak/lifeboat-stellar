import { Keypair } from "@stellar/stellar-sdk";
import { execFileSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { delimiter, resolve } from "node:path";
import { createRpcServer, ensureFundedTestnetKeypair } from "../src/lib/soroban/lifeboatClient.ts";

const ROOT = resolve(import.meta.dirname, "..");
const DEPLOYER_PATH = resolve(ROOT, ".testnet-deployer.json");
const PROOFS_PATH = resolve(ROOT, "deployments", "testnet-proofs.json");
// Testnet StateArchival maxEntryTtl is 3,110,400 ledgers (~196 days at ~5.47 s/ledger).
const LEDGERS_TO_EXTEND = process.env.LIFEBOAT_TTL_LEDGERS || "3000000";

if (!existsSync(PROOFS_PATH)) {
  throw new Error("Missing deployments/testnet-proofs.json.");
}

async function resolveFeePayer() {
  if (existsSync(DEPLOYER_PATH)) {
    const saved = JSON.parse(readFileSync(DEPLOYER_PATH, "utf8"));
    return Keypair.fromSecret(saved.secret);
  }
  const ephemeral = Keypair.random();
  console.log(`Funding ephemeral Testnet TTL fee-payer via Friendbot: ${ephemeral.publicKey()}`);
  await ensureFundedTestnetKeypair(ephemeral, createRpcServer());
  return ephemeral;
}

const feePayer = await resolveFeePayer();
const proofs = JSON.parse(readFileSync(PROOFS_PATH, "utf8"));

const cargoBin = resolve(homedir(), ".cargo", "bin");
const childEnv = {
  ...process.env,
  PATH: `${cargoBin}${delimiter}${process.env.PATH ?? ""}`,
  STELLAR_ACCOUNT: feePayer.secret(),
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

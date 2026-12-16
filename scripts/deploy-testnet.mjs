import { createHash, randomBytes } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import {
  Address,
  Keypair,
  Networks,
  Operation,
  rpc,
  scValToNative,
  TransactionBuilder,
  xdr,
} from "@stellar/stellar-sdk";
import {
  createRpcServer,
  ensureFundedTestnetKeypair,
  nativeXlmSacId,
  submitStandardInvocation,
} from "../src/lib/soroban/lifeboatClient.ts";

const ROOT = resolve(import.meta.dirname, "..");
const DEPLOYER_PATH = resolve(ROOT, ".testnet-deployer.json");
const WASM_DIR = resolve(ROOT, "target", "wasm32v1-none", "release");

function loadOrCreateDeployer() {
  if (existsSync(DEPLOYER_PATH)) {
    const saved = JSON.parse(readFileSync(DEPLOYER_PATH, "utf8"));
    return Keypair.fromSecret(saved.secret);
  }
  const kp = Keypair.random();
  writeFileSync(
    DEPLOYER_PATH,
    JSON.stringify({ publicKey: kp.publicKey(), secret: kp.secret() }, null, 2),
  );
  return kp;
}

async function sendHostOp(server, signer, op) {
  const account = await server.getAccount(signer.publicKey());
  const rawTx = new TransactionBuilder(account, {
    fee: "100000",
    networkPassphrase: Networks.TESTNET,
  })
    .addOperation(op)
    .setTimeout(60)
    .build();

  const sim = await server.simulateTransaction(rawTx);
  if (!rpc.Api.isSimulationSuccess(sim)) {
    throw new Error(`Simulation failed: ${"error" in sim ? sim.error : JSON.stringify(sim)}`);
  }
  const assembled = rpc.assembleTransaction(rawTx, sim).build();
  assembled.sign(signer);

  const sent = await server.sendTransaction(assembled);
  if (sent.status === "ERROR") {
    throw new Error(`Send failed: ${JSON.stringify(sent.errorResult)}`);
  }
  for (let i = 0; i < 30; i++) {
    const tx = await server.getTransaction(sent.hash);
    if (tx.status === rpc.Api.GetTransactionStatus.SUCCESS) {
      return {
        hash: sent.hash,
        ledger: tx.ledger,
        returnValue: tx.returnValue ? scValToNative(tx.returnValue) : undefined,
      };
    }
    if (tx.status === rpc.Api.GetTransactionStatus.FAILED) {
      throw new Error(`Transaction failed: ${sent.hash}`);
    }
    await new Promise((r) => setTimeout(r, 1200));
  }
  throw new Error(`Timed out polling ${sent.hash}`);
}

function readWasm(filename) {
  const path = resolve(WASM_DIR, filename);
  if (!existsSync(path)) {
    throw new Error(`Missing compiled WASM at ${path}. Run 'stellar contract build' first.`);
  }
  const bytes = readFileSync(path);
  const sha256Hex = createHash("sha256").update(bytes).digest("hex");
  return { bytes, sha256Hex, sizeBytes: bytes.length };
}

async function main() {
  const server = createRpcServer();
  const deployer = loadOrCreateDeployer();
  await ensureFundedTestnetKeypair(deployer, server);
  console.log("Deployer public key:", deployer.publicKey());

  const verifierWasm = readWasm("mldsa_verifier.wasm");
  const accountWasm = readWasm("lifeboat_account.wasm");
  const factoryWasm = readWasm("lifeboat_factory.wasm");

  console.log("Uploading mldsa_verifier.wasm...");
  const upVerifier = await sendHostOp(
    server,
    deployer,
    Operation.uploadContractWasm({ wasm: verifierWasm.bytes }),
  );
  const deployVerifier = await sendHostOp(
    server,
    deployer,
    Operation.createCustomContract({
      address: new Address(deployer.publicKey()),
      wasmHash: Buffer.from(verifierWasm.sha256Hex, "hex"),
      salt: randomBytes(32),
      constructorArgs: [],
    }),
  );
  const verifierId = String(deployVerifier.returnValue);
  console.log("Deployed mldsa-verifier:", verifierId, "tx:", deployVerifier.hash);

  console.log("Uploading lifeboat_account.wasm...");
  const upAccount = await sendHostOp(
    server,
    deployer,
    Operation.uploadContractWasm({ wasm: accountWasm.bytes }),
  );
  console.log("Uploaded account WASM:", accountWasm.sha256Hex, "tx:", upAccount.hash);

  console.log("Uploading lifeboat_factory.wasm...");
  const upFactory = await sendHostOp(
    server,
    deployer,
    Operation.uploadContractWasm({ wasm: factoryWasm.bytes }),
  );
  const xlmSac = nativeXlmSacId();
  const deployFactory = await sendHostOp(
    server,
    deployer,
    Operation.createCustomContract({
      address: new Address(deployer.publicKey()),
      wasmHash: Buffer.from(factoryWasm.sha256Hex, "hex"),
      salt: randomBytes(32),
      constructorArgs: [
        xdr.ScVal.scvBytes(Buffer.from(accountWasm.sha256Hex, "hex")),
        Address.fromString(xlmSac).toScVal(),
      ],
    }),
  );
  const factoryId = String(deployFactory.returnValue);
  console.log("Deployed lifeboat-factory:", factoryId, "tx:", deployFactory.hash);

  await submitStandardInvocation({
    server,
    feePayer: deployer,
    contractId: factoryId,
    method: "extend_factory_ttl",
    args: [],
  });

  const manifest = {
    network: "testnet",
    networkPassphrase: Networks.TESTNET,
    rpcUrl: "https://soroban-testnet.stellar.org",
    deployedAt: new Date().toISOString(),
    deployerPublicKey: deployer.publicKey(),
    nativeXlmSacId: xlmSac,
    contracts: {
      mldsaVerifier: {
        contractId: verifierId,
        wasmHash: verifierWasm.sha256Hex,
        wasmBytes: verifierWasm.sizeBytes,
        uploadTx: upVerifier.hash,
        deployTx: deployVerifier.hash,
      },
      lifeboatAccountWasm: {
        wasmHash: accountWasm.sha256Hex,
        wasmBytes: accountWasm.sizeBytes,
        uploadTx: upAccount.hash,
      },
      lifeboatFactory: {
        contractId: factoryId,
        wasmHash: factoryWasm.sha256Hex,
        wasmBytes: factoryWasm.sizeBytes,
        uploadTx: upFactory.hash,
        deployTx: deployFactory.hash,
      },
    },
  };

  for (const dir of [resolve(ROOT, "deployments"), resolve(ROOT, "src", "deployments")]) {
    mkdirSync(dir, { recursive: true });
    writeFileSync(resolve(dir, "testnet.json"), JSON.stringify(manifest, null, 2));
  }
  console.log("Saved deployments/testnet.json and src/deployments/testnet.json");
}

main().catch((err) => {
  console.error("deploy-testnet failed:", err);
  process.exit(1);
});

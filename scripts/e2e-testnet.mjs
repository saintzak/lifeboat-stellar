import { randomBytes } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import {
  Account,
  Address,
  authorizeEntry,
  Keypair,
  Networks,
  Operation,
  rpc,
  TransactionBuilder,
  xdr,
} from "@stellar/stellar-sdk";
import {
  AUTH_CONTEXT_BYTES,
  generatePqKeypair,
  signWithPqKey,
} from "../src/lib/crypto/pq.ts";
import { createVirtualPasskey, hexToBytes, signChallengeWithPasskey } from "../src/lib/crypto/webauthn.ts";
import {
  createRpcServer,
  deployVaultViaFactory,
  ensureFundedTestnetKeypair,
  extractContractErrorCode,
  getVaultStatus,
  getXlmBalanceStroops,
  invokeWithLifeboatAuth,
  nativeXlmSacId,
  SorobanPolicyError,
  submitStandardInvocation,
} from "../src/lib/soroban/lifeboatClient.ts";
import {
  encodeI128,
  encodeLifeboatSignature,
  encodePasskeySigner,
  stroopsToXlm,
  xlmToStroops,
} from "../src/lib/soroban/scval.ts";

const ROOT = resolve(import.meta.dirname, "..");
const DEPLOYER_PATH = resolve(ROOT, ".testnet-deployer.json");
const MANIFEST_PATH = resolve(ROOT, "deployments", "testnet.json");

function loadDeployer() {
  if (!existsSync(DEPLOYER_PATH)) {
    throw new Error("Missing .testnet-deployer.json. Run 'npm run deploy:testnet' first.");
  }
  const d = JSON.parse(readFileSync(DEPLOYER_PATH, "utf8"));
  return Keypair.fromSecret(d.secret);
}

function loadManifest() {
  if (!existsSync(MANIFEST_PATH)) {
    throw new Error("Missing deployments/testnet.json. Run 'npm run deploy:testnet' first.");
  }
  return JSON.parse(readFileSync(MANIFEST_PATH, "utf8"));
}

async function simulateValidResources(server, feePayer, contractId, method, args, authConfig) {
  const [account, latest] = await Promise.all([
    server.getAccount(feePayer.publicKey()),
    server.getLatestLedger(),
  ]);
  const seq = account.sequenceNumber();
  const hostFn = xdr.HostFunction.hostFunctionTypeInvokeContract(
    new xdr.InvokeContractArgs({
      contractAddress: Address.fromString(contractId).toScAddress(),
      functionName: method,
      args,
    }),
  );
  const unsigned = new TransactionBuilder(new Account(feePayer.publicKey(), seq), {
    fee: "100000",
    networkPassphrase: Networks.TESTNET,
  })
    .addOperation(Operation.invokeHostFunction({ func: hostFn, auth: [] }))
    .setTimeout(60)
    .build();
  const sim1 = await server.simulateTransaction(unsigned);
  if (!rpc.Api.isSimulationSuccess(sim1)) {
    throw new Error(`Resource probe pass-1 failed: ${"error" in sim1 ? sim1.error : "unknown"}`);
  }
  const validUntil = latest.sequence + 100;
  const signedAuth = [];
  for (const entry of sim1.result?.auth ?? []) {
    signedAuth.push(
      await authorizeEntry(
        entry,
        async (_p, payload32) => {
          const pkSig =
            authConfig.mode === "passkey_only" || authConfig.mode === "hybrid_both"
              ? await signChallengeWithPasskey(payload32, authConfig.passkey)
              : undefined;
          const pqSig =
            authConfig.mode === "pq_only" || authConfig.mode === "hybrid_both"
              ? {
                  tier: 65,
                  signature: signWithPqKey(payload32, hexToBytes(authConfig.pqSecretKeyHex), 65),
                }
              : undefined;
          return { signatureScVal: encodeLifeboatSignature({ passkey: pkSig, pq: pqSig }) };
        },
        validUntil,
        Networks.TESTNET,
      ),
    );
  }
  const signedTx = TransactionBuilder.cloneFrom(unsigned, {
    fee: "100000",
    networkPassphrase: Networks.TESTNET,
  })
    .clearOperations()
    .addOperation(Operation.invokeHostFunction({ func: hostFn, auth: signedAuth }))
    .build();
  const sim2 = await server.simulateTransaction(signedTx);
  if (!rpc.Api.isSimulationSuccess(sim2)) {
    throw new Error(`Resource probe pass-2 failed: ${"error" in sim2 ? sim2.error : "unknown"}`);
  }
  return {
    sorobanData: sim2.transactionData.build(),
    rawAuth: sim1.result?.auth ?? [],
  };
}

async function submitExpectedFailureOnChain({
  server,
  feePayer,
  contractId,
  method,
  args,
  authConfig,
  sorobanData,
  rawAuthOverride,
  expectedErrorCode,
}) {
  // 1. Verify simulation rejects with the exact expected contract code
  let simCode = null;
  try {
    await invokeWithLifeboatAuth({
      server,
      feePayer,
      contractId,
      method,
      args,
      authConfig,
      simulateOnly: true,
    });
    throw new Error("Expected simulation to reject");
  } catch (err) {
    if (!(err instanceof SorobanPolicyError) || err.code !== expectedErrorCode) {
      throw err;
    }
    simCode = err.code;
  }

  // 2. Submit on-chain with pre-measured SorobanData so Stellar Testnet records a clickable FAILED tx hash
  const [account, latest] = await Promise.all([
    server.getAccount(feePayer.publicKey()),
    server.getLatestLedger(),
  ]);
  const hostFn = xdr.HostFunction.hostFunctionTypeInvokeContract(
    new xdr.InvokeContractArgs({
      contractAddress: Address.fromString(contractId).toScAddress(),
      functionName: method,
      args,
    }),
  );
  const unsigned = new TransactionBuilder(account, {
    fee: "100000",
    networkPassphrase: Networks.TESTNET,
  })
    .addOperation(Operation.invokeHostFunction({ func: hostFn, auth: [] }))
    .setTimeout(60)
    .build();
  let rawAuthList = rawAuthOverride;
  if (!rawAuthList) {
    const sim1 = await server.simulateTransaction(unsigned);
    if (!rpc.Api.isSimulationSuccess(sim1)) {
      throw new Error("Expected pass-1 auth recording to succeed for blocked tx");
    }
    rawAuthList = sim1.result?.auth ?? [];
  }
  const validUntil = latest.sequence + 100;
  const signedAuth = [];
  for (const entry of rawAuthList) {
    signedAuth.push(
      await authorizeEntry(
        entry,
        async (_p, payload32) => {
          const pkSig =
            authConfig.mode === "passkey_only" || authConfig.mode === "hybrid_both"
              ? await signChallengeWithPasskey(payload32, authConfig.passkey)
              : undefined;
          const pqSig =
            authConfig.mode === "pq_only" || authConfig.mode === "hybrid_both"
              ? {
                  tier: 65,
                  signature: signWithPqKey(payload32, hexToBytes(authConfig.pqSecretKeyHex), 65),
                }
              : undefined;
          return { signatureScVal: encodeLifeboatSignature({ passkey: pkSig, pq: pqSig }) };
        },
        validUntil,
        Networks.TESTNET,
      ),
    );
  }

  const failedTx = TransactionBuilder.cloneFrom(unsigned, {
    fee: "600000",
    networkPassphrase: Networks.TESTNET,
    sorobanData,
  })
    .clearOperations()
    .addOperation(Operation.invokeHostFunction({ func: hostFn, auth: signedAuth }))
    .build();
  failedTx.sign(feePayer);

  const sent = await server.sendTransaction(failedTx);
  if (sent.status === "ERROR") {
    throw new Error(`Expected PENDING failed tx, got RPC ERROR: ${JSON.stringify(sent.errorResult)}`);
  }
  for (let i = 0; i < 30; i++) {
    const res = await server.getTransaction(sent.hash);
    if (res.status === rpc.Api.GetTransactionStatus.FAILED) {
      const diagCode = extractContractErrorCode(res.diagnosticEventsXdr);
      return {
        txHash: sent.hash,
        ledger: res.ledger,
        explorerUrl: `https://stellar.expert/explorer/testnet/tx/${sent.hash}`,
        errorCode: diagCode ?? simCode,
      };
    }
    if (res.status === rpc.Api.GetTransactionStatus.SUCCESS) {
      throw new Error(`Expected FAILED tx on-chain, got SUCCESS: ${sent.hash}`);
    }
    await new Promise((r) => setTimeout(r, 1200));
  }
  throw new Error(`Timed out polling failed tx ${sent.hash}`);
}

async function main() {
  const server = createRpcServer();
  const deployer = loadDeployer();
  const manifest = loadManifest();
  const xlmSac = nativeXlmSacId();
  const funder = Keypair.random();
  const recipient = Keypair.random();

  await ensureFundedTestnetKeypair(deployer, server);
  await ensureFundedTestnetKeypair(funder, server);
  await ensureFundedTestnetKeypair(recipient, server);
  console.log("E2E deployer:", deployer.publicKey());
  console.log("E2E funder:", funder.publicKey());
  console.log("E2E recipient:", recipient.publicKey());

  const proofs = [];

  // 1. Standalone reusable ML-DSA-65 verifier
  const sampleDigest = randomBytes(32);
  const pqKp = generatePqKeypair(65);
  const sampleSig = signWithPqKey(sampleDigest, pqKp.secretKey, 65);
  console.log("1. Invoking standalone mldsa-verifier.verify_65...");
  const verifierTx = await submitStandardInvocation({
    server,
    feePayer: deployer,
    contractId: manifest.contracts.mldsaVerifier.contractId,
    method: "verify_65",
    args: [
      xdr.ScVal.scvBytes(Buffer.from(pqKp.publicKey)),
      xdr.ScVal.scvBytes(sampleDigest),
      xdr.ScVal.scvBytes(Buffer.from(sampleSig)),
      xdr.ScVal.scvBytes(Buffer.from(AUTH_CONTEXT_BYTES)),
    ],
  });
  proofs.push({
    step: 1,
    vaultGroup: "verifier",
    label: "Standalone ML-DSA-65 Verifier",
    category: "ON_CHAIN_TX",
    txHash: verifierTx.hash,
    ledger: verifierTx.ledger,
    explorerUrl: verifierTx.explorerUrl,
    summary: "Verified 3,309-byte FIPS 204 signature in Protocol 30 host",
  });

  // 2. Deploy Primary Showcase Vault via Factory
  const passkey1 = createVirtualPasskey("Primary Treasury Passkey");
  console.log("2. Deploying primary Lifeboat vault via factory...");
  const { vaultAddress: primaryVault, receipt: deployVaultTx } = await deployVaultViaFactory({
    server,
    feePayer: deployer,
    factoryId: manifest.contracts.lifeboatFactory.contractId,
    salt32: randomBytes(32),
    passkeyPubkey65: hexToBytes(passkey1.pubkeyHex),
    passkeyCredId: hexToBytes(passkey1.credIdHex),
    pqTier: 65,
    pqPublicKey: pqKp.publicKey,
    dailyLimitStroops: xlmToStroops(100),
    windowSecs: 86_400,
    recoveryDelaySecs: 90,
    guardianCooldownSecs: 300,
  });
  console.log("Primary vault:", primaryVault);
  proofs.push({
    step: 2,
    vaultGroup: "primary",
    vaultAddress: primaryVault,
    label: "Deploy Primary Vault (Factory)",
    category: "ON_CHAIN_TX",
    txHash: deployVaultTx.hash,
    ledger: deployVaultTx.ledger,
    explorerUrl: deployVaultTx.explorerUrl,
    summary: "100 XLM/24h passkey limit, 90s recovery delay, 300s guardian cooldown",
  });

  // 3. Fund Primary Vault with 5,000 XLM
  console.log("3. Funding primary vault with 5,000 XLM...");
  const fundTx = await submitStandardInvocation({
    server,
    feePayer: funder,
    contractId: xlmSac,
    method: "transfer",
    args: [
      Address.fromString(funder.publicKey()).toScVal(),
      Address.fromString(primaryVault).toScVal(),
      encodeI128(xlmToStroops(5000)),
    ],
  });
  proofs.push({
    step: 3,
    vaultGroup: "primary",
    vaultAddress: primaryVault,
    label: "Fund Primary Vault (5,000 XLM)",
    category: "ON_CHAIN_TX",
    txHash: fundTx.hash,
    ledger: fundTx.ledger,
    explorerUrl: fundTx.explorerUrl,
    summary: "Transferred 5,000 XLM into smart account via Native SAC",
  });

  // 4. Tier-1 Operational Transfer: 45 XLM with Passkey ONLY
  console.log("4. Executing Tier-1 45 XLM transfer (Passkey ONLY)...");
  const tier1Tx = await invokeWithLifeboatAuth({
    server,
    feePayer: deployer,
    contractId: xlmSac,
    method: "transfer",
    args: [
      Address.fromString(primaryVault).toScVal(),
      Address.fromString(recipient.publicKey()).toScVal(),
      encodeI128(xlmToStroops(45)),
    ],
    authConfig: { vaultAddress: primaryVault, mode: "passkey_only", passkey: passkey1 },
  });
  proofs.push({
    step: 4,
    vaultGroup: "primary",
    vaultAddress: primaryVault,
    label: "Tier-1 Operational Transfer (45 XLM, Passkey Only)",
    category: "ON_CHAIN_TX",
    txHash: tier1Tx.hash,
    ledger: tier1Tx.ledger,
    explorerUrl: tier1Tx.explorerUrl,
    summary: "secp256r1 WebAuthn verified; remaining allowance 55 / 100 XLM",
  });

  // 5. Policy Guard Proof A (On-Chain Failed TX): 2,500 XLM Passkey-Only -> #7 QuantumCoSignRequired
  console.log("5. Submitting on-chain Policy Guard rejection for 2,500 XLM Passkey-only...");
  const transferFootprint = await simulateValidResources(
    server,
    deployer,
    xlmSac,
    "transfer",
    [
      Address.fromString(primaryVault).toScVal(),
      Address.fromString(recipient.publicKey()).toScVal(),
      encodeI128(xlmToStroops(1)),
    ],
    { vaultAddress: primaryVault, mode: "passkey_only", passkey: passkey1 },
  );
  const blockTransfer = await submitExpectedFailureOnChain({
    server,
    feePayer: deployer,
    contractId: xlmSac,
    method: "transfer",
    args: [
      Address.fromString(primaryVault).toScVal(),
      Address.fromString(recipient.publicKey()).toScVal(),
      encodeI128(xlmToStroops(2500)),
    ],
    authConfig: { vaultAddress: primaryVault, mode: "passkey_only", passkey: passkey1 },
    sorobanData: transferFootprint.sorobanData,
    expectedErrorCode: 7,
  });
  proofs.push({
    step: 5,
    vaultGroup: "primary",
    vaultAddress: primaryVault,
    label: "Policy Guard: 2,500 XLM Passkey-Only Rejected On-Chain",
    category: "POLICY_BLOCK",
    txHash: blockTransfer.txHash,
    ledger: blockTransfer.ledger,
    explorerUrl: blockTransfer.explorerUrl,
    errorCode: 7,
    errorName: "QuantumCoSignRequired",
    summary: "On-chain FAILED tx rejected by __check_auth (#7 QuantumCoSignRequired)",
  });

  // 6. Policy Guard Proof B (On-Chain Failed TX): approve(1 XLM) Passkey-Only -> #7 QuantumCoSignRequired
  console.log("6. Submitting on-chain Policy Guard rejection for token approve() bypass...");
  const latestForApprove = await server.getLatestLedger();
  const approveArgs = [
    Address.fromString(primaryVault).toScVal(),
    Address.fromString(recipient.publicKey()).toScVal(),
    encodeI128(xlmToStroops(1)),
    xdr.ScVal.scvU32(latestForApprove.sequence + 10_000),
  ];
  const approveFootprint = await simulateValidResources(
    server,
    deployer,
    xlmSac,
    "approve",
    approveArgs,
    {
      vaultAddress: primaryVault,
      mode: "hybrid_both",
      passkey: passkey1,
      pqSecretKeyHex: pqKp.secretKeyHex,
      pqTier: 65,
    },
  );
  const blockApprove = await submitExpectedFailureOnChain({
    server,
    feePayer: deployer,
    contractId: xlmSac,
    method: "approve",
    args: approveArgs,
    authConfig: { vaultAddress: primaryVault, mode: "passkey_only", passkey: passkey1 },
    sorobanData: approveFootprint.sorobanData,
    expectedErrorCode: 7,
  });
  proofs.push({
    step: 6,
    vaultGroup: "primary",
    vaultAddress: primaryVault,
    label: "Policy Guard: Token approve() Bypass Blocked On-Chain",
    category: "POLICY_BLOCK",
    txHash: blockApprove.txHash,
    ledger: blockApprove.ledger,
    explorerUrl: blockApprove.explorerUrl,
    errorCode: 7,
    errorName: "QuantumCoSignRequired",
    summary: "On-chain FAILED tx proved approve() requires ML-DSA-65 co-sign",
  });

  // 7. Tier-2 Treasury Settlement: 2,500 XLM with Passkey + ML-DSA-65
  console.log("7. Executing Tier-2 2,500 XLM transfer (Passkey + ML-DSA-65 Co-Sign)...");
  const tier2Tx = await invokeWithLifeboatAuth({
    server,
    feePayer: deployer,
    contractId: xlmSac,
    method: "transfer",
    args: [
      Address.fromString(primaryVault).toScVal(),
      Address.fromString(recipient.publicKey()).toScVal(),
      encodeI128(xlmToStroops(2500)),
    ],
    authConfig: {
      vaultAddress: primaryVault,
      mode: "hybrid_both",
      passkey: passkey1,
      pqSecretKeyHex: pqKp.secretKeyHex,
      pqTier: 65,
    },
  });
  const afterTier2 = await getVaultStatus(primaryVault, server);
  if (afterTier2.remainingAllowanceStroops !== xlmToStroops(55)) {
    throw new Error("Tier-2 co-signed transfer should preserve Tier-1 operational allowance");
  }
  proofs.push({
    step: 7,
    vaultGroup: "primary",
    vaultAddress: primaryVault,
    label: "Tier-2 Treasury Transfer (2,500 XLM, Passkey + ML-DSA-65)",
    category: "ON_CHAIN_TX",
    txHash: tier2Tx.hash,
    ledger: tier2Tx.ledger,
    explorerUrl: tier2Tx.explorerUrl,
    summary: "Verified secp256r1 (64 B) + ML-DSA-65 (3,309 B); Tier-1 allowance preserved at 55 XLM",
  });

  // 8. Emergency Cancel Defense on Primary Vault: PQ Initiate -> Passkey Cancel -> Cooldown Block On-Chain
  const attackerReplacement = createVirtualPasskey("Unauthorized Replacement Passkey");
  const initArgs = [
    encodePasskeySigner(
      hexToBytes(attackerReplacement.pubkeyHex),
      hexToBytes(attackerReplacement.credIdHex),
    ),
  ];
  const initFootprint = await simulateValidResources(
    server,
    deployer,
    primaryVault,
    "initiate_recovery",
    initArgs,
    { vaultAddress: primaryVault, mode: "pq_only", pqSecretKeyHex: pqKp.secretKeyHex, pqTier: 65 },
  );
  console.log("8a. Initiating recovery on primary vault (ML-DSA-65 ONLY)...");
  const initPrimaryTx = await invokeWithLifeboatAuth({
    server,
    feePayer: deployer,
    contractId: primaryVault,
    method: "initiate_recovery",
    args: initArgs,
    authConfig: {
      vaultAddress: primaryVault,
      mode: "pq_only",
      pqSecretKeyHex: pqKp.secretKeyHex,
      pqTier: 65,
    },
  });
  proofs.push({
    step: 8,
    vaultGroup: "primary",
    vaultAddress: primaryVault,
    label: "Emergency Recovery Initiated (ML-DSA-65 Only)",
    category: "ON_CHAIN_TX",
    txHash: initPrimaryTx.hash,
    ledger: initPrimaryTx.ledger,
    explorerUrl: initPrimaryTx.explorerUrl,
    summary: "Quantum key started 90s recovery countdown without passkey",
  });

  console.log("8b. Cancelling recovery with primary Passkey ONLY...");
  const cancelTx = await invokeWithLifeboatAuth({
    server,
    feePayer: deployer,
    contractId: primaryVault,
    method: "cancel_recovery",
    args: [],
    authConfig: { vaultAddress: primaryVault, mode: "passkey_only", passkey: passkey1 },
  });
  proofs.push({
    step: 9,
    vaultGroup: "primary",
    vaultAddress: primaryVault,
    label: "Owner Cancelled Recovery (Passkey Only) + Cooldown Armed",
    category: "ON_CHAIN_TX",
    txHash: cancelTx.hash,
    ledger: cancelTx.ledger,
    explorerUrl: cancelTx.explorerUrl,
    summary: "Cancelled pending swap and locked recovery for 300s guardian cooldown",
  });

  console.log("8c. Submitting on-chain cooldown block (#15 RecoveryInCooldown)...");
  const blockCooldown = await submitExpectedFailureOnChain({
    server,
    feePayer: deployer,
    contractId: primaryVault,
    method: "initiate_recovery",
    args: initArgs,
    authConfig: {
      vaultAddress: primaryVault,
      mode: "pq_only",
      pqSecretKeyHex: pqKp.secretKeyHex,
      pqTier: 65,
    },
    sorobanData: initFootprint.sorobanData,
    rawAuthOverride: initFootprint.rawAuth,
    expectedErrorCode: 15,
  });
  proofs.push({
    step: 10,
    vaultGroup: "primary",
    vaultAddress: primaryVault,
    label: "Cooldown Guard: Immediate PQ Re-Attack Blocked On-Chain",
    category: "POLICY_BLOCK",
    txHash: blockCooldown.txHash,
    ledger: blockCooldown.ledger,
    explorerUrl: blockCooldown.explorerUrl,
    errorCode: 15,
    errorName: "RecoveryInCooldown",
    summary: "On-chain FAILED tx rejected by guardian cooldown (#15 RecoveryInCooldown)",
  });

  // 9. Complete Lost-Device Recovery E2E on Second Vault (15s demo timelock)
  const lostPasskey = createVirtualPasskey("Lost Phone Passkey");
  const replacementPasskey = createVirtualPasskey("Replacement Hardware Passkey");
  const recoveryPq = generatePqKeypair(65);
  console.log("9a. Deploying second vault (15s demo timelock) for full finalization proof...");
  const { vaultAddress: recoveryVault, receipt: deployRecVaultTx } = await deployVaultViaFactory({
    server,
    feePayer: deployer,
    factoryId: manifest.contracts.lifeboatFactory.contractId,
    salt32: randomBytes(32),
    passkeyPubkey65: hexToBytes(lostPasskey.pubkeyHex),
    passkeyCredId: hexToBytes(lostPasskey.credIdHex),
    pqTier: 65,
    pqPublicKey: recoveryPq.publicKey,
    dailyLimitStroops: xlmToStroops(100),
    windowSecs: 86_400,
    recoveryDelaySecs: 15,
    guardianCooldownSecs: 15,
  });
  proofs.push({
    step: 11,
    vaultGroup: "recovery",
    vaultAddress: recoveryVault,
    label: "Deploy Recovery Demo Vault (15s Timelock)",
    category: "ON_CHAIN_TX",
    txHash: deployRecVaultTx.hash,
    ledger: deployRecVaultTx.ledger,
    explorerUrl: deployRecVaultTx.explorerUrl,
    summary: "Short 15s demo delay configured at deploy so full rotation runs under 30s",
  });

  const fundRecTx = await submitStandardInvocation({
    server,
    feePayer: funder,
    contractId: xlmSac,
    method: "transfer",
    args: [
      Address.fromString(funder.publicKey()).toScVal(),
      Address.fromString(recoveryVault).toScVal(),
      encodeI128(xlmToStroops(500)),
    ],
  });
  proofs.push({
    step: 12,
    vaultGroup: "recovery",
    vaultAddress: recoveryVault,
    label: "Fund Recovery Demo Vault (500 XLM)",
    category: "ON_CHAIN_TX",
    txHash: fundRecTx.hash,
    ledger: fundRecTx.ledger,
    explorerUrl: fundRecTx.explorerUrl,
    summary: "Seeded recovery test vault via Native SAC",
  });

  console.log("9b. Initiating 15s lost-device recovery (ML-DSA-65 ONLY)...");
  const recInitTx = await invokeWithLifeboatAuth({
    server,
    feePayer: deployer,
    contractId: recoveryVault,
    method: "initiate_recovery",
    args: [
      encodePasskeySigner(
        hexToBytes(replacementPasskey.pubkeyHex),
        hexToBytes(replacementPasskey.credIdHex),
      ),
    ],
    authConfig: {
      vaultAddress: recoveryVault,
      mode: "pq_only",
      pqSecretKeyHex: recoveryPq.secretKeyHex,
      pqTier: 65,
    },
  });
  proofs.push({
    step: 13,
    vaultGroup: "recovery",
    vaultAddress: recoveryVault,
    label: "Initiate Lost-Device Recovery (ML-DSA-65 Only)",
    category: "ON_CHAIN_TX",
    txHash: recInitTx.hash,
    ledger: recInitTx.ledger,
    explorerUrl: recInitTx.explorerUrl,
    summary: "Proposed replacement passkey with ML-DSA-65 signature",
  });

  console.log("Waiting 20s for Testnet ledger timestamp to clear 15s recovery timelock...");
  await new Promise((r) => setTimeout(r, 20_000));

  console.log("9c. Finalizing recovery permissionlessly...");
  const finalizeTx = await submitStandardInvocation({
    server,
    feePayer: deployer,
    contractId: recoveryVault,
    method: "finalize_recovery",
    args: [],
  });
  proofs.push({
    step: 14,
    vaultGroup: "recovery",
    vaultAddress: recoveryVault,
    label: "Finalize Passkey Rotation (Permissionless)",
    category: "ON_CHAIN_TX",
    txHash: finalizeTx.hash,
    ledger: finalizeTx.ledger,
    explorerUrl: finalizeTx.explorerUrl,
    summary: "Swapped active passkey after 15s timelock elapsed",
  });

  console.log("9d. Spending 20 XLM from recovered vault with NEW replacement passkey...");
  const postRecoveryTx = await invokeWithLifeboatAuth({
    server,
    feePayer: deployer,
    contractId: xlmSac,
    method: "transfer",
    args: [
      Address.fromString(recoveryVault).toScVal(),
      Address.fromString(recipient.publicKey()).toScVal(),
      encodeI128(xlmToStroops(20)),
    ],
    authConfig: {
      vaultAddress: recoveryVault,
      mode: "passkey_only",
      passkey: replacementPasskey,
    },
  });
  proofs.push({
    step: 15,
    vaultGroup: "recovery",
    vaultAddress: recoveryVault,
    label: "Post-Recovery Spend with Replacement Passkey (20 XLM)",
    category: "ON_CHAIN_TX",
    txHash: postRecoveryTx.hash,
    ledger: postRecoveryTx.ledger,
    explorerUrl: postRecoveryTx.explorerUrl,
    summary: "Replacement passkey controls recovered vault; previous passkey revoked",
  });

  await submitStandardInvocation({
    server,
    feePayer: deployer,
    contractId: primaryVault,
    method: "extend_account_ttl",
    args: [],
  });
  await submitStandardInvocation({
    server,
    feePayer: deployer,
    contractId: recoveryVault,
    method: "extend_account_ttl",
    args: [],
  });

  const primaryBalance = await getXlmBalanceStroops(primaryVault, server);
  const recoveryBalance = await getXlmBalanceStroops(recoveryVault, server);

  const report = {
    network: "testnet",
    verifiedAt: new Date().toISOString(),
    contracts: manifest.contracts,
    showcasePrimaryVault: {
      address: primaryVault,
      balanceXlm: stroopsToXlm(primaryBalance),
      dailyLimitXlm: "100",
      spentTodayXlm: "45",
      remainingAllowanceXlm: "55",
      recoveryDelaySecs: 90,
      guardianCooldownSecs: 300,
      pqTier: 65,
    },
    showcaseRecoveryVault: {
      address: recoveryVault,
      balanceXlm: stroopsToXlm(recoveryBalance),
      recoveryDelaySecs: 15,
      guardianCooldownSecs: 15,
      pqTier: 65,
    },
    recipientPublicKey: recipient.publicKey(),
    proofs,
  };

  for (const dir of [resolve(ROOT, "deployments"), resolve(ROOT, "src", "deployments")]) {
    mkdirSync(dir, { recursive: true });
    writeFileSync(resolve(dir, "testnet-proofs.json"), JSON.stringify(report, null, 2));
  }

  console.log("E2E_TESTNET_ALL_PROOFS_VERIFIED:", proofs.length, "steps passed.");
}

main().catch((err) => {
  console.error("e2e-testnet failed:", err);
  process.exit(1);
});

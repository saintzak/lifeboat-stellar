import { createHash } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import {
  Account,
  Address,
  authorizeEntry,
  Networks,
  Operation,
  rpc,
  scValToNative,
  TransactionBuilder,
  xdr,
} from "@stellar/stellar-sdk";
import { generatePqKeypair, signWithPqKey } from "../src/lib/crypto/pq.ts";
import { createVirtualPasskey, hexToBytes } from "../src/lib/crypto/webauthn.ts";
import {
  createRpcServer,
  extractContractErrorCode,
  getVaultStatusV2,
  nativeXlmSacId,
  predictVaultAddressViaFactory,
  READONLY_SOURCE_G,
  simulateReadOnly,
  SorobanPolicyError,
  TESTNET_RPC_URL,
} from "../src/lib/soroban/lifeboatClient.ts";
import { encodeLifeboatSignature, encodePasskeySignerV2 } from "../src/lib/soroban/scval.ts";

const ROOT = resolve(import.meta.dirname, "..");
const PROOFS_PATH = resolve(ROOT, "src", "deployments", "testnet-proofs.json");
const HORIZON_URL = "https://horizon-testnet.stellar.org";
const REQUEST_TIMEOUT_MS = 15_000;

async function retry(fn, attempts = 3) {
  for (let attempt = 1; ; attempt++) {
    try {
      return await fn();
    } catch (err) {
      if (attempt === attempts) throw err;
      await new Promise((r) => setTimeout(r, 1200 * attempt));
    }
  }
}

async function fetchRpcHealth() {
  const res = await fetch(TESTNET_RPC_URL, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "getHealth" }),
    signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
  });
  if (!res.ok) {
    throw new Error(`RPC getHealth HTTP ${res.status}`);
  }
  const body = await res.json();
  if (!body.result) {
    throw new Error(`Unexpected getHealth response: ${JSON.stringify(body)}`);
  }
  return body.result;
}

async function fetchHorizonTx(hash) {
  return retry(async () => {
    const res = await fetch(`${HORIZON_URL}/transactions/${hash}`, {
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    });
    if (!res.ok) {
      throw new Error(`Horizon GET /transactions/${hash} failed with HTTP ${res.status}`);
    }
    return res.json();
  });
}

async function verifyEmptyAuthInitiateRecoveryFailsWith7(server, mainVaultId) {
  const pkDummy = createVirtualPasskey("EmptyAuthProbe");
  const newPasskeyArg = encodePasskeySignerV2({
    pubkey65: hexToBytes(pkDummy.pubkeyHex),
    credId: hexToBytes(pkDummy.credIdHex),
    rpIdHash32: new Uint8Array(32),
    requireUv: true,
  });

  const buildInitiateTx = () => {
    const account = new Account(READONLY_SOURCE_G, "0");
    const hostFn = xdr.HostFunction.hostFunctionTypeInvokeContract(
      new xdr.InvokeContractArgs({
        contractAddress: Address.fromString(mainVaultId).toScAddress(),
        functionName: "initiate_recovery",
        args: [newPasskeyArg],
      }),
    );
    return new TransactionBuilder(account, {
      fee: "100",
      networkPassphrase: Networks.TESTNET,
    })
      .addOperation(Operation.invokeHostFunction({ func: hostFn, auth: [] }))
      .setTimeout(30)
      .build();
  };

  // Pass 1 discovers the Soroban authorization entry for the target vault contract.
  const sim1 = await server.simulateTransaction(buildInitiateTx());
  if (!rpc.Api.isSimulationSuccess(sim1) || !sim1.result?.auth?.length) {
    throw new Error("Expected initiate_recovery Pass-1 simulation to surface auth footprint");
  }

  const latest = await server.getLatestLedger();
  const validUntil = latest.sequence + 100;
  const emptySignedAuth = await Promise.all(
    sim1.result.auth.map((entry) =>
      authorizeEntry(
        entry,
        async () => ({ signatureScVal: encodeLifeboatSignature({}) }),
        validUntil,
        Networks.TESTNET,
      ),
    ),
  );

  const account2 = new Account(READONLY_SOURCE_G, "0");
  const hostFn2 = xdr.HostFunction.hostFunctionTypeInvokeContract(
    new xdr.InvokeContractArgs({
      contractAddress: Address.fromString(mainVaultId).toScAddress(),
      functionName: "initiate_recovery",
      args: [newPasskeyArg],
    }),
  );
  const tx2 = new TransactionBuilder(account2, {
    fee: "100",
    networkPassphrase: Networks.TESTNET,
  })
    .addOperation(Operation.invokeHostFunction({ func: hostFn2, auth: emptySignedAuth }))
    .setTimeout(30)
    .build();

  // Pass 2 executes __check_auth on Testnet RPC with empty keys (passkey: None, pq: None).
  const sim2 = await server.simulateTransaction(tx2);
  if (rpc.Api.isSimulationSuccess(sim2)) {
    throw new Error("Security failure: unauthenticated initiate_recovery unexpectedly succeeded");
  }
  const errText = "error" in sim2 ? String(sim2.error) : "";
  const parsed = new SorobanPolicyError(errText, "events" in sim2 ? sim2.events : undefined, "lifeboat");
  if (parsed.code !== 7) {
    throw new Error(`Expected contract error #7 (QuantumCoSignRequired), got ${parsed.code ?? errText}`);
  }
  return parsed.code;
}

async function main() {
  if (!existsSync(PROOFS_PATH)) {
    throw new Error("Missing src/deployments/testnet-proofs.json");
  }
  const manifest = JSON.parse(readFileSync(PROOFS_PATH, "utf8"));
  const server = createRpcServer();

  let rpcError = null;
  try {
    const health = await retry(fetchRpcHealth);
    console.log(
      `RPC_HEALTH: status=${health.status} latestLedger=${health.latestLedger} oldestLedger=${health.oldestLedger} retentionWindow=${health.ledgerRetentionWindow}`,
    );
  } catch (err) {
    rpcError = err;
    console.warn(`RPC_UNREACHABLE: ${err.message}. Checking the recorded proofs through Horizon only.`);
  }
  const useHorizon = rpcError !== null || process.env.FORCE_HORIZON === "1";

  // 1. Verify every recorded on-chain tx hash (Soroban RPC inside retention window, Horizon archival fallback beyond it)
  let rpcCount = 0;
  let horizonCount = 0;
  for (const item of manifest.proofs) {
    let tx = null;
    if (!useHorizon) {
      tx = await retry(() => server.getTransaction(item.txHash)).catch((err) => {
        console.warn(`RPC lookup failed for Step ${item.step} (${err.message}); using Horizon.`);
        return null;
      });
    }

    if (tx && tx.status !== rpc.Api.GetTransactionStatus.NOT_FOUND) {
      if (tx.ledger !== item.ledger) {
        throw new Error(`Ledger mismatch on Step ${item.step}: expected ${item.ledger}, got ${tx.ledger}`);
      }
      if (item.category === "ON_CHAIN_TX") {
        if (tx.status !== rpc.Api.GetTransactionStatus.SUCCESS) {
          throw new Error(`Expected SUCCESS for Step ${item.step} (${item.txHash}), got ${tx.status}`);
        }
      } else if (item.category === "POLICY_BLOCK") {
        if (tx.status !== rpc.Api.GetTransactionStatus.FAILED) {
          throw new Error(`Expected FAILED for Step ${item.step} (${item.txHash}), got ${tx.status}`);
        }
        if (item.errorCode !== undefined) {
          const diag = extractContractErrorCode(tx.diagnosticEventsXdr);
          if (diag !== item.errorCode) {
            throw new Error(
              `Diagnostic error code mismatch on Step ${item.step}: expected #${item.errorCode}, got ${String(diag)}`,
            );
          }
        }
      }
      rpcCount++;
      console.log(`CHECK_PROOF #${String(item.step).padStart(2, "0")} [RPC] L${item.ledger} ${item.category}`);
    } else {
      const hTx = await fetchHorizonTx(item.txHash);
      if (Number(hTx.ledger) !== item.ledger) {
        throw new Error(`Horizon ledger mismatch on Step ${item.step}: expected ${item.ledger}, got ${hTx.ledger}`);
      }
      if (item.category === "ON_CHAIN_TX") {
        if (hTx.successful !== true) {
          throw new Error(`Horizon expected successful=true for Step ${item.step} (${item.txHash})`);
        }
      } else if (item.category === "POLICY_BLOCK") {
        if (hTx.successful !== false) {
          throw new Error(`Horizon expected successful=false for Step ${item.step} (${item.txHash})`);
        }
        const txResult = xdr.TransactionResult.fromXDR(hTx.result_xdr, "base64");
        if (txResult.result?.type !== "txFailed") {
          throw new Error(`Horizon XDR result expected txFailed for Step ${item.step}, got ${String(txResult.result?.type)}`);
        }
        const op0Tr = txResult.result?.results?.[0]?.tr;
        const trappedType = op0Tr?.invokeHostFunctionResult?.type;
        if (trappedType !== "invokeHostFunctionTrapped") {
          throw new Error(
            `Horizon expected invokeHostFunctionTrapped for Step ${item.step}, got ${String(trappedType)}`,
          );
        }
      }
      horizonCount++;
      const caveat =
        item.category === "POLICY_BLOCK"
          ? " (txFailed + invokeHostFunctionTrapped; error code not in Horizon JSON, see explorer)"
          : "";
      console.log(`CHECK_PROOF #${String(item.step).padStart(2, "0")} [HORIZON] L${item.ledger} ${item.category}${caveat}`);
    }
  }
  console.log(
    `VERIFIED_MANIFEST_TXS: ${rpcCount + horizonCount}/${manifest.proofs.length} proofs confirmed (RPC=${rpcCount}, HORIZON=${horizonCount}).`,
  );
  if (horizonCount > 0) {
    console.log("HORIZON_CAVEAT: Horizon verifies ledger, successful=false, and txFailed/invokeHostFunctionTrapped XDR; inspect Stellar Expert links for diagnostic contract error numbers.");
  }

  if (rpcError) {
    throw new Error(
      `RPC is unreachable (${rpcError.message}), so the live vault states and policy probes were NOT checked. Run again later.`,
    );
  }

  // 2. Verify live Testnet contract states for showcase vaults
  const mainStatus = await getVaultStatusV2(manifest.showcaseVaults.main.address, server);
  const recStatus = await getVaultStatusV2(manifest.showcaseVaults.recovery.address, server);
  if (mainStatus.version !== 2) {
    throw new Error(`Unexpected Main vault version: ${mainStatus.version}`);
  }
  if (mainStatus.frozen) {
    console.warn("WARNING: Main vault is frozen. Its test passkey is public, so anyone can do this. Recorded proofs are unaffected.");
  }
  if (!recStatus.frozen) {
    throw new Error("Expected recovery vault to remain frozen post-finalize");
  }
  console.log(`VERIFIED_SHOWCASE_STATES: main ${mainStatus.frozen ? "frozen" : "unfrozen"} v2, recovery frozen+recovered v2.`);

  // 3. Zero-secret live RPC probes (mldsa-verifier return value, bound-salt predict_address, live #7 __check_auth)
  const verifierId = manifest.contracts.mldsaVerifier.contractId;
  const payload = new Uint8Array(createHash("sha256").update("verify-blocks:probe:v2").digest());
  const probeKp = generatePqKeypair(
    65,
    new Uint8Array(createHash("sha256").update("verify-blocks:pq:v2").digest()),
  );
  const sig65 = signWithPqKey(payload, probeKp.secretKey, 65);
  const verifyRet = await simulateReadOnly(server, verifierId, "verify_payload_65", [
    xdr.ScVal.scvBytes(probeKp.publicKey),
    xdr.ScVal.scvBytes(payload),
    xdr.ScVal.scvBytes(sig65),
  ]);
  if (scValToNative(verifyRet) !== true) {
    throw new Error(`Expected verify_payload_65 === true, got ${String(scValToNative(verifyRet))}`);
  }

  const pkProbe = createVirtualPasskey("Probe");
  const commonParams = {
    server,
    factoryId: manifest.contracts.lifeboatFactory.contractId,
    salt32: new Uint8Array(32).fill(0x09),
    passkeyPubkey65: hexToBytes(pkProbe.pubkeyHex),
    passkeyCredId: hexToBytes(pkProbe.credIdHex),
    pqTier: 65,
    pqPublicKey: probeKp.publicKey,
    spendToken: nativeXlmSacId(),
    windowSecs: 86_400,
    recoveryDelaySecs: 60,
    lifeboatDelaySecs: 60,
    lifeboatAddress: manifest.showcaseVaults.main.lifeboatAddress,
  };
  const addr100 = await predictVaultAddressViaFactory({ ...commonParams, dailyLimitStroops: 100_0000000n });
  const addr200 = await predictVaultAddressViaFactory({ ...commonParams, dailyLimitStroops: 200_0000000n });
  if (!addr100.startsWith("C") || addr100 === addr200) {
    throw new Error(`Invalid or colliding factory predicted addresses: ${addr100} vs ${addr200}`);
  }

  const authCode = await verifyEmptyAuthInitiateRecoveryFailsWith7(
    server,
    manifest.showcaseVaults.main.address,
  );
  console.log(`ALL_POLICY_BLOCK_PROBES_VERIFIED (verifier=true, predict_address=${addr100.slice(0, 6)}!=${addr200.slice(0, 6)}, unauth_initiate_recovery=#${authCode})`);
}

main().catch((err) => {
  console.error("verify-blocks failed:", err);
  process.exit(1);
});

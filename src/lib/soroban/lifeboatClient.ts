import {
  Account,
  Address,
  Asset,
  authorizeEntry,
  inspectAuthEntry,
  Keypair,
  Networks,
  Operation,
  rpc,
  scValToNative,
  TransactionBuilder,
  xdr,
} from "@stellar/stellar-sdk";
import { signWithPqKey, type PqTier } from "../crypto/pq.ts";
import {
  hexToBytes,
  signChallengeWithPasskey,
  type PasskeyIdentity,
  type WebAuthnAssertion,
} from "../crypto/webauthn.ts";
import {
  decodeAccountStatus,
  encodeI128,
  encodeLifeboatSignature,
  encodePasskeySigner,
  encodePqPublicKey,
  type AccountStatusView,
} from "./scval.ts";

export const TESTNET_RPC_URL = "https://soroban-testnet.stellar.org";
export const FRIENDBOT_URL = "https://friendbot.stellar.org";
export const READONLY_SOURCE_G = "GAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAWHF";

export const LIFEBOAT_ERROR_MAP: Record<number, { name: string; summary: string }> = {
  1: { name: "InvalidConfig", summary: "Policy config parameter out of valid bounds." },
  2: { name: "InvalidPasskeyFormat", summary: "Passkey must be 65-byte uncompressed SEC-1." },
  3: { name: "EmptyAuthContexts", summary: "Authorization context list cannot be empty." },
  4: { name: "BatchedSelfCallForbidden", summary: "Self-administration calls cannot be batched." },
  5: { name: "ForbiddenSelfCall", summary: "Unknown self-invocation rejected by vault." },
  6: { name: "MissingPasskeySig", summary: "Primary WebAuthn Passkey signature is required." },
  7: {
    name: "QuantumCoSignRequired",
    summary: "Daily passkey limit exceeded or privileged call — ML-DSA Quantum Key co-sign required.",
  },
  8: { name: "PqTierMismatch", summary: "ML-DSA signature tier does not match vault key tier." },
  9: { name: "WebAuthnAuthDataTooShort", summary: "authenticatorData must be at least 37 bytes." },
  10: { name: "WebAuthnUserNotPresent", summary: "WebAuthn UP (user present) flag is missing." },
  11: { name: "WebAuthnChallengeMismatch", summary: "WebAuthn challenge did not bind auth payload." },
  12: { name: "RecoveryAlreadyPending", summary: "A quantum recovery countdown is already active." },
  13: { name: "NoPendingRecovery", summary: "No active pending recovery to cancel or finalize." },
  14: { name: "RecoveryTimelockActive", summary: "Recovery timelock countdown has not expired yet." },
  15: {
    name: "RecoveryInCooldown",
    summary: "Guardian cooldown active after cancellation — new recovery blocked.",
  },
  16: { name: "MathOverflow", summary: "Arithmetic overflow in spend calculation." },
};

export function extractContractErrorCode(events: unknown): number | null {
  const seen = new Set<object>();
  const walk = (node: unknown): number | null => {
    if (!node || typeof node !== "object") return null;
    if (seen.has(node)) return null;
    seen.add(node);
    const rec = node as Record<string, unknown>;
    if (rec.type === "sceContract" && rec.contractCode !== undefined) {
      return Number(rec.contractCode);
    }
    if (Array.isArray(node)) {
      for (const item of node) {
        const found = walk(item);
        if (found !== null) return found;
      }
      return null;
    }
    for (const key of ["event", "body", "v0", "topics", "data", "vec", "error", "val"]) {
      if (key in rec) {
        const found = walk(rec[key]);
        if (found !== null) return found;
      }
    }
    return null;
  };
  return walk(events);
}

export class SorobanPolicyError extends Error {
  readonly code: number | null;
  readonly errorName: string;
  readonly rawError: string;

  constructor(rawError: string, events?: unknown, mapLifeboatErrors = false) {
    const match = rawError.match(/Error\(Contract,\s*#(\d+)\)/);
    const code = match ? Number.parseInt(match[1], 10) : extractContractErrorCode(events);
    const mapped = mapLifeboatErrors && code ? LIFEBOAT_ERROR_MAP[code] : undefined;
    const errorName = mapped?.name ?? (code ? `ContractError#${code}` : "SimulationRejected");
    const msg = mapped ? `#${code} ${mapped.name}: ${mapped.summary}` : rawError;
    super(msg);
    this.code = code;
    this.errorName = errorName;
    this.rawError = rawError;
  }
}

export interface TxReceipt {
  hash: string;
  ledger: number;
  feeChargedStroops: string;
  explorerUrl: string;
  returnValue?: unknown;
}

export type SignerPolicyMode = "passkey_only" | "pq_only" | "hybrid_both";

export function nativeXlmSacId(): string {
  return Asset.native().contractId(Networks.TESTNET);
}

export function createRpcServer(rpcUrl = TESTNET_RPC_URL): rpc.Server {
  return new rpc.Server(rpcUrl);
}

async function withRpcRetry<T>(fn: () => Promise<T>): Promise<T> {
  let lastErr: unknown;
  for (let i = 0; i < 3; i++) {
    try {
      return await fn();
    } catch (err) {
      if (err instanceof SorobanPolicyError) {
        throw err;
      }
      lastErr = err;
      if (i < 2) {
        await new Promise((r) => setTimeout(r, 1200 * (i + 1)));
      }
    }
  }
  throw lastErr;
}

export async function ensureFundedTestnetKeypair(
  kp: Keypair,
  server = createRpcServer(),
): Promise<boolean> {
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      await server.getAccount(kp.publicKey());
      return false;
    } catch {
      if (attempt === 0) {
        await new Promise((r) => setTimeout(r, 400));
      }
    }
  }
  let lastFetchErr: unknown = null;
  for (let tryNum = 0; tryNum < 3; tryNum++) {
    try {
      const res = await fetch(`${FRIENDBOT_URL}/?addr=${encodeURIComponent(kp.publicKey())}`);
      if (!res.ok) {
        const txt = await res.text();
        if (!txt.includes("createAccountAlreadyExist")) {
          throw new Error(`Friendbot funding failed (${res.status}): ${txt}`);
        }
      }
      lastFetchErr = null;
      break;
    } catch (err) {
      lastFetchErr = err;
      await new Promise((r) => setTimeout(r, 1500));
    }
  }
  if (lastFetchErr) {
    throw lastFetchErr;
  }
  for (let i = 0; i < 6; i++) {
    try {
      await server.getAccount(kp.publicKey());
      return true;
    } catch {
      await new Promise((r) => setTimeout(r, 1000));
    }
  }
  throw new Error(`Timed out waiting for funded account ${kp.publicKey()} on Soroban RPC`);
}

function buildContractCallTx(params: {
  sourceAccount: Account;
  contractId: string;
  method: string;
  args: xdr.ScVal[];
  fee?: string;
}) {
  const hostFn = xdr.HostFunction.hostFunctionTypeInvokeContract(
    new xdr.InvokeContractArgs({
      contractAddress: Address.fromString(params.contractId).toScAddress(),
      functionName: params.method,
      args: params.args,
    }),
  );
  return new TransactionBuilder(params.sourceAccount, {
    fee: params.fee ?? "100000",
    networkPassphrase: Networks.TESTNET,
  })
    .addOperation(
      Operation.invokeHostFunction({
        func: hostFn,
        auth: [],
      }),
    )
    .setTimeout(60)
    .build();
}

async function simulateReadOnly(
  server: rpc.Server,
  contractId: string,
  method: string,
  args: xdr.ScVal[] = [],
): Promise<xdr.ScVal> {
  const tx = buildContractCallTx({
    sourceAccount: new Account(READONLY_SOURCE_G, "0"),
    contractId,
    method,
    args,
  });
  const sim = await withRpcRetry(() => server.simulateTransaction(tx));
  if (!rpc.Api.isSimulationSuccess(sim) || !sim.result?.retval) {
    const errText = "error" in sim ? String(sim.error) : "Read-only simulation failed";
    throw new SorobanPolicyError(errText, "events" in sim ? sim.events : undefined);
  }
  return sim.result.retval;
}

export async function getVaultStatus(
  contractId: string,
  server = createRpcServer(),
): Promise<AccountStatusView> {
  const retval = await simulateReadOnly(server, contractId, "get_status", []);
  return decodeAccountStatus(retval);
}

export async function getXlmBalanceStroops(
  address: string,
  server = createRpcServer(),
): Promise<bigint> {
  const retval = await simulateReadOnly(server, nativeXlmSacId(), "balance", [
    Address.fromString(address).toScVal(),
  ]);
  return BigInt(scValToNative(retval) as string | number | bigint);
}

export async function getLatestLedgerInfo(server = createRpcServer()) {
  return server.getLatestLedger();
}

async function pollTransaction(server: rpc.Server, hash: string): Promise<TxReceipt> {
  for (let i = 0; i < 30; i++) {
    const res = await server.getTransaction(hash);
    if (res.status === rpc.Api.GetTransactionStatus.SUCCESS) {
      return {
        hash,
        ledger: res.ledger,
        feeChargedStroops: String(res.resultMetaXdr ? "confirmed" : "0"),
        explorerUrl: `https://stellar.expert/explorer/testnet/tx/${hash}`,
        returnValue: res.returnValue ? scValToNative(res.returnValue) : undefined,
      };
    }
    if (res.status === rpc.Api.GetTransactionStatus.FAILED) {
      throw new Error(`Transaction ${hash} failed on-chain`);
    }
    await new Promise((r) => setTimeout(r, 1200));
  }
  throw new Error(`Timed out waiting for transaction ${hash}`);
}

export async function submitStandardInvocation(params: {
  server?: rpc.Server;
  feePayer: Keypair;
  contractId: string;
  method: string;
  args: xdr.ScVal[];
}): Promise<TxReceipt> {
  const server = params.server ?? createRpcServer();
  const account = await withRpcRetry(() => server.getAccount(params.feePayer.publicKey()));
  const rawTx = buildContractCallTx({
    sourceAccount: account,
    contractId: params.contractId,
    method: params.method,
    args: params.args,
    fee: "100000",
  });
  const sim = await withRpcRetry(() => server.simulateTransaction(rawTx));
  if (!rpc.Api.isSimulationSuccess(sim)) {
    const errText = "error" in sim ? String(sim.error) : "Simulation failed";
    throw new SorobanPolicyError(errText, "events" in sim ? sim.events : undefined);
  }
  const built = rpc.assembleTransaction(rawTx, sim).build();
  built.sign(params.feePayer);
  const sent = await server.sendTransaction(built);
  if (sent.status === "ERROR") {
    throw new Error(`Send transaction error: ${JSON.stringify(sent.errorResult)}`);
  }
  return pollTransaction(server, sent.hash);
}

export interface CustomAuthSigningContext {
  vaultAddress: string;
  mode: SignerPolicyMode;
  passkey?: PasskeyIdentity;
  pqSecretKeyHex?: string;
  pqTier?: PqTier;
}

/**
 * Executes a two-pass Soroban simulation for custom __check_auth smart accounts:
 * Pass 1 records required auth entries; Pass 2 runs __check_auth with real P-256 + ML-DSA signatures
 * so Soroban accurately meters CPU instructions and storage footprint before submission.
 */
export async function invokeWithLifeboatAuth(params: {
  server?: rpc.Server;
  feePayer: Keypair;
  contractId: string;
  method: string;
  args: xdr.ScVal[];
  authConfig: CustomAuthSigningContext;
  simulateOnly?: boolean;
}): Promise<TxReceipt> {
  const server = params.server ?? createRpcServer();
  const [account, latestLedger] = await Promise.all([
    withRpcRetry(() => server.getAccount(params.feePayer.publicKey())),
    withRpcRetry(() => server.getLatestLedger()),
  ]);

  const unsignedTx = buildContractCallTx({
    sourceAccount: account,
    contractId: params.contractId,
    method: params.method,
    args: params.args,
    fee: "100000",
  });

  // Pass 1: recording mode to obtain invocation tree & nonce
  const sim1 = await withRpcRetry(() => server.simulateTransaction(unsignedTx));
  if (!rpc.Api.isSimulationSuccess(sim1)) {
    const errText = "error" in sim1 ? String(sim1.error) : "Pass-1 simulation failed";
    throw new SorobanPolicyError(errText, "events" in sim1 ? sim1.events : undefined, true);
  }

  const validUntilLedgerSeq = latestLedger.sequence + 100;
  const rawAuthEntries = sim1.result?.auth ?? [];
  const signedAuthEntries: xdr.SorobanAuthorizationEntry[] = [];

  for (const entry of rawAuthEntries) {
    const info = inspectAuthEntry(entry);
    if (info.address !== null) {
      const addrStr = info.address;
      if (addrStr === params.authConfig.vaultAddress) {
        const signed = await authorizeEntry(
          entry,
          async (_preimage, payload32) => {
            let passkeySig: WebAuthnAssertion | undefined;
            if (
              params.authConfig.mode === "passkey_only" ||
              params.authConfig.mode === "hybrid_both"
            ) {
              if (!params.authConfig.passkey) {
                throw new Error("Passkey identity required for this operation");
              }
              passkeySig = await signChallengeWithPasskey(payload32, params.authConfig.passkey);
            }

            let pqSig: { tier: PqTier; signature: Uint8Array } | undefined;
            if (
              params.authConfig.mode === "pq_only" ||
              params.authConfig.mode === "hybrid_both"
            ) {
              if (!params.authConfig.pqSecretKeyHex) {
                throw new Error("ML-DSA Quantum Key required for this operation");
              }
              const tier = params.authConfig.pqTier ?? 65;
              const signature = signWithPqKey(
                payload32,
                hexToBytes(params.authConfig.pqSecretKeyHex),
                tier,
              );
              pqSig = { tier, signature };
            }

            return {
              signatureScVal: encodeLifeboatSignature({ passkey: passkeySig, pq: pqSig }),
            };
          },
          validUntilLedgerSeq,
          Networks.TESTNET,
        );
        signedAuthEntries.push(signed);
        continue;
      }
      if (addrStr === params.feePayer.publicKey()) {
        signedAuthEntries.push(
          await authorizeEntry(entry, params.feePayer, validUntilLedgerSeq, Networks.TESTNET),
        );
        continue;
      }
    }
    signedAuthEntries.push(entry);
  }

  const invokeOp = unsignedTx.operations[0] as Operation.InvokeHostFunction;
  const signedAuthTx = TransactionBuilder.cloneFrom(unsignedTx, {
    fee: "100000",
    networkPassphrase: Networks.TESTNET,
  })
    .clearOperations()
    .addOperation(
      Operation.invokeHostFunction({
        source: invokeOp.source,
        func: invokeOp.func,
        auth: signedAuthEntries,
      }),
    )
    .build();

  // Pass 2: real execution of __check_auth (secp256r1_verify + ml_dsa_65_verify)
  const sim2 = await withRpcRetry(() => server.simulateTransaction(signedAuthTx));
  if (!rpc.Api.isSimulationSuccess(sim2)) {
    const errText = "error" in sim2 ? String(sim2.error) : "Pass-2 __check_auth simulation failed";
    throw new SorobanPolicyError(errText, "events" in sim2 ? sim2.events : undefined, true);
  }

  if (params.simulateOnly) {
    return {
      hash: "simulated-only",
      ledger: sim2.latestLedger,
      feeChargedStroops: sim2.minResourceFee,
      explorerUrl: "",
      returnValue: sim2.result?.retval ? scValToNative(sim2.result.retval) : undefined,
    };
  }

  const finalTx = rpc.assembleTransaction(signedAuthTx, sim2).build();
  finalTx.sign(params.feePayer);

  const sent = await server.sendTransaction(finalTx);
  if (sent.status === "ERROR") {
    throw new Error(`Send transaction failed: ${JSON.stringify(sent.errorResult)}`);
  }
  const receipt = await pollTransaction(server, sent.hash);
  return {
    ...receipt,
    feeChargedStroops: sim2.minResourceFee,
  };
}

export async function deployVaultViaFactory(params: {
  server?: rpc.Server;
  feePayer: Keypair;
  factoryId: string;
  salt32: Uint8Array;
  passkeyPubkey65: Uint8Array;
  passkeyCredId: Uint8Array;
  pqTier: PqTier;
  pqPublicKey: Uint8Array;
  dailyLimitStroops: bigint;
  windowSecs: number;
  recoveryDelaySecs: number;
  guardianCooldownSecs: number;
}): Promise<{ vaultAddress: string; receipt: TxReceipt }> {
  const receipt = await submitStandardInvocation({
    server: params.server,
    feePayer: params.feePayer,
    contractId: params.factoryId,
    method: "deploy_account",
    args: [
      xdr.ScVal.scvBytes(params.salt32 as unknown as Parameters<typeof xdr.ScVal.scvBytes>[0]),
      encodePasskeySigner(params.passkeyPubkey65, params.passkeyCredId),
      encodePqPublicKey(params.pqTier, params.pqPublicKey),
      encodeI128(params.dailyLimitStroops),
      xdr.ScVal.scvU64(xdr.Uint64.fromString(String(params.windowSecs))),
      xdr.ScVal.scvU64(xdr.Uint64.fromString(String(params.recoveryDelaySecs))),
      xdr.ScVal.scvU64(xdr.Uint64.fromString(String(params.guardianCooldownSecs))),
    ],
  });
  return {
    vaultAddress: String(receipt.returnValue),
    receipt,
  };
}

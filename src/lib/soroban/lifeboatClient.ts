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
import { ledgerClockOffset } from "../../domain/allowance.ts";
import { POLICY_ERRORS } from "../../domain/policy.ts";
import { TxOutcomeUnknownError } from "../../domain/txOutcome.ts";
import type { VaultStatusV2 } from "../../domain/types.ts";
import { signWithPqKey, type PqTier } from "../crypto/pq.ts";
import {
  bytesToHex,
  hexToBytes,
  signChallengeWithPasskey,
  type PasskeyIdentity,
  type WebAuthnAssertion,
} from "../crypto/webauthn.ts";
import {
  decodeAccountStatusV2,
  encodeLifeboatSignature,
  encodePasskeySignerV2,
  encodePolicyConfigV2,
  encodePqPublicKey,
} from "./scval.ts";

export const TESTNET_RPC_URL = "https://soroban-testnet.stellar.org";
export const FRIENDBOT_URL = "https://friendbot.stellar.org";
export const READONLY_SOURCE_G = "GAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAWHF";

export const LIFEBOAT_ERROR_MAP: Record<number, { name: string; summary: string }> = Object.fromEntries(
  POLICY_ERRORS.map((entry) => [entry.code, { name: entry.name, summary: entry.summary }]),
);

/** Codes of the built-in Stellar asset contract, from soroban-env-host `contract_error.rs`. */
const TOKEN_ERROR_MAP: Record<number, { name: string; summary: string }> = {
  2: { name: "OperationNotSupported", summary: "This token does not support the operation." },
  4: { name: "Unauthorized", summary: "The token contract did not authorize this call." },
  6: { name: "AccountMissing", summary: "The recipient account does not exist on Testnet." },
  8: { name: "NegativeAmount", summary: "The amount must not be negative." },
  9: { name: "InsufficientAllowance", summary: "The spender allowance is too small or has expired." },
  10: { name: "InsufficientBalance", summary: "The sending balance is too low for this amount." },
  11: { name: "BalanceDeauthorized", summary: "The token issuer has blocked one of these balances." },
  12: { name: "Overflow", summary: "The amount is too large for this token." },
  13: { name: "TrustlineMissing", summary: "The recipient account has not added this token." },
  14: {
    name: "InsufficientAccountReserve",
    summary: "The account would fall below its minimum reserve. A new account needs at least 1 XLM.",
  },
  15: { name: "TooManySubentries", summary: "The recipient account cannot hold more entries." },
};

/** Which contract raised a numbered error. Lifeboat and token contracts reuse the same numbers. */
export type ContractErrorSource = "lifeboat" | "token" | "unknown";

const ERROR_MAPS: Record<ContractErrorSource, Record<number, { name: string; summary: string }>> = {
  lifeboat: LIFEBOAT_ERROR_MAP,
  token: TOKEN_ERROR_MAP,
  unknown: {},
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
  readonly source: ContractErrorSource;
  /** Plain-language reason, or null when the code is not a known one. */
  readonly summary: string | null;

  constructor(rawError: string, events?: unknown, source: ContractErrorSource = "unknown") {
    const match = rawError.match(/Error\(Contract,\s*#(\d+)\)/);
    const code = match ? Number.parseInt(match[1], 10) : extractContractErrorCode(events);
    const mapped = code ? ERROR_MAPS[source][code] : undefined;
    const errorName = mapped?.name ?? (code ? `ContractError#${code}` : "SimulationRejected");
    const prefix = source === "token" ? "Token contract error " : "";
    super(mapped ? `${prefix}#${code} ${mapped.name}: ${mapped.summary}` : rawError);
    this.code = code;
    this.errorName = errorName;
    this.rawError = rawError;
    this.source = source;
    this.summary = mapped?.summary ?? null;
  }
}

export interface TxReceipt {
  hash: string;
  ledger: number;
  explorerUrl: string;
  cpuInstructions?: number;
  txMemoryBytes?: number;
  returnValue?: unknown;
}

export type SignerPolicyMode = "passkey_only" | "pq_only" | "hybrid_both";

export function nativeXlmSacId(): string {
  return Asset.native().contractId(Networks.TESTNET);
}

export function createRpcServer(rpcUrl = TESTNET_RPC_URL): rpc.Server {
  return new rpc.Server(rpcUrl);
}

async function withTimeout<T>(promise: Promise<T>, ms: number, label: string): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      promise,
      new Promise<never>((_resolve, reject) => {
        timer = setTimeout(
          () => reject(new Error(`${label} timed out after ${Math.round(ms / 1000)}s`)),
          ms,
        );
      }),
    ]);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

async function withRpcRetry<T>(fn: () => Promise<T>): Promise<T> {
  let lastErr: unknown;
  for (let i = 0; i < 3; i++) {
    try {
      return await withTimeout(fn(), 15_000, "Stellar Testnet RPC request");
    } catch (err) {
      if (err instanceof SorobanPolicyError) {
        throw err;
      }
      lastErr = err;
      if (i < 2) {
        await new Promise((r) => setTimeout(r, 800 * (i + 1)));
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
      const res = await fetch(`${FRIENDBOT_URL}/?addr=${encodeURIComponent(kp.publicKey())}`, {
        signal: AbortSignal.timeout(15_000),
      });
      if (!res.ok) {
        const txt = await res.text();
        if (!/createAccountAlreadyExist|already funded to starting balance/i.test(txt)) {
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
    .setTimeout(TX_VALID_SECS)
    .build();
}

const CONFIRM_DEADLINE_MS = 120_000;
const TX_VALID_SECS = 60;

async function readLedgerClock(server: rpc.Server): Promise<{ sequence: number; clockOffsetSec: number }> {
  const latest = await withRpcRetry(() => server.getLatestLedger());
  return {
    sequence: latest.sequence,
    clockOffsetSec: ledgerClockOffset(Number(latest.closeTime), Math.floor(Date.now() / 1000)),
  };
}

/** Testnet judges expiry by its own clock, so a wrong device clock must not decide it. */
function expiresSoon(clockOffsetSec: number): { minTime: number; maxTime: number } {
  return { minTime: 0, maxTime: Math.floor(Date.now() / 1000) + clockOffsetSec + TX_VALID_SECS };
}

function describeRejection(errorResult: xdr.TransactionResult | undefined): string {
  const code = errorResult?.result.type;
  if (code === "txTooLate") {
    return "The transaction expired before Testnet accepted it. Nothing was changed, so you can try again.";
  }
  if (code === "txBadSeq") {
    return "Another transaction from this browser's fee account went first. Nothing was changed, so you can try again.";
  }
  return `Testnet rejected the transaction: ${JSON.stringify(errorResult)}`;
}

/**
 * Sends a signed transaction and follows it by hash until the ledger settles the question.
 * A lost response is never reported as a failure: it either resolves or throws TxOutcomeUnknownError.
 */
export async function submitAndConfirm(
  server: Pick<rpc.Server, "sendTransaction" | "getTransaction">,
  tx: ReturnType<typeof buildContractCallTx>,
): Promise<TxReceipt> {
  const hash = bytesToHex(tx.hash());
  let attempts = 0;
  let sent: rpc.Api.SendTransactionResponse | null = null;
  try {
    sent = await withRpcRetry(() => {
      attempts++;
      return server.sendTransaction(tx);
    });
  } catch {
    // The request may have reached the network before the response was lost.
  }
  // On a repeat attempt an error can mean the first copy already settled, so look it up instead.
  if (sent?.status === "ERROR" && attempts === 1) {
    throw new Error(describeRejection(sent.errorResult));
  }

  const validUntilSec = Number(tx.timeBounds?.maxTime ?? 0);
  const deadline = Date.now() + CONFIRM_DEADLINE_MS;
  while (Date.now() < deadline) {
    const res = await withTimeout(server.getTransaction(hash), 15_000, "Transaction lookup").catch(() => null);
    if (res?.status === rpc.Api.GetTransactionStatus.SUCCESS) {
      return {
        hash,
        ledger: res.ledger,
        explorerUrl: `https://stellar.expert/explorer/testnet/tx/${hash}`,
        returnValue: res.returnValue ? scValToNative(res.returnValue) : undefined,
      };
    }
    if (res?.status === rpc.Api.GetTransactionStatus.FAILED) {
      throw new Error(`Transaction ${hash} failed on-chain. Nothing was changed.`);
    }
    if (res && validUntilSec > 0 && Number(res.latestLedgerCloseTime) > validUntilSec) {
      throw new Error("Testnet did not include the transaction before it expired. Nothing was changed, so you can try again.");
    }
    await new Promise((r) => setTimeout(r, 1200));
  }
  throw new TxOutcomeUnknownError(hash);
}

async function simulateWithAutoRestore(params: {
  server: rpc.Server;
  feePayer?: Keypair;
  errorSource?: ContractErrorSource;
  buildTx: (account: Account) => ReturnType<typeof buildContractCallTx>;
}): Promise<{
  sim: rpc.Api.SimulateTransactionSuccessResponse;
  tx: ReturnType<typeof buildContractCallTx>;
}> {
  const sourceKey = params.feePayer ? params.feePayer.publicKey() : READONLY_SOURCE_G;
  let account = params.feePayer
    ? await withRpcRetry(() => params.server.getAccount(sourceKey))
    : new Account(READONLY_SOURCE_G, "0");

  let tx = params.buildTx(account);
  let sim = await withRpcRetry(() => params.server.simulateTransaction(tx));

  if (
    params.feePayer &&
    rpc.Api.isSimulationRestore(sim)
  ) {
    const { clockOffsetSec } = await readLedgerClock(params.server);
    const restoreOp = Operation.restoreFootprint({});
    const restoreTx = new TransactionBuilder(account, {
      fee: sim.restorePreamble.minResourceFee,
      networkPassphrase: Networks.TESTNET,
      timebounds: expiresSoon(clockOffsetSec),
    })
      .addOperation(restoreOp)
      .setSorobanData(sim.restorePreamble.transactionData.build())
      .build();
    restoreTx.sign(params.feePayer);
    try {
      await submitAndConfirm(params.server, restoreTx);
    } catch {
      throw new Error("Could not restore this vault's archived data on Testnet. Your action was not submitted, so you can try again.");
    }
    account = await withRpcRetry(() => params.server.getAccount(sourceKey));
    tx = params.buildTx(account);
    sim = await withRpcRetry(() => params.server.simulateTransaction(tx));
  }

  if (!rpc.Api.isSimulationSuccess(sim)) {
    const errText = "error" in sim ? String(sim.error) : "Simulation failed";
    throw new SorobanPolicyError(errText, "events" in sim ? sim.events : undefined, params.errorSource);
  }
  return { sim, tx };
}

function extractSimResources(sim: rpc.Api.SimulateTransactionSuccessResponse): {
  cpuInstructions?: number;
  txMemoryBytes?: number;
} {
  const rec = sim as unknown as {
    cost?: { cpuInsns?: string | number; memBytes?: string | number };
  };
  let cpuInstructions: number | undefined;
  let txMemoryBytes: number | undefined;
  if (rec.cost?.cpuInsns !== undefined) {
    cpuInstructions = Number(rec.cost.cpuInsns);
  } else {
    try {
      const resObj = sim.transactionData.build().resources as unknown as {
        instructions?: () => number;
      };
      const insns = typeof resObj.instructions === "function" ? resObj.instructions() : undefined;
      if (insns && insns > 0) cpuInstructions = Number(insns);
    } catch {
      // Optional cost metadata absent on older RPC nodes
    }
  }
  if (rec.cost?.memBytes !== undefined) {
    txMemoryBytes = Number(rec.cost.memBytes);
  }
  return { cpuInstructions, txMemoryBytes };
}

export async function simulateReadOnly(
  server: rpc.Server,
  contractId: string,
  method: string,
  args: xdr.ScVal[] = [],
): Promise<xdr.ScVal> {
  const { sim } = await simulateWithAutoRestore({
    server,
    buildTx: (account) =>
      buildContractCallTx({
        sourceAccount: account,
        contractId,
        method,
        args,
      }),
  });
  if (!sim.result?.retval) {
    throw new Error(`Read-only simulation ${method} returned no retval`);
  }
  return sim.result.retval;
}

export async function getVaultStatusV2(
  contractId: string,
  server = createRpcServer(),
): Promise<VaultStatusV2> {
  const retval = await simulateReadOnly(server, contractId, "get_status", []);
  return decodeAccountStatusV2(retval);
}

export async function getTokenBalanceStroops(
  tokenId: string,
  address: string,
  server = createRpcServer(),
): Promise<bigint> {
  const retval = await simulateReadOnly(server, tokenId, "balance", [
    Address.fromString(address).toScVal(),
  ]);
  return BigInt(scValToNative(retval) as string | number | bigint);
}

export async function getXlmBalanceStroops(
  address: string,
  server = createRpcServer(),
): Promise<bigint> {
  return getTokenBalanceStroops(nativeXlmSacId(), address, server);
}

export async function getLatestLedgerInfo(server = createRpcServer()) {
  return withRpcRetry(() => server.getLatestLedger());
}

export async function predictVaultAddressViaFactory(params: {
  server?: rpc.Server;
  factoryId: string;
  salt32: Uint8Array;
  passkeyPubkey65: Uint8Array;
  passkeyCredId: Uint8Array;
  pqTier: PqTier;
  pqPublicKey: Uint8Array;
  spendToken: string;
  dailyLimitStroops: bigint;
  windowSecs: number;
  recoveryDelaySecs: number;
  lifeboatDelaySecs: number;
  lifeboatAddress: string;
  requireUv?: boolean;
}): Promise<string> {
  const server = params.server ?? createRpcServer();
  const retval = await simulateReadOnly(server, params.factoryId, "predict_address", [
    xdr.ScVal.scvBytes(params.salt32 as unknown as Parameters<typeof xdr.ScVal.scvBytes>[0]),
    encodePasskeySignerV2({
      pubkey65: params.passkeyPubkey65,
      credId: params.passkeyCredId,
      requireUv: params.requireUv ?? true,
    }),
    encodePqPublicKey(params.pqTier, params.pqPublicKey),
    encodePolicyConfigV2({
      spendToken: params.spendToken,
      dailyLimitStroops: params.dailyLimitStroops,
      windowSecs: params.windowSecs,
      recoveryDelaySecs: params.recoveryDelaySecs,
      lifeboatDelaySecs: params.lifeboatDelaySecs,
    }),
    Address.fromString(params.lifeboatAddress).toScVal(),
  ]);
  return String(scValToNative(retval));
}

export async function submitStandardInvocation(params: {
  server?: rpc.Server;
  feePayer: Keypair;
  contractId: string;
  method: string;
  args: xdr.ScVal[];
}): Promise<TxReceipt> {
  const server = params.server ?? createRpcServer();
  const [{ sim, tx }, { clockOffsetSec }] = await Promise.all([
    simulateWithAutoRestore({
      server,
      feePayer: params.feePayer,
      errorSource: params.contractId === nativeXlmSacId() ? "token" : "lifeboat",
      buildTx: (account) =>
        buildContractCallTx({
          sourceAccount: account,
          contractId: params.contractId,
          method: params.method,
          args: params.args,
          fee: "100000",
        }),
    }),
    readLedgerClock(server),
  ]);
  const resources = extractSimResources(sim);
  const timedTx = TransactionBuilder.cloneFrom(tx, {
    fee: "100000",
    networkPassphrase: Networks.TESTNET,
    timebounds: expiresSoon(clockOffsetSec),
  }).build();
  const built = rpc.assembleTransaction(timedTx, sim).build();
  built.sign(params.feePayer);
  const receipt = await submitAndConfirm(server, built);
  return {
    ...receipt,
    ...resources,
  };
}

export interface CustomAuthSigningContext {
  vaultAddress: string;
  mode: SignerPolicyMode;
  passkey?: PasskeyIdentity;
  pqSecretKeyHex?: string;
  pqTier?: PqTier;
}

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
  const [pass1, ledgerClock] = await Promise.all([
    simulateWithAutoRestore({
      server,
      feePayer: params.feePayer,
      // This pass runs before any signature is checked, so a token call can only fail in the token.
      errorSource: params.contractId === params.authConfig.vaultAddress ? "lifeboat" : "token",
      buildTx: (account) =>
        buildContractCallTx({
          sourceAccount: account,
          contractId: params.contractId,
          method: params.method,
          args: params.args,
          fee: "100000",
        }),
    }),
    readLedgerClock(server),
  ]);

  const unsignedTx = pass1.tx;
  const sim1 = pass1.sim;
  const validUntilLedgerSeq = ledgerClock.sequence + 100;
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
                throw new Error("ML-DSA offline key required for this operation");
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
  // A copy keeps the original expiry, which a slow passkey prompt can use up.
  const signedAuthTx = TransactionBuilder.cloneFrom(unsignedTx, {
    fee: "100000",
    networkPassphrase: Networks.TESTNET,
    timebounds: expiresSoon(ledgerClock.clockOffsetSec),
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

  const sim2 = await withRpcRetry(() => server.simulateTransaction(signedAuthTx));
  if (!rpc.Api.isSimulationSuccess(sim2)) {
    const errText = "error" in sim2 ? String(sim2.error) : "Pass-2 __check_auth simulation failed";
    // A rejected signature surfaces as an Auth error. A Contract error at the top comes from the called contract.
    const calledToken = params.contractId !== params.authConfig.vaultAddress;
    const source = calledToken && /^HostError: Error\(Contract,/.test(errText) ? "token" : "lifeboat";
    throw new SorobanPolicyError(errText, "events" in sim2 ? sim2.events : undefined, source);
  }
  const resources = extractSimResources(sim2);

  if (params.simulateOnly) {
    return {
      hash: "simulated-only",
      ledger: sim2.latestLedger,
      explorerUrl: "",
      ...resources,
      returnValue: sim2.result?.retval ? scValToNative(sim2.result.retval) : undefined,
    };
  }

  const finalTx = rpc.assembleTransaction(signedAuthTx, sim2).build();
  finalTx.sign(params.feePayer);

  const receipt = await submitAndConfirm(server, finalTx);
  return {
    ...receipt,
    ...resources,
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
  spendToken: string;
  dailyLimitStroops: bigint;
  windowSecs: number;
  recoveryDelaySecs: number;
  lifeboatDelaySecs: number;
  lifeboatAddress: string;
  sweepTokens?: string[];
  requireUv?: boolean;
}): Promise<{ vaultAddress: string; receipt: TxReceipt }> {
  const sweepVec = xdr.ScVal.scvVec(
    (params.sweepTokens ?? []).map((addr) => Address.fromString(addr).toScVal()),
  );
  const receipt = await submitStandardInvocation({
    server: params.server,
    feePayer: params.feePayer,
    contractId: params.factoryId,
    method: "deploy",
    args: [
      xdr.ScVal.scvBytes(params.salt32 as unknown as Parameters<typeof xdr.ScVal.scvBytes>[0]),
      encodePasskeySignerV2({
        pubkey65: params.passkeyPubkey65,
        credId: params.passkeyCredId,
        requireUv: params.requireUv ?? true,
      }),
      encodePqPublicKey(params.pqTier, params.pqPublicKey),
      encodePolicyConfigV2({
        spendToken: params.spendToken,
        dailyLimitStroops: params.dailyLimitStroops,
        windowSecs: params.windowSecs,
        recoveryDelaySecs: params.recoveryDelaySecs,
        lifeboatDelaySecs: params.lifeboatDelaySecs,
      }),
      Address.fromString(params.lifeboatAddress).toScVal(),
      sweepVec,
    ],
  });
  return {
    vaultAddress: String(receipt.returnValue),
    receipt,
  };
}

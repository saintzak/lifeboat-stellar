import type {
  PasskeyIdentity,
  PqTier,
  ProbeResult,
  SignerMode,
  VaultLogEntry,
  VaultSnapshot,
} from "../domain/types.ts";
import { formatXlmAmount, xlmToStroops } from "../domain/format.ts";
import type { DerivedPqKeypair } from "../keys/recoverySheet.ts";

export type DeployStage = "passkey" | "fee_account" | "lifeboat_account" | "deploy" | "seed";

export interface DeployVaultRequest {
  label: string;
  dailyLimitXlm: string;
  windowSecs: number;
  recoveryDelaySecs: number;
  lifeboatDelaySecs: number;
  passkeyMode: SignerMode;
  offlineKey: DerivedPqKeypair;
  lifeboatAddress: string;
  createLifeboatIfEmpty: boolean;
  seedXlm: string;
  onProgress?: (stage: DeployStage) => void;
}

export interface SendTxRequest {
  action: "transfer" | "approve";
  recipient: string;
  recipientLabel: string;
  amountStroops: bigint;
  forcePasskeyOnly?: boolean;
  offlineSecret?: DerivedPqKeypair;
}

export interface RecordedProofReference {
  step: number;
  summary: string;
  ledger: number;
  explorerUrl: string;
}

export interface ActionReceiptResult {
  logEntry: VaultLogEntry;
  /** Null when the action settled but the vault could not be read back afterwards. */
  snapshot: VaultSnapshot | null;
  recordedProof?: RecordedProofReference;
}

export interface VaultAdapter {
  readonly modeName: "mock" | "soroban";
  getActiveVaultId(): string;
  listVaultOptions(): Array<{ id: string; label: string; badge?: string }>;
  selectVault(id: string): Promise<VaultSnapshot>;
  getSnapshot(vaultId?: string): Promise<VaultSnapshot>;
  getLogs(vaultId?: string): VaultLogEntry[];
  hasLocalSigner(vaultId: string): boolean;

  deployVault(req: DeployVaultRequest): Promise<{
    vaultAddress: string;
    lifeboatAddress: string;
    generatedLifeboatSecret?: string;
    passkey: PasskeyIdentity;
    /** The key the vault was created with. The form may show a different one by now. */
    offlineKey: DerivedPqKeypair;
    /** False when browser storage refused the passkey, so it lasts only until the tab closes. */
    passkeySaved: boolean;
    /** Set when the vault is live but the opening transfer did not confirm. */
    seedError?: string;
  }>;

  predictFactoryAddress(params: {
    saltHex: string;
    passkeyPubkeyHex: string;
    pqTier: PqTier;
    pqPubkeyHex: string;
    dailyLimitStroops: bigint;
    windowSecs: number;
    lifeboatAddress: string;
  }): Promise<string>;

  send(req: SendTxRequest): Promise<ActionReceiptResult>;
  freeze(keyChoice: "passkey" | "offline", offlineSecret?: DerivedPqKeypair): Promise<ActionReceiptResult>;
  unfreeze(offlineSecret: DerivedPqKeypair): Promise<ActionReceiptResult>;
  evacuate(
    keyChoice: "passkey" | "offline",
    offlineSecret?: DerivedPqKeypair,
  ): Promise<ActionReceiptResult>;

  initiateRecovery(
    offlineSecret: DerivedPqKeypair,
    passkeyMode: SignerMode,
  ): Promise<{
    etaTimestamp: number;
    replacementPasskey: PasskeyIdentity;
    /** False when browser storage refused it, so closing the tab before finalizing loses it. */
    replacementSaved: boolean;
    result: ActionReceiptResult;
  }>;
  vetoRecovery(): Promise<ActionReceiptResult>;
  finalizeRecovery(): Promise<ActionReceiptResult>;

  rotateOfflineKey(
    newOfflineKey: DerivedPqKeypair,
    currentOfflineKey?: DerivedPqKeypair,
  ): Promise<ActionReceiptResult>;
  proposeLifeboat(newLifeboat: string, offlineSecret: DerivedPqKeypair): Promise<ActionReceiptResult>;
  cancelLifeboatChange(
    keyChoice: "passkey" | "offline",
    offlineSecret?: DerivedPqKeypair,
  ): Promise<ActionReceiptResult>;
  applyLifeboatChange(): Promise<ActionReceiptResult>;

  verifyOfflineSheetOnChain(sheetKey: DerivedPqKeypair): Promise<{
    valid: boolean;
    ledger: number;
    txHash?: string;
    summary: string;
  }>;
  runInspectorProbes(): Promise<ProbeResult[]>;
}

function readAmount(field: string, value: string): bigint {
  try {
    return xlmToStroops(value);
  } catch (err) {
    throw new Error(`${field}: ${err instanceof Error ? err.message : String(err)}`);
  }
}

export function parseDeployAmounts(req: Pick<DeployVaultRequest, "dailyLimitXlm" | "seedXlm">): {
  dailyLimitStroops: bigint;
  seedStroops: bigint;
} {
  return {
    dailyLimitStroops: readAmount("Passkey limit", req.dailyLimitXlm),
    seedStroops: req.seedXlm.trim() ? readAmount("Opening balance", req.seedXlm) : 0n,
  };
}

export const FITS_PASSKEY_LIMIT = "This now fits your passkey limit. Nothing was sent.";

/** Checks shared by every adapter, so the preview refuses the same sends as Testnet. */
export function assertSendable(
  req: SendTxRequest,
  state: { needsBoth: boolean; balanceStroops: bigint },
): void {
  if (req.amountStroops <= 0n) {
    throw new Error("Enter an amount greater than zero.");
  }
  if (req.forcePasskeyOnly && !state.needsBoth) {
    throw new Error(FITS_PASSKEY_LIMIT);
  }
  if (req.action === "transfer" && req.amountStroops > state.balanceStroops) {
    throw new Error(`This vault holds only ${formatXlmAmount(state.balanceStroops)}. Nothing was sent.`);
  }
}

/** Actions run on the adapter's active vault, so refuse when the screen shows a different one. */
export function assertActiveVault(adapter: VaultAdapter, shownVaultAddress: string): void {
  if (adapter.getActiveVaultId() !== shownVaultAddress) {
    throw new Error("The selected vault changed while this page was open. Nothing was submitted. Reload the vault and try again.");
  }
}

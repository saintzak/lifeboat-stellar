import type {
  PasskeyIdentity,
  PqTier,
  ProbeResult,
  SignerMode,
  VaultLogEntry,
  VaultSnapshot,
} from "../domain/types.ts";
import type { DerivedPqKeypair } from "../keys/recoverySheet.ts";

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
  snapshot: VaultSnapshot;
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
    snapshot: VaultSnapshot;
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
  ): Promise<{ etaTimestamp: number; replacementPasskey: PasskeyIdentity; result: ActionReceiptResult }>;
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

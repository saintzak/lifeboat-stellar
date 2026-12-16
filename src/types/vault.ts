import type { PqKeypair } from "../lib/crypto/pq.ts";
import type { PasskeyIdentity } from "../lib/crypto/webauthn.ts";

export type SessionActionKind =
  | "deploy"
  | "tier1_transfer"
  | "policy_block"
  | "tier2_transfer"
  | "recovery_init"
  | "recovery_cancel"
  | "recovery_finalize";

export interface SessionReceipt {
  id: string;
  timestamp: string;
  title: string;
  actionKind: SessionActionKind;
  status: "SUCCESS" | "BLOCKED";
  tierLabel: string;
  sigBytesLabel: string;
  txHash?: string;
  ledger?: number;
  explorerUrl?: string;
  detail: string;
}

export interface InteractiveVaultSession {
  vaultAddress: string;
  passkey: PasskeyIdentity;
  pq: PqKeypair;
  recoveryDelaySecs: number;
  guardianCooldownSecs: number;
  dailyLimitXlm: string;
  createdTxHash: string;
}

export interface PreVerifiedProofItem {
  step: number;
  vaultGroup?: "verifier" | "primary" | "recovery";
  vaultAddress?: string;
  label: string;
  category: "ON_CHAIN_TX" | "POLICY_BLOCK";
  txHash?: string;
  ledger?: number;
  explorerUrl?: string;
  errorCode?: number;
  errorName?: string;
  summary: string;
}

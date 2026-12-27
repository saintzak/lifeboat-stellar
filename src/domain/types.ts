export type PqTier = 44 | 65 | 87;

export type SignerMode = "virtual" | "hardware";

export interface PasskeyIdentity {
  mode: SignerMode;
  label: string;
  pubkeyHex: string;
  credIdHex: string;
  virtualSecretHex?: string;
  signCount?: number;
}

export interface PendingRecoveryV2 {
  newPasskeyPubkeyHex: string;
  newPasskeyCredIdHex: string;
  initiatedAt: number;
  etaTimestamp: number;
  offlineKeySha256Hex: string;
}

export interface PendingLifeboatV2 {
  newLifeboat: string;
  etaTimestamp: number;
}

export interface VaultStatusV2 {
  version: number;
  passkey: {
    pubkeyHex: string;
    credIdHex: string;
    rpIdHashHex: string | null;
    signCount: number;
    requireUv: boolean;
  };
  offlineKey: {
    tier: PqTier;
    pubkeySha256Hex: string;
  };
  policy: {
    spendToken: string;
    dailyLimitStroops: bigint;
    windowSecs: number;
    bucketSecs: number;
    recoveryDelaySecs: number;
    lifeboatDelaySecs: number;
  };
  allowance: {
    headBucket: number;
    buckets: bigint[];
    spentRollingStroops: bigint;
    remainingAllowanceStroops: bigint;
  };
  frozen: boolean;
  recovery: PendingRecoveryV2 | null;
  lifeboat: {
    address: string;
    pending: PendingLifeboatV2 | null;
  };
  sweepTokens: string[];
}

export interface TokenBalanceView {
  tokenId: string;
  symbol: string;
  balanceStroops: bigint;
}

export interface VaultSnapshot {
  vaultAddress: string;
  label: string;
  isDemo: boolean;
  latestLedger: number;
  /** Correction for a wrong device clock, in seconds. Zero when the clock agrees with the ledger. */
  clockOffsetSec: number;
  status: VaultStatusV2;
  balanceStroops: bigint;
  extraBalances: TokenBalanceView[];
}

export type LogActionKind =
  | "deploy"
  | "fund"
  | "transfer_tier1"
  | "transfer_tier2"
  | "approve_blocked"
  | "freeze"
  | "unfreeze"
  | "evacuate"
  | "recovery_init"
  | "recovery_veto"
  | "recovery_finalize"
  | "lifeboat_propose"
  | "lifeboat_cancel"
  | "lifeboat_apply"
  | "key_rotate"
  | "policy_block";

export interface VaultLogEntry {
  id: string;
  timestamp: string;
  timestampSec: number;
  /** True when timestampSec only orders the entry and the ledger time was not recorded. */
  timeUnknown?: boolean;
  actionKind: LogActionKind;
  description: string;
  recipient?: string;
  amountStroops?: bigint;
  keysUsed: "passkey" | "offline" | "both" | "none";
  outcome: "posted" | "refused";
  ledger?: number;
  txHash?: string;
  explorerUrl?: string;
  errorCode?: number;
  errorName?: string;
  cpuInstructions?: number;
  detail: string;
}

export interface PolicyDecision {
  keysNeeded: "passkey" | "both";
  crossesBulkhead: boolean;
  blockedByFreeze: boolean;
  overflowStroops: bigint;
  headline: string;
  reason: string;
  refillHint: string | null;
}

export interface PreVerifiedProofItemV2 {
  step: number;
  vaultGroup: "verifier" | "main" | "evacuation" | "recovery" | "factory";
  vaultAddress?: string;
  label: string;
  category: "ON_CHAIN_TX" | "POLICY_BLOCK";
  txHash: string;
  ledger: number;
  explorerUrl: string;
  errorCode?: number;
  errorName?: string;
  cpuInstructions?: number;
  summary: string;
}

export interface ProbeResult {
  id: string;
  label: string;
  expectedOutcome: string;
  actualOutcome: string;
  passed: boolean;
  cpuInstructions?: number;
  detail: string;
}

export interface ProofManifestV2 {
  version: number;
  network: "testnet";
  verifiedAt: string;
  contracts: {
    mldsaVerifier: { contractId: string; wasmHash: string; wasmBytes: number };
    lifeboatFactory: { contractId: string; wasmHash: string; wasmBytes: number };
    lifeboatAccountWasm: { wasmHash: string; wasmBytes: number };
  };
  showcaseVaults: {
    main: { address: string; lifeboatAddress: string; pqTier: PqTier };
    evacuation: { address: string; lifeboatAddress: string; pqTier: PqTier };
    recovery: { address: string; lifeboatAddress: string; pqTier: PqTier };
  };
  recipientPublicKey: string;
  /** Where the benchmark figures were measured. They are not Testnet transaction costs. */
  benchmarkSource: string;
  benchmarks: Array<{
    path: string;
    tier: string;
    cpuInstructions: number;
    pctOfTxBudget: number;
    txMemoryBytes: number;
  }>;
  proofs: PreVerifiedProofItemV2[];
}

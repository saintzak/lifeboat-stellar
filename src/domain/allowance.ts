import { formatDurationShort, formatXlmAmount } from "./format.ts";
import type { VaultStatusV2 } from "./types.ts";

export const ALLOWANCE_BUCKETS = 25;

export interface RollingAllowanceView {
  currentBucket: number;
  bucketSecs: number;
  /** 25 buckets ordered oldest (index 0) -> current bucket (index 24 = "now"). */
  orderedBuckets: bigint[];
  spentRollingStroops: bigint;
  remainingStroops: bigint;
}

/** A ledger normally closed a few seconds ago. More than this means the device clock is wrong. */
const NORMAL_LEDGER_AGE_SECS = 10;

/** Seconds to add to the device clock so limits and countdowns follow the ledger, which decides them. */
export function ledgerClockOffset(ledgerCloseSec: number, deviceNowSec: number): number {
  if (!Number.isFinite(ledgerCloseSec) || ledgerCloseSec <= 0) return 0;
  const age = deviceNowSec - ledgerCloseSec;
  return age >= 0 && age <= NORMAL_LEDGER_AGE_SECS ? 0 : -age;
}

/**
 * Mirrors Soroban `contracts/lifeboat-account/src/allowance.rs` cleanly:
 * active buckets sit strictly in `(currentBucket - 25 .. currentBucket]`.
 */
export function computeRollingAllowanceView(
  status: Pick<VaultStatusV2, "allowance" | "policy">,
  nowSec: number,
): RollingAllowanceView {
  const bucketSecs = Math.max(10, status.policy.bucketSecs || Math.floor(status.policy.windowSecs / 24));
  const storedHead = status.allowance.headBucket;
  // The contract never moves its head back, so a slow local clock must not hide recent spending.
  const currentBucket = Math.max(Math.floor(nowSec / bucketSecs), storedHead);
  const raw = status.allowance.buckets;

  const orderedBuckets: bigint[] = new Array<bigint>(ALLOWANCE_BUCKETS).fill(0n);
  for (let age = 0; age < ALLOWANCE_BUCKETS; age++) {
    const targetBucket = currentBucket - (ALLOWANCE_BUCKETS - 1 - age);
    if (targetBucket <= storedHead && targetBucket > storedHead - ALLOWANCE_BUCKETS) {
      const slot = ((targetBucket % ALLOWANCE_BUCKETS) + ALLOWANCE_BUCKETS) % ALLOWANCE_BUCKETS;
      orderedBuckets[age] = raw[slot] ?? 0n;
    } else {
      orderedBuckets[age] = 0n;
    }
  }

  let spentRollingStroops = 0n;
  for (const val of orderedBuckets) {
    spentRollingStroops += val;
  }
  const remainingStroops =
    status.policy.dailyLimitStroops > spentRollingStroops
      ? status.policy.dailyLimitStroops - spentRollingStroops
      : 0n;

  return {
    currentBucket,
    bucketSecs,
    orderedBuckets,
    spentRollingStroops,
    remainingStroops,
  };
}

export interface NextRefillInfo {
  amountFreedStroops: bigint;
  expiresAtSec: number;
  secondsUntilRefill: number;
  summary: string;
}

/**
 * Computes when historical bucket spends expire to unlock at least `neededExtraStroops`,
 * or reports the earliest expiring non-zero bucket.
 */
export function computeNextRefill(
  view: RollingAllowanceView,
  neededExtraStroops: bigint,
  nowSec: number,
): NextRefillInfo | null {
  let cumulativeFreed = 0n;
  let firstNonZero: NextRefillInfo | null = null;

  for (let ageIndex = 0; ageIndex < ALLOWANCE_BUCKETS; ageIndex++) {
    const amt = view.orderedBuckets[ageIndex];
    if (amt <= 0n) continue;

    // Bucket at ageIndex drops out when currentBucket reaches (oldestBucket + 25),
    // i.e., (ageIndex + 1) buckets after currentBucket.
    const bucketId = view.currentBucket - (ALLOWANCE_BUCKETS - 1 - ageIndex);
    const expiresAtSec = (bucketId + ALLOWANCE_BUCKETS) * view.bucketSecs;
    const waitSecs = Math.max(1, expiresAtSec - nowSec);

    if (!firstNonZero) {
      firstNonZero = {
        amountFreedStroops: amt,
        expiresAtSec,
        secondsUntilRefill: waitSecs,
        summary: `${formatXlmAmount(amt)} opens in ${formatDurationShort(waitSecs)}`,
      };
    }

    cumulativeFreed += amt;
    if (neededExtraStroops > 0n && cumulativeFreed >= neededExtraStroops) {
      return {
        amountFreedStroops: cumulativeFreed,
        expiresAtSec,
        secondsUntilRefill: waitSecs,
        summary: `${formatXlmAmount(cumulativeFreed)} opens in ${formatDurationShort(waitSecs)}`,
      };
    }
  }

  return firstNonZero;
}

export interface BulkheadSplit {
  passkeySpendableStroops: bigint;
  sealedStroops: bigint;
  crossesBulkhead: boolean;
  /** Percentage (0..100) of the 28% Everyday track filled by currently remaining passkey allowance. */
  everydayRemainingPct: number;
  /** Percentage (0..100) of the 28% Everyday track hatched for a passkey-only send preview (0 when crossing/frozen/approve). */
  everydayPreviewPct: number;
  /** Percentage (0..100) of the 72% Sealed track hatched when dual keys are required. */
  sealedPreviewPct: number;
}

export function computeBulkheadSplit(params: {
  totalBalanceStroops: bigint;
  dailyLimitStroops: bigint;
  remainingStroops: bigint;
  previewSendStroops: bigint;
  isApproveIntent: boolean;
  frozen: boolean;
}): BulkheadSplit {
  const {
    totalBalanceStroops,
    dailyLimitStroops,
    remainingStroops,
    previewSendStroops,
    isApproveIntent,
    frozen,
  } = params;

  const passkeySpendableStroops = frozen
    ? 0n
    : totalBalanceStroops < remainingStroops
      ? totalBalanceStroops
      : remainingStroops;
  const sealedStroops =
    totalBalanceStroops > passkeySpendableStroops
      ? totalBalanceStroops - passkeySpendableStroops
      : 0n;

  const capDenom = dailyLimitStroops > 0n ? dailyLimitStroops : 1n;
  const everydayRemainingPct = frozen
    ? 0
    : Math.max(0, Math.min(100, Number((remainingStroops * 100n) / capDenom)));

  const crossesBulkhead =
    isApproveIntent ||
    (previewSendStroops > 0n && (frozen || previewSendStroops > remainingStroops));

  const withinEveryday =
    !frozen &&
    !isApproveIntent &&
    previewSendStroops > 0n &&
    previewSendStroops <= remainingStroops;

  const everydayPreviewPct = withinEveryday
    ? Math.max(1, Math.min(everydayRemainingPct, Number((previewSendStroops * 100n) / capDenom)))
    : 0;

  let sealedPreviewPct = 0;
  if (crossesBulkhead && !isApproveIntent && previewSendStroops > 0n) {
    const denom = sealedStroops > 0n ? sealedStroops : totalBalanceStroops > 0n ? totalBalanceStroops : 1n;
    sealedPreviewPct = Math.max(1, Math.min(100, Number((previewSendStroops * 100n) / denom)));
  }

  return {
    passkeySpendableStroops,
    sealedStroops,
    crossesBulkhead,
    everydayRemainingPct,
    everydayPreviewPct,
    sealedPreviewPct,
  };
}

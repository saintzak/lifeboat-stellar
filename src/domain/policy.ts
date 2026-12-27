import policyMatrixData from "../../policy-matrix.json" with { type: "json" };
import { computeNextRefill, computeRollingAllowanceView } from "./allowance.ts";
import { formatXlmAmount, limitWording } from "./format.ts";
import type { PolicyDecision, VaultStatusV2 } from "./types.ts";

export interface PolicyMatrixRow {
  id: string;
  action: string;
  scope: "check_auth" | "direct";
  none: string;
  passkey_only: string;
  offline_only: string;
  both_keys: string;
  notes: string;
}

export interface PolicyErrorEntry {
  code: number;
  name: string;
  summary: string;
}

export const POLICY_ERRORS = policyMatrixData.errors as PolicyErrorEntry[];
export const POLICY_MATRIX_ROWS = policyMatrixData.rows as PolicyMatrixRow[];

export type SignerCombination = "none" | "passkey_only" | "offline_only" | "both_keys";

export function expectedMatrixOutcome(
  actionId: string,
  signerSet: SignerCombination,
): string {
  const row = POLICY_MATRIX_ROWS.find((r) => r.id === actionId);
  if (!row) {
    throw new Error(`Unknown policy-matrix action: ${actionId}`);
  }
  return row[signerSet];
}

export function evaluateSendDecision(
  status: VaultStatusV2,
  intent: {
    action: "transfer" | "approve";
    amountStroops: bigint;
    recipientLabel: string;
  },
  nowSec: number,
): PolicyDecision {
  const view = computeRollingAllowanceView(status, nowSec);
  const amountText = formatXlmAmount(intent.amountStroops);
  const limit = limitWording(status.policy.windowSecs);

  if (intent.action === "approve") {
    return {
      keysNeeded: "both",
      crossesBulkhead: true,
      blockedByFreeze: status.frozen,
      overflowStroops: intent.amountStroops,
      headline: `Approve ${amountText} spender allowance`,
      reason:
        "An approval lets a spender pull funds later, so it always requires your passkey and offline key.",
      refillHint: null,
    };
  }

  if (status.frozen) {
    return {
      keysNeeded: "both",
      crossesBulkhead: true,
      blockedByFreeze: true,
      overflowStroops: intent.amountStroops,
      headline: `Send ${amountText} to ${intent.recipientLabel}`,
      reason:
        "Passkey-only spending is frozen. Confirm with both keys, or unfreeze from the Safety controls.",
      refillHint: null,
    };
  }

  if (intent.amountStroops <= view.remainingStroops) {
    const afterRemaining = view.remainingStroops - intent.amountStroops;
    return {
      keysNeeded: "passkey",
      crossesBulkhead: false,
      blockedByFreeze: false,
      overflowStroops: 0n,
      headline: `Send ${amountText} to ${intent.recipientLabel}`,
      reason: `Fits inside your ${limit.name} (${formatXlmAmount(afterRemaining)} left after send).`,
      refillHint: null,
    };
  }

  const overflowStroops = intent.amountStroops - view.remainingStroops;
  const refill = computeNextRefill(view, overflowStroops, nowSec);
  const refillHint =
    intent.amountStroops <= status.policy.dailyLimitStroops && refill
      ? `Or wait: ${refill.summary}.`
      : null;

  return {
    keysNeeded: "both",
    crossesBulkhead: true,
    blockedByFreeze: false,
    overflowStroops,
    headline: `Send ${amountText} to ${intent.recipientLabel}`,
    reason: `${amountText} is above your ${limit.name} (${formatXlmAmount(view.remainingStroops)} ${limit.left}). Both keys sign, and your passkey limit is not used up.`,
    refillHint,
  };
}

/** The sheet to sign with, or undefined when this send must not involve the offline key at all. */
export function sheetForSend<T>(
  keysNeeded: PolicyDecision["keysNeeded"],
  forcePasskeyOnly: boolean,
  sheet: T | null,
): T | undefined {
  return keysNeeded === "both" && !forcePasskeyOnly ? (sheet ?? undefined) : undefined;
}

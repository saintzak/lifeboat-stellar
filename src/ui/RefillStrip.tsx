import { computeNextRefill, computeRollingAllowanceView } from "../domain/allowance.ts";
import { formatClockTime, formatDurationShort, formatXlmAmount } from "../domain/format.ts";
import type { VaultStatusV2 } from "../domain/types.ts";

interface RefillStripProps {
  status: VaultStatusV2;
  nowSec: number;
}

export function RefillStrip({ status, nowSec }: RefillStripProps) {
  const view = computeRollingAllowanceView(status, nowSec);
  const nextRefill = computeNextRefill(view, 0n, nowSec);
  const maxBucket = view.orderedBuckets.reduce(
    (max, v) => (v > max ? v : max),
    status.policy.dailyLimitStroops > 0n ? status.policy.dailyLimitStroops / 4n : 1n,
  );

  return (
    <div className="pt-2">
      <div className="flex flex-wrap items-baseline justify-between gap-2 text-[12px]">
        <span className="text-[var(--ink-2)]">
          Passkey spending, last{" "}
          {status.policy.windowSecs === 86_400
            ? "24 hours"
            : formatDurationShort(status.policy.windowSecs)}
        </span>
        <span className="tnum text-[var(--ink-2)]">
          {nextRefill
            ? `Next refill: ${formatXlmAmount(nextRefill.amountFreedStroops)} at ${formatClockTime(nextRefill.expiresAtSec)} (${formatDurationShort(nextRefill.secondsUntilRefill)})${status.frozen ? " (after unfreeze)" : ""}`
            : status.frozen
              ? "Allowance full (frozen)"
              : "Daily passkey limit full"}
        </span>
      </div>

      <div
        className="mt-2 flex h-7 items-end gap-[3px] border-b border-[var(--rule-strong)] pb-1"
        aria-label="Rolling allowance history over 25 buckets"
      >
        {view.orderedBuckets.map((amt, idx) => {
          const heightPct =
            amt <= 0n ? 10 : Math.max(22, Math.min(100, Number((amt * 100n) / maxBucket)));
          const active = amt > 0n;
          return (
            <div
              key={idx}
              title={
                amt > 0n
                  ? `Bucket ${idx + 1}/25: ${formatXlmAmount(amt)} spent`
                  : `Bucket ${idx + 1}/25: 0.00 XLM`
              }
              className="flex-1 transition-all duration-300"
              style={{
                height: `${heightPct}%`,
                backgroundColor: active ? "var(--navy)" : "var(--rule)",
                opacity: active ? 0.88 : 0.75,
              }}
            />
          );
        })}
      </div>

      <div className="mt-1 flex items-center justify-between text-[11px] text-[var(--ink-3)] tnum">
        <span>{formatDurationShort(status.policy.windowSecs)} ago</span>
        <span>now</span>
      </div>
    </div>
  );
}

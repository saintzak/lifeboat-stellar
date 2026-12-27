import { computeBulkheadSplit } from "../domain/allowance.ts";
import { formatXlmAmount, limitWording } from "../domain/format.ts";
import { SealDisc } from "./Marks.tsx";

interface BulkheadGaugeProps {
  totalBalanceStroops: bigint;
  dailyLimitStroops: bigint;
  windowSecs: number;
  remainingStroops: bigint;
  previewSendStroops: bigint;
  isApproveIntent: boolean;
  frozen: boolean;
}

export function BulkheadGauge({
  totalBalanceStroops,
  dailyLimitStroops,
  windowSecs,
  remainingStroops,
  previewSendStroops,
  isApproveIntent,
  frozen,
}: BulkheadGaugeProps) {
  const limitName = limitWording(windowSecs).name;
  const split = computeBulkheadSplit({
    totalBalanceStroops,
    dailyLimitStroops,
    remainingStroops,
    previewSendStroops,
    isApproveIntent,
    frozen,
  });

  const everydayPreviewLeft = Math.max(
    0,
    split.everydayRemainingPct - split.everydayPreviewPct,
  );

  return (
    <div className="space-y-2.5">
      {/* Clean instrument bar with no crowded text inside */}
      <div
        role="img"
        aria-label={
          frozen
            ? "Passkey spending is frozen. The whole balance needs both keys."
            : `${formatXlmAmount(remainingStroops)} of the ${formatXlmAmount(dailyLimitStroops)} ${limitName} is left. ${formatXlmAmount(split.sealedStroops)} needs both keys.`
        }
        className="relative flex h-9 w-full items-stretch border border-[var(--rule-strong)] bg-[var(--paper-raised)]"
      >
        {/* Daily Passkey Compartment (28% fixed schematic width): Navy fill = remaining you can still send */}
        <div
          className="relative w-[28%] shrink-0 overflow-hidden"
          style={{ backgroundColor: "var(--paper-sunk)" }}
        >
          <div
            className="absolute inset-y-0 left-0 transition-all duration-300"
            style={{
              width: `${split.everydayRemainingPct}%`,
              backgroundColor: "var(--navy)",
              transitionTimingFunction: "var(--ease-bulkhead)",
            }}
          />
          {split.everydayPreviewPct > 0 && (
            <div
              className="bulkhead-hatch absolute inset-y-0 transition-all duration-300"
              style={{
                left: `${everydayPreviewLeft}%`,
                width: `${split.everydayPreviewPct}%`,
                backgroundColor: "var(--paper-raised)",
                transitionTimingFunction: "var(--ease-bulkhead)",
              }}
            />
          )}
        </div>

        {/* Bulkhead divider + #FF4F00 Seal when crossing */}
        <div
          className="relative z-20 w-[3px] shrink-0 transition-colors duration-200"
          style={{
            backgroundColor: split.crossesBulkhead ? "var(--seal)" : "var(--rule-strong)",
          }}
        >
          {split.crossesBulkhead && (
            <div className="absolute left-1/2 top-1/2 -translate-x-1/2 -translate-y-1/2">
              <SealDisc size={10} />
            </div>
          )}
        </div>

        {/* Sealed Reserve Compartment (72%): clean paper-raised, orange hatch ONLY for dual-key transfer preview */}
        <div
          className="relative flex-1 overflow-hidden"
          style={{ backgroundColor: "var(--paper-raised)" }}
        >
          {split.sealedPreviewPct > 0 && (
            <div
              className="bulkhead-hatch-seal absolute inset-y-0 left-0 transition-all duration-300"
              style={{
                width: `${split.sealedPreviewPct}%`,
                minWidth: "4px",
                transitionTimingFunction: "var(--ease-bulkhead)",
              }}
            />
          )}
        </div>
      </div>

      {/* Captions aligned with the exact 28% / 72% bulkhead geometry + hairline separator */}
      <div className="grid grid-cols-1 gap-3 text-[13px] sm:grid-cols-[28%_1fr] sm:gap-0">
        <div className="border-b border-[var(--rule)] pb-2 sm:border-b-0 sm:border-r sm:pb-0 sm:pr-4">
          <div className="font-medium text-[var(--ink)]">
            {frozen ? "Passkey spending frozen" : limitName.charAt(0).toUpperCase() + limitName.slice(1)}
          </div>
          <div className="mt-0.5 text-[12px] text-[var(--ink-2)] tnum">
            {frozen
              ? "0.00 XLM left"
              : `${formatXlmAmount(remainingStroops)} of ${formatXlmAmount(dailyLimitStroops)} left`}
          </div>
          {!frozen && totalBalanceStroops < remainingStroops && (
            <div className="mt-0.5 text-[12px] text-[var(--ink-2)] tnum">
              Vault holds {formatXlmAmount(totalBalanceStroops)}
            </div>
          )}
        </div>

        <div className="sm:pl-4">
          <div className="flex items-center gap-1.5 font-medium text-[var(--ink)]">
            {split.crossesBulkhead && <SealDisc size={8} />}
            <span>Requires offline key</span>
          </div>
          <div className="mt-0.5 text-[12px] text-[var(--ink-2)] tnum">
            {isApproveIntent && previewSendStroops > 0n
              ? `${formatXlmAmount(split.sealedStroops)} · Spender may pull up to ${formatXlmAmount(previewSendStroops)} later`
              : formatXlmAmount(split.sealedStroops)}
          </div>
        </div>
      </div>
    </div>
  );
}

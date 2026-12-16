import { CheckCircle, Circle, ClockCountdown } from "@phosphor-icons/react";
import type { SessionReceipt } from "../types/vault.ts";

interface IntroAndPathProps {
  hasInteractiveVault: boolean;
  isRecoveryPending: boolean;
  sessionReceipts: SessionReceipt[];
  onCreateVault: () => void;
  onSelectTransferPreset: (preset: "small" | "large") => void;
  onOpenRecovery: () => void;
}

export function IntroAndPath({
  hasInteractiveVault,
  isRecoveryPending,
  sessionReceipts,
  onCreateVault,
  onSelectTransferPreset,
  onOpenRecovery,
}: IntroAndPathProps) {
  const hasTier1 = sessionReceipts.some((r) => r.actionKind === "tier1_transfer");
  const hasTier2 = sessionReceipts.some((r) => r.actionKind === "tier2_transfer");
  const latestRec = sessionReceipts.find(
    (r) =>
      r.actionKind === "recovery_init" ||
      r.actionKind === "recovery_cancel" ||
      r.actionKind === "recovery_finalize",
  );
  const hasFinalized = sessionReceipts.some((r) => r.actionKind === "recovery_finalize");
  const recoveryInProgress = !hasFinalized && isRecoveryPending;
  const recoveryCancelled =
    !hasFinalized && !recoveryInProgress && latestRec?.actionKind === "recovery_cancel";

  const step4Label = hasFinalized
    ? "Passkey recovered"
    : recoveryInProgress
      ? "Recovery in progress"
      : recoveryCancelled
        ? "Recovery cancelled"
        : "Simulate lost passkey & recover";

  const steps = [
    {
      num: "1",
      label: "Create test vault (~20s)",
      done: hasInteractiveVault,
      inProgress: false,
      onClick: onCreateVault,
    },
    {
      num: "2",
      label: "Send 35 XLM with passkey",
      done: hasTier1,
      inProgress: false,
      onClick: () => onSelectTransferPreset("small"),
    },
    {
      num: "3",
      label: "Send 250 XLM: block or co-sign",
      done: hasTier2,
      inProgress: false,
      onClick: () => onSelectTransferPreset("large"),
    },
    {
      num: "4",
      label: step4Label,
      done: hasFinalized || recoveryCancelled,
      inProgress: recoveryInProgress,
      onClick: onOpenRecovery,
    },
  ];

  return (
    <section className="rounded-lg border border-zinc-800 bg-zinc-900/80 p-4 sm:p-5">
      <div className="flex flex-col gap-4 lg:flex-row lg:items-center lg:justify-between">
        <p className="max-w-3xl text-balance text-base font-semibold leading-snug text-zinc-100 sm:text-lg">
          Everyday payments need only your passkey. Large payments also need a quantum-safe{" "}
          <span className="whitespace-nowrap">ML-DSA</span> key. Lose your passkey and that key can
          replace it after a delay you can cancel.
        </p>

        {!hasInteractiveVault && (
          <button
            type="button"
            onClick={onCreateVault}
            className="w-full shrink-0 rounded-md bg-emerald-500 px-4 py-2.5 text-sm font-semibold text-zinc-950 transition hover:bg-emerald-400 active:scale-[0.98] sm:w-auto"
          >
            Create test vault
          </button>
        )}
      </div>

      <div className="mt-4 grid grid-cols-1 gap-2 sm:grid-cols-2 xl:grid-cols-4">
        {steps.map((step) => (
          <button
            key={step.num}
            type="button"
            onClick={step.onClick}
            className={`flex items-center gap-2.5 rounded-md border px-3 py-2 text-left text-xs transition ${
              step.inProgress
                ? "border-orange-500/45 bg-orange-500/10 text-orange-200"
                : step.done
                  ? "border-emerald-500/40 bg-emerald-500/10 text-emerald-200"
                  : "border-zinc-800 bg-zinc-950 text-zinc-300 hover:border-zinc-700 hover:text-zinc-100"
            }`}
          >
            {step.inProgress ? (
              <ClockCountdown size={16} className="shrink-0 text-orange-400" weight="bold" />
            ) : step.done ? (
              <CheckCircle size={16} className="shrink-0 text-emerald-400" weight="fill" />
            ) : (
              <Circle size={16} className="shrink-0 text-zinc-500" />
            )}
            <span className="font-mono text-zinc-400">{step.num}.</span>
            <span className="font-medium">{step.label}</span>
          </button>
        ))}
      </div>
    </section>
  );
}

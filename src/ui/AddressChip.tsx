import { ArrowSquareOut } from "@phosphor-icons/react";
import { middleTruncate } from "../domain/format.ts";
import { CopyButton } from "./CopyButton.tsx";

interface AddressChipProps {
  value: string;
  head?: number;
  tail?: number;
  explorerUrl?: string;
  surface?: "paper" | "inspector";
}

export function AddressChip({
  value,
  head = 5,
  tail = 5,
  explorerUrl,
  surface = "paper",
}: AddressChipProps) {
  const borderCol = surface === "inspector" ? "var(--engine-rule)" : "var(--rule)";
  const bgCol = surface === "inspector" ? "var(--engine-bg)" : "var(--paper-raised)";
  const textCol = surface === "inspector" ? "var(--engine-ink)" : "var(--ink)";
  const mutedCol = surface === "inspector" ? "var(--engine-ink-2)" : "var(--ink-2)";

  if (value.startsWith("preview-")) {
    return (
      <span
        className="inline-flex max-w-full items-center gap-1.5 px-2 py-0.5 font-ledger-mono text-[12px]"
        style={{
          backgroundColor: bgCol,
          border: `1px solid ${borderCol}`,
          borderRadius: "var(--r-control)",
          color: mutedCol,
        }}
        title={value}
      >
        <span>Not deployed</span>
      </span>
    );
  }

  return (
    <span
      className="inline-flex max-w-full items-center gap-1.5 px-2 py-0.5 font-ledger-mono text-[12px]"
      style={{
        backgroundColor: bgCol,
        border: `1px solid ${borderCol}`,
        borderRadius: "var(--r-control)",
        color: textCol,
      }}
      title={value}
    >
      <span className="truncate">{middleTruncate(value, head, tail)}</span>
      <span className="-mx-1.5 -my-1.5 inline-flex shrink-0" style={{ color: mutedCol }}>
        <CopyButton value={value} label={`Copy ${middleTruncate(value, 4, 4)}`} />
        {explorerUrl && (
          <a
            href={explorerUrl}
            target="_blank"
            rel="noreferrer"
            aria-label="Open on Stellar Expert"
            className="inline-flex h-[24px] w-[24px] items-center justify-center transition hover:opacity-80"
          >
            <ArrowSquareOut size={12} />
          </a>
        )}
      </span>
    </span>
  );
}

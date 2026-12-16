import { ArrowSquareOut, Check, Copy } from "@phosphor-icons/react";
import { useState } from "react";
import { middleTruncate } from "../domain/format.ts";

interface AddressChipProps {
  value: string;
  head?: number;
  tail?: number;
  explorerUrl?: string;
  surface?: "paper" | "inspector";
  full?: boolean;
}

export function AddressChip({
  value,
  head = 5,
  tail = 5,
  explorerUrl,
  surface = "paper",
  full = false,
}: AddressChipProps) {
  const [copied, setCopied] = useState(false);

  const handleCopy = async () => {
    try {
      await navigator.clipboard.writeText(value);
      setCopied(true);
      setTimeout(() => setCopied(false), 1200);
    } catch {
      // Clipboard unavailable in restricted browser contexts
    }
  };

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
      <span className={full ? "break-all" : "truncate"}>
        {full ? value : middleTruncate(value, head, tail)}
      </span>
      <button
        type="button"
        onClick={() => void handleCopy()}
        aria-label={`Copy ${middleTruncate(value, 4, 4)}`}
        className="inline-flex shrink-0 items-center transition hover:opacity-80"
        style={{ color: mutedCol }}
      >
        {copied ? <Check size={12} weight="bold" /> : <Copy size={12} />}
      </button>
      {explorerUrl && (
        <a
          href={explorerUrl}
          target="_blank"
          rel="noreferrer"
          aria-label="Open on Stellar Expert"
          className="inline-flex shrink-0 items-center transition hover:opacity-80"
          style={{ color: mutedCol }}
        >
          <ArrowSquareOut size={12} />
        </a>
      )}
    </span>
  );
}

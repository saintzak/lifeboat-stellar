import { ArrowSquareOut, Check, Copy } from "@phosphor-icons/react";
import { useState } from "react";

interface IdChipProps {
  value: string;
  prefixLen?: number;
  suffixLen?: number;
  href?: string;
  copyable?: boolean;
  label?: string;
}

export function middleTruncate(value: string, prefixLen = 6, suffixLen = 8): string {
  if (value.length <= prefixLen + suffixLen + 3) {
    return value;
  }
  return `${value.slice(0, prefixLen)}...${value.slice(-suffixLen)}`;
}

export function IdChip({
  value,
  prefixLen = 6,
  suffixLen = 8,
  href,
  copyable = true,
  label,
}: IdChipProps) {
  const [copied, setCopied] = useState(false);

  const handleCopy = async () => {
    await navigator.clipboard.writeText(value);
    setCopied(true);
    setTimeout(() => setCopied(false), 1400);
  };

  return (
    <span
      className="inline-flex min-w-0 max-w-full items-center gap-1.5 rounded border border-zinc-800 bg-zinc-950 px-2.5 py-1 text-xs"
      title={value}
    >
      {label && <span className="shrink-0 text-zinc-400">{label}</span>}
      <code className="truncate font-mono text-zinc-200">
        {middleTruncate(value, prefixLen, suffixLen)}
      </code>
      {copyable && (
        <button
          type="button"
          onClick={() => void handleCopy()}
          className="shrink-0 text-zinc-400 transition hover:text-zinc-100"
          aria-label={`Copy ${value}`}
        >
          {copied ? <Check size={13} className="text-emerald-400" /> : <Copy size={13} />}
        </button>
      )}
      {href && (
        <a
          href={href}
          target="_blank"
          rel="noreferrer"
          className="shrink-0 text-zinc-400 transition hover:text-emerald-400"
          aria-label={`Inspect ${value} on Stellar Expert`}
        >
          <ArrowSquareOut size={13} />
        </a>
      )}
    </span>
  );
}

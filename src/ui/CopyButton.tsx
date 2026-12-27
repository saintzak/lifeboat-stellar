import { Check, Copy } from "@phosphor-icons/react";
import { useState } from "react";

interface CopyButtonProps {
  value: string;
  label: string;
  className?: string;
}

export function CopyButton({ value, label, className = "h-[24px] w-[24px]" }: CopyButtonProps) {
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

  return (
    <button
      type="button"
      onClick={() => void handleCopy()}
      aria-label={copied ? "Copied" : label}
      className={`inline-flex items-center justify-center transition hover:opacity-80 ${className}`}
    >
      {copied ? <Check size={12} weight="bold" /> : <Copy size={12} />}
    </button>
  );
}

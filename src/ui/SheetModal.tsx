import { X } from "@phosphor-icons/react";
import type { ReactNode } from "react";

interface SheetModalProps {
  open: boolean;
  title: string;
  onClose: () => void;
  children: ReactNode;
}

export function SheetModal({ open, title, onClose, children }: SheetModalProps) {
  if (!open) return null;

  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center p-4"
      style={{ backgroundColor: "rgba(13, 34, 54, 0.56)" }}
      role="dialog"
      aria-modal="true"
      aria-label={title}
    >
      <div
        className="w-full max-w-lg p-6 shadow-xl"
        style={{
          backgroundColor: "var(--paper-raised)",
          border: "1px solid var(--rule-strong)",
          borderRadius: "var(--r-sheet)",
          color: "var(--ink)",
        }}
      >
        <div className="flex items-start justify-between gap-4 border-b border-[var(--rule)] pb-3">
          <h2 className="font-ledger-serif text-[20px] font-semibold text-[var(--ink)]">{title}</h2>
          <button
            type="button"
            onClick={onClose}
            aria-label="Close"
            className="p-1 text-[var(--ink-2)] transition hover:text-[var(--ink)]"
          >
            <X size={16} />
          </button>
        </div>
        <div className="mt-4">{children}</div>
      </div>
    </div>
  );
}

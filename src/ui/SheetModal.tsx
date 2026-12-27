import { X } from "@phosphor-icons/react";
import { useLayoutEffect, useRef, type ReactNode } from "react";

interface SheetModalProps {
  open: boolean;
  title: string;
  /** Blocks closing while a transaction is in flight. */
  busy?: boolean;
  onClose: () => void;
  children: ReactNode;
}

export function SheetModal({ open, ...rest }: SheetModalProps) {
  return open ? <OpenSheet {...rest} /> : null;
}

function OpenSheet({ title, busy = false, onClose, children }: Omit<SheetModalProps, "open">) {
  const dialogRef = useRef<HTMLDialogElement>(null);
  const titleRef = useRef<HTMLHeadingElement>(null);

  useLayoutEffect(() => {
    const dialog = dialogRef.current;
    if (!dialog) return;
    dialog.showModal();
    titleRef.current?.focus();
    return () => {
      // close() hands focus back to the control that opened the sheet, unless that control is
      // disabled while its action settles. Keyboard users then continue from the page itself.
      dialog.close();
      const focused = document.activeElement;
      if (focused === document.body || dialog.contains(focused)) {
        dialog.closest("main")?.focus({ preventScroll: true });
      }
    };
  }, []);

  return (
    <dialog
      ref={dialogRef}
      aria-label={title}
      onCancel={(e) => {
        e.preventDefault();
        if (!busy) onClose();
      }}
      onClose={() => {
        // Browsers let a repeated Escape skip the cancel event.
        const dialog = dialogRef.current;
        if (!dialog || dialog.open) return;
        if (busy) dialog.showModal();
        else onClose();
      }}
      className="sheet-dialog m-auto w-[calc(100%-2rem)] max-w-lg overflow-y-auto p-5 shadow-xl sm:p-6"
      style={{
        maxHeight: "calc(100dvh - 2rem)",
        backgroundColor: "var(--paper-raised)",
        border: "1px solid var(--rule-strong)",
        borderRadius: "var(--r-sheet)",
        color: "var(--ink)",
      }}
    >
      <div className="no-print flex items-start justify-between gap-4 border-b border-[var(--rule)] pb-3">
        <h2
          ref={titleRef}
          tabIndex={-1}
          className="font-ledger-serif text-[20px] font-semibold text-[var(--ink)] outline-none"
        >
          {title}
        </h2>
        <button
          type="button"
          onClick={onClose}
          disabled={busy}
          aria-label="Close"
          className="p-1 text-[var(--ink-2)] transition hover:text-[var(--ink)] disabled:cursor-not-allowed disabled:opacity-45"
        >
          <X size={16} />
        </button>
      </div>
      <div className="mt-4">{children}</div>
    </dialog>
  );
}

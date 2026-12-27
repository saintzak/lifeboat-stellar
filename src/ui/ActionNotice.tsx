import { ArrowSquareOut, CheckCircle, WarningCircle, X } from "@phosphor-icons/react";

export interface ActionNoticeContent {
  kind: "posted" | "refused" | "unconfirmed";
  text: string;
  explorerUrl?: string;
  ledger?: number;
}

interface ActionNoticeProps {
  notice: ActionNoticeContent | null;
  isMock: boolean;
  onDismiss: () => void;
}

export function ActionNotice({ notice, isMock, onDismiss }: ActionNoticeProps) {
  const posted = notice?.kind === "posted";
  const tone = posted
    ? "var(--posted)"
    : notice?.kind === "unconfirmed"
      ? "var(--seal-ink)"
      : "var(--refused)";
  const title = posted
    ? isMock
      ? "Simulated"
      : "Posted"
    : notice?.kind === "unconfirmed"
      ? "Not confirmed yet"
      : "Not completed";
  const Icon = posted ? CheckCircle : WarningCircle;

  return (
    <div
      role="status"
      className="no-print pointer-events-none fixed inset-x-0 bottom-0 z-40 flex justify-center px-4 pb-4"
    >
      {notice && (
        <div
          className="pointer-events-auto flex w-full max-w-xl items-start gap-2.5 p-3 text-[13px] shadow-lg"
          style={{
            backgroundColor: "var(--paper-raised)",
            border: `1px solid ${tone}`,
            borderRadius: "var(--r-control)",
          }}
        >
          <Icon size={18} weight="fill" className="mt-0.5 shrink-0" style={{ color: tone }} />
          <div className="min-w-0 flex-1">
            <div className="font-medium" style={{ color: tone }}>
              {title}
            </div>
            <div className="break-words text-[var(--ink)]">{notice.text}</div>
            {!isMock && notice.explorerUrl && (
              <a
                href={notice.explorerUrl}
                target="_blank"
                rel="noreferrer"
                className="mt-1 inline-flex items-center gap-1 underline underline-offset-2"
                style={{ color: tone }}
              >
                <span className="tnum">
                  View transaction
                  {notice.ledger ? ` (ledger ${new Intl.NumberFormat("en-US").format(notice.ledger)})` : ""}
                </span>
                <ArrowSquareOut size={12} />
              </a>
            )}
          </div>
          <button
            type="button"
            onClick={onDismiss}
            aria-label="Dismiss"
            className="p-1 text-[var(--ink-2)] transition hover:text-[var(--ink)]"
          >
            <X size={14} />
          </button>
        </div>
      )}
    </div>
  );
}

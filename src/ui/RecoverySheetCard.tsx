import { DownloadSimple, Printer } from "@phosphor-icons/react";
import { useEffect, useState } from "react";
import { UNDEPLOYED_PLACEHOLDER } from "../domain/vaultAddress.ts";
import {
  renderRecoverySheetQrSvg,
  type DerivedPqKeypair,
} from "../keys/recoverySheet.ts";
import { CopyButton } from "./CopyButton.tsx";
import { SealDisc } from "./Marks.tsx";

interface RecoverySheetCardProps {
  offlineKey: DerivedPqKeypair;
  vaultAddress?: string;
  /** Fits a dialog: drops the QR code on screen but keeps it on paper. */
  compact?: boolean;
  /** Adds a copy button to Group 4, for screens that ask the user to enter it. */
  copyGroup4?: boolean;
  /** Called after the sheet is written to a file. Printing cannot be confirmed by the browser. */
  onSaved?: () => void;
}

export function RecoverySheetCard({
  offlineKey,
  vaultAddress,
  compact = false,
  copyGroup4 = false,
  onSaved,
}: RecoverySheetCardProps) {
  const [qrSvg, setQrSvg] = useState<string>("");
  const groups = (offlineKey.sheetCode ?? "").split("-").filter(Boolean);

  useEffect(() => {
    let cancelled = false;
    if (!offlineKey.sheetCode) return;
    void renderRecoverySheetQrSvg(offlineKey.sheetCode, vaultAddress ?? UNDEPLOYED_PLACEHOLDER)
      .then((svg) => {
        if (!cancelled) setQrSvg(svg);
      })
      .catch(() => undefined);
    return () => {
      cancelled = true;
    };
  }, [offlineKey.sheetCode, vaultAddress]);

  const handleDownloadTxt = () => {
    const content = [
      "LIFEBOAT POST-QUANTUM RECOVERY SHEET (KEEP OFFLINE IN SAFE)",
      `Vault: ${vaultAddress ?? "not created yet, save this sheet again after deployment"}`,
      `Algorithm: NIST FIPS 204 ML-DSA-${offlineKey.tier}`,
      `Key Fingerprint: ${offlineKey.fingerprint}`,
      `Public Key SHA-256: ${offlineKey.sha256Hex}`,
      "",
      "Recovery Code (8 groups of 7 characters):",
      offlineKey.sheetCode ?? "",
      "",
      "Numbered verification words:",
      ...groups.map((g, i) => `  ${i + 1}. ${g}`),
    ].join("\n");
    const blob = new Blob([content], { type: "text/plain;charset=utf-8" });
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url;
    a.download = `lifeboat-recovery-sheet-${offlineKey.fingerprint}-${vaultAddress ? vaultAddress.slice(0, 6) : "before-deploy"}.txt`;
    a.click();
    URL.revokeObjectURL(url);
    onSaved?.();
  };

  return (
    <div
      className={`print-only-sheet ${compact ? "p-4" : "p-5"}`}
      style={{
        backgroundColor: "var(--paper-raised)",
        border: "1px solid var(--rule-strong)",
      }}
    >
      <div className="flex flex-wrap items-start justify-between gap-4 border-b border-[var(--rule)] pb-4">
        <div>
          <div className="flex items-center gap-2">
            <SealDisc size={10} />
            <h3 className="font-ledger-serif text-[18px] font-semibold text-[var(--ink)]">
              Lifeboat offline recovery sheet
            </h3>
          </div>
          <p className="mt-1 text-[13px] text-[var(--ink-2)]">
            Derives your ML-DSA-{offlineKey.tier} post-quantum key. Held in browser memory only; nothing touches disk unless you click Save .txt.
          </p>
        </div>

        <div className="no-print flex flex-wrap items-center gap-2">
          <button
            type="button"
            onClick={() => window.print()}
            className="inline-flex items-center gap-1.5 px-3 py-1.5 text-[13px] font-medium text-[var(--ink)] transition hover:bg-[var(--paper-sunk)]"
            style={{
              border: "1px solid var(--rule-strong)",
              borderRadius: "var(--r-control)",
            }}
          >
            <Printer size={14} />
            <span>Print sheet</span>
          </button>
          <button
            type="button"
            onClick={handleDownloadTxt}
            className="inline-flex items-center gap-1.5 px-3 py-1.5 text-[13px] font-medium text-[var(--ink)] transition hover:bg-[var(--paper-sunk)]"
            style={{
              border: "1px solid var(--rule-strong)",
              borderRadius: "var(--r-control)",
            }}
          >
            <DownloadSimple size={14} />
            <span>Save .txt</span>
          </button>
        </div>
      </div>

      <div className={`mt-4 grid grid-cols-1 gap-5 ${compact ? "" : "md:grid-cols-[1fr_144px]"}`}>
        <div>
          <div className="flex flex-wrap gap-x-6 gap-y-1 text-[12px] text-[var(--ink-2)]">
            <span>
              Fingerprint:{" "}
              <strong className="font-ledger-mono font-medium text-[var(--ink)]">
                {offlineKey.fingerprint}
              </strong>
            </span>
            <span>
              Tier: <strong className="font-medium text-[var(--ink)]">ML-DSA-{offlineKey.tier}</strong>
            </span>
          </div>

          <div className="mt-1 text-[12px] text-[var(--ink-2)]">
            Vault address:{" "}
            {vaultAddress ? (
              <strong className="break-all font-ledger-mono font-medium text-[var(--ink)]">{vaultAddress}</strong>
            ) : (
              "not created yet. Save this sheet again after deployment to include it."
            )}
          </div>

          <div className="mt-3 grid grid-cols-2 gap-2 sm:grid-cols-4">
            {groups.map((grp, idx) => (
              <div
                key={idx}
                className="relative px-2.5 py-2"
                style={{
                  backgroundColor: "var(--paper)",
                  border: "1px solid var(--rule)",
                  borderRadius: "var(--r-control)",
                }}
              >
                <div className="text-[11px] text-[var(--ink-3)] tnum">Group {idx + 1}</div>
                <div className="slashed-zero mt-0.5 font-ledger-mono text-[13px] font-medium tracking-wide text-[var(--ink)]">
                  {grp}
                </div>
                {copyGroup4 && idx === 3 && (
                  <CopyButton
                    value={grp}
                    label="Copy Group 4"
                    className="no-print absolute inset-y-0 right-0 w-[40px] text-[var(--ink-2)]"
                  />
                )}
              </div>
            ))}
          </div>
        </div>

        <div className={`${compact ? "hidden print:flex" : "flex"} flex-col items-center justify-center`}>
          {qrSvg ? (
            <div
              className="h-[132px] w-[132px] border border-[var(--rule)] bg-[var(--paper-raised)] p-1.5 [&>svg]:h-full [&>svg]:w-full"
              dangerouslySetInnerHTML={{ __html: qrSvg }}
              role="img"
              aria-label="Recovery sheet QR code"
            />
          ) : (
            <div className="h-[132px] w-[132px] border border-[var(--rule)] bg-[var(--paper-sunk)]" />
          )}
          <span className="mt-1.5 text-[11px] text-[var(--ink-3)]">Offline backup QR</span>
        </div>
      </div>
    </div>
  );
}

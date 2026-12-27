import { ArrowSquareOut, CheckCircle, WarningCircle } from "@phosphor-icons/react";
import { useEffect, useRef, useState } from "react";
import { assertActiveVault, type ActionReceiptResult, type VaultAdapter } from "../adapters/VaultAdapter.ts";
import { MOCK_DEMO_SHEET_CODE } from "../adapters/mockAdapter.ts";
import type { ActionLock } from "../domain/actionLock.ts";
import { computeRollingAllowanceView } from "../domain/allowance.ts";
import {
  formatClockTime,
  formatDurationShort,
  formatFingerprint,
  formatXlm,
  formatXlmAmount,
  limitWording,
  middleTruncate,
  xlmToStroops,
} from "../domain/format.ts";
import { evaluateSendDecision, sheetForSend } from "../domain/policy.ts";
import { PRODUCT_TAGLINE } from "../domain/product.ts";
import { TxOutcomeUnknownError } from "../domain/txOutcome.ts";
import type { VaultLogEntry, VaultSnapshot } from "../domain/types.ts";
import {
  generateRecoverySheetKey,
  normalizeSheetSymbols,
  parseOfflineRecoveryInput,
  sheetCodeForVault,
  type DerivedPqKeypair,
} from "../keys/recoverySheet.ts";
import { ActionNotice, type ActionNoticeContent } from "../ui/ActionNotice.tsx";
import { AddressChip } from "../ui/AddressChip.tsx";
import { BulkheadGauge } from "../ui/BulkheadGauge.tsx";
import { HoldButton } from "../ui/HoldButton.tsx";
import { PasskeyGlyph, SealDisc } from "../ui/Marks.tsx";
import { RecoverySheetCard } from "../ui/RecoverySheetCard.tsx";
import { RefillStrip } from "../ui/RefillStrip.tsx";
import { SheetModal } from "../ui/SheetModal.tsx";
import type { AppRoute } from "../ui/TopNavBar.tsx";

const PAYEES = [
  { label: "Cloud provider", address: "GCSQ4XEHFUI72RHSRIK3TMRJSB3LJNC2S24EFSDORKJHFCKK7ARGMJ5E" },
  { label: "Reserve treasury", address: "GDPW3K5JDMZP3LVW33ROTERMS2Q6DBXZILPO3FWZXXLPJ4ASDWPPNDIA" },
];

type ActiveSheet =
  | null
  | { kind: "freeze" }
  | { kind: "unfreeze" }
  | { kind: "verify_sheet" }
  | { kind: "rotate_offline" }
  | { kind: "propose_lifeboat" }
  | { kind: "cancel_lifeboat" }
  | { kind: "abandon_ship" };

interface VaultScreenProps {
  adapter: VaultAdapter;
  snapshot: VaultSnapshot;
  logs: VaultLogEntry[];
  nowSec: number;
  sessionSheetCode?: string | null;
  busy: boolean;
  actionLock: ActionLock;
  notice: ActionNoticeContent | null;
  onNotice: (vaultAddress: string, notice: ActionNoticeContent | null) => void;
  onRefresh: () => Promise<void>;
  onSheetCodeChange: (sheetCode: string) => void;
  onNavigate: (route: AppRoute) => void;
}

export function VaultScreen({
  adapter,
  snapshot,
  logs,
  nowSec,
  sessionSheetCode,
  busy,
  actionLock,
  notice,
  onNotice,
  onRefresh,
  onSheetCodeChange,
  onNavigate,
}: VaultScreenProps) {
  const { status } = snapshot;
  const isMock = adapter.modeName === "mock";
  const canSign = adapter.hasLocalSigner(snapshot.vaultAddress);
  const readOnlyShowcase = !canSign && snapshot.isDemo;
  const needsRecovery = !canSign && !snapshot.isDemo;
  const routeLink = (route: AppRoute, label: string) => (
    <a
      href={route}
      onClick={(e) => {
        e.preventDefault();
        onNavigate(route);
      }}
      className="underline underline-offset-2 hover:text-[var(--ink)]"
    >
      {label}
    </a>
  );

  const [actionIntent, setActionIntent] = useState<"transfer" | "approve">("transfer");
  const [selectedPayeeIdx, setSelectedPayeeIdx] = useState(0);
  const [customRecipient, setCustomRecipient] = useState("");
  const [useCustomRecipient, setUseCustomRecipient] = useState(false);
  const [amountInput, setAmountInput] = useState("35.00");

  const [sheetText, setSheetText] = useState(() =>
    sheetCodeForVault(sessionSheetCode, status.offlineKey.pubkeySha256Hex),
  );
  const [showSendSheet, setShowSendSheet] = useState(false);
  const [sheetError, setSheetError] = useState<string | null>(null);
  const [sendFeedback, setSendFeedback] = useState<{
    kind: "posted" | "refused";
    text: string;
    explorerUrl?: string;
    ledger?: number;
    isSimulation?: boolean;
    recordedProof?: {
      step: number;
      summary: string;
      explorerUrl: string;
    };
  } | null>(null);

  const [safetySheet, setSafetySheet] = useState<ActiveSheet>(null);
  const [modalSheetText, setModalSheetText] = useState(sheetText);
  const [showModalSheet, setShowModalSheet] = useState(false);
  const [modalLifeboatInput, setModalLifeboatInput] = useState("");
  const [modalResult, setModalResult] = useState<string | null>(null);
  const [freezeKeyChoice, setFreezeKeyChoice] = useState<"passkey" | "offline">("passkey");
  const [evacuateKeyChoice, setEvacuateKeyChoice] = useState<"passkey" | "offline">("passkey");
  const [cancelKeyChoice, setCancelKeyChoice] = useState<"passkey" | "offline">("passkey");
  const [rotatedCandidate, setRotatedCandidate] = useState<DerivedPqKeypair | null>(null);
  const [rotateConfirm, setRotateConfirm] = useState("");
  const [rotationUnconfirmed, setRotationUnconfirmed] = useState(false);
  const setNotice = (next: ActionNoticeContent | null) => onNotice(snapshot.vaultAddress, next);

  // An action can outlive this screen. Its result then goes to the notice, which App keeps.
  const mounted = useRef(true);
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);

  const allowance = computeRollingAllowanceView(status, nowSec);
  const limit = limitWording(status.policy.windowSecs);

  let amountStroops = 0n;
  let amountError: string | null = null;
  try {
    amountStroops = xlmToStroops(amountInput);
    if (amountStroops === 0n) amountError = "Enter an amount greater than zero.";
  } catch (err) {
    amountError = err instanceof Error ? err.message : String(err);
  }
  const amountValid = amountError === null;
  const overBalance =
    canSign && actionIntent === "transfer" && amountValid && amountStroops > snapshot.balanceStroops;
  const amountHint = overBalance
    ? `This vault holds only ${formatXlmAmount(snapshot.balanceStroops)}.`
    : amountInput.trim()
      ? amountError
      : null;
  const amountText = amountValid ? ` ${formatXlmAmount(amountStroops)}` : "";

  const recipientAddress = useCustomRecipient
    ? customRecipient.trim()
    : PAYEES[selectedPayeeIdx].address;
  const recipientLabel = useCustomRecipient
    ? middleTruncate(recipientAddress || "Custom address", 5, 5)
    : PAYEES[selectedPayeeIdx].label;

  const decision = evaluateSendDecision(
    status,
    {
      action: actionIntent,
      amountStroops: amountValid ? amountStroops : 0n,
      recipientLabel,
    },
    nowSec,
  );

  let parsedSendSheet: DerivedPqKeypair | null = null;
  let sendSheetMatches = false;
  if (sheetText.trim()) {
    try {
      parsedSendSheet = parseOfflineRecoveryInput(sheetText);
      sendSheetMatches = parsedSendSheet.sha256Hex === status.offlineKey.pubkeySha256Hex;
    } catch {
      parsedSendSheet = null;
    }
  }

  const handleSend = async (forcePasskeyOnly = false) => {
    if (!amountValid) return;
    try {
      await actionLock.run(async () => {
        setSheetError(null);
        setSendFeedback(null);
        setNotice(null);
        assertActiveVault(adapter, snapshot.vaultAddress);
        const offlineSecret = sheetForSend(decision.keysNeeded, forcePasskeyOnly, parsedSendSheet);
        if (decision.keysNeeded === "both" && !forcePasskeyOnly) {
          if (!offlineSecret) {
            throw new Error("Enter your offline recovery sheet code to co-sign.");
          }
          if (!sendSheetMatches) {
            throw new Error("This recovery sheet does not match this vault's current offline key.");
          }
        }
        const { logEntry, recordedProof } = await adapter.send({
          action: actionIntent,
          recipient: recipientAddress,
          recipientLabel,
          amountStroops,
          forcePasskeyOnly,
          offlineSecret,
        });
        const text = logEntry.outcome === "posted" ? logEntry.description : logEntry.detail;
        if (mounted.current) {
          setSendFeedback({
            kind: logEntry.outcome,
            text,
            explorerUrl: isMock ? undefined : logEntry.explorerUrl,
            ledger: isMock ? undefined : logEntry.ledger,
            isSimulation: logEntry.outcome === "refused" && !logEntry.explorerUrl,
            recordedProof: isMock ? undefined : recordedProof,
          });
        } else {
          setNotice({ kind: logEntry.outcome, text, explorerUrl: logEntry.explorerUrl, ledger: logEntry.ledger });
        }
        await onRefresh();
      });
    } catch (err) {
      const text = err instanceof Error ? err.message : String(err);
      if (err instanceof TxOutcomeUnknownError) await showUnconfirmed(err);
      else if (mounted.current) setSheetError(text);
      else setNotice({ kind: "refused", text });
    }
  };

  const showUnconfirmed = async (err: TxOutcomeUnknownError, advice?: string) => {
    setSafetySheet(null);
    setNotice({
      kind: "unconfirmed",
      text: advice ? `${err.message} ${advice}` : err.message,
      explorerUrl: err.explorerUrl,
    });
    await onRefresh();
  };

  const runAction = async (
    action: () => Promise<ActionReceiptResult>,
    options: {
      inSheet?: boolean;
      onSettled?: () => void;
      onUnconfirmed?: () => void;
      unconfirmedAdvice?: string;
    } = {},
  ) => {
    try {
      await actionLock.run(async () => {
        setModalResult(null);
        setSendFeedback(null);
        setSheetError(null);
        setNotice(null);
        assertActiveVault(adapter, snapshot.vaultAddress);
        const { logEntry } = await action();
        options.onSettled?.();
        if (options.inSheet) setSafetySheet(null);
        setNotice({
          kind: logEntry.outcome,
          text:
            logEntry.actionKind === "evacuate" || logEntry.actionKind === "recovery_finalize"
              ? `${logEntry.description}. ${logEntry.detail}`
              : logEntry.description,
          explorerUrl: logEntry.explorerUrl,
          ledger: logEntry.ledger,
        });
        await onRefresh();
      });
    } catch (err) {
      const text = err instanceof Error ? err.message : String(err);
      if (err instanceof TxOutcomeUnknownError) {
        options.onUnconfirmed?.();
        await showUnconfirmed(err, options.unconfirmedAdvice);
      } else if (options.inSheet && mounted.current) setModalResult(text);
      else setNotice({ kind: "refused", text });
    }
  };

  const handleVerifySheet = async () => {
    try {
      await actionLock.run(async () => {
        setModalResult(null);
        assertActiveVault(adapter, snapshot.vaultAddress);
        const key = parseOfflineRecoveryInput(modalSheetText);
        setModalResult((await adapter.verifyOfflineSheetOnChain(key)).summary);
      });
    } catch (err) {
      setModalResult(err instanceof Error ? err.message : String(err));
    }
  };

  const openSafetySheet = (kind: NonNullable<ActiveSheet>["kind"]) => {
    setModalResult(null);
    setSafetySheet({ kind });
  };

  const rotateGroup4 = rotatedCandidate?.sheetCode?.split("-")[3] ?? "";
  const rotateSheetSaved =
    rotateGroup4 !== "" && normalizeSheetSymbols(rotateConfirm) === rotateGroup4;

  const otherSweepTokens = status.sweepTokens.filter((t) => t !== status.policy.spendToken).length;
  const unnamedSweepTokens = Math.max(0, otherSweepTokens - snapshot.extraBalances.length);
  const sweepNames = [
    "all its XLM",
    ...snapshot.extraBalances.map((t) => t.symbol),
    ...(unnamedSweepTokens > 0
      ? [`${unnamedSweepTokens} other registered token${unnamedSweepTokens === 1 ? "" : "s"}`]
      : []),
  ];
  const sweepSummary =
    sweepNames.length === 1
      ? sweepNames[0]
      : `${sweepNames.slice(0, -1).join(", ")} and ${sweepNames[sweepNames.length - 1]}`;

  const renderModalSheetInput = (label = "Offline recovery sheet") => (
    <div>
      <div className="flex items-center justify-between gap-2 text-[13px]">
        <label htmlFor="modal-sheet-input" className="font-medium text-[var(--ink)]">
          {label}
        </label>
        <div className="flex items-center gap-3">
          <button
            type="button"
            onClick={() => setShowModalSheet((v) => !v)}
            className="text-[12px] text-[var(--ink-2)] underline underline-offset-2 hover:text-[var(--ink)]"
          >
            {showModalSheet ? "Hide" : "Show"}
          </button>
          {isMock && (
            <button
              type="button"
              onClick={() => setModalSheetText(MOCK_DEMO_SHEET_CODE)}
              className="text-[12px] text-[var(--ink-2)] underline underline-offset-2 hover:text-[var(--ink)]"
            >
              Fill preview sheet
            </button>
          )}
        </div>
      </div>
      <input
        id="modal-sheet-input"
        type={showModalSheet ? "text" : "password"}
        value={modalSheetText}
        onChange={(e) => setModalSheetText(e.target.value)}
        autoComplete="off"
        spellCheck={false}
        autoCapitalize="off"
        placeholder="Enter 8-group sheet code"
        className="mt-1.5 w-full px-3 py-2 font-ledger-mono text-[13px] text-[var(--ink)]"
        style={{
          backgroundColor: "var(--paper)",
          border: "1px solid var(--rule-strong)",
          borderRadius: "var(--r-control)",
        }}
      />
      <p className="mt-1 text-[12px] text-[var(--ink-3)]">
        Checked in this browser. Never sent or stored.
      </p>
    </div>
  );

  // No recorded transaction shows approve() refused while frozen.
  const citedStep =
    actionIntent === "approve" ? (status.frozen ? null : 7) : status.frozen ? 10 : 6;

  const recoveryCountdown = status.recovery
    ? Math.max(0, status.recovery.etaTimestamp - nowSec)
    : 0;
  const lifeboatCountdown = status.lifeboat.pending
    ? Math.max(0, status.lifeboat.pending.etaTimestamp - nowSec)
    : 0;
  const sortedLogs = [...logs].sort((a, b) => b.timestampSec - a.timestampSec);

  return (
    <div className="mx-auto max-w-[1200px] px-4 py-6 sm:px-6 lg:px-8">
      {/* Status banner separating simulated offline preview from live Testnet */}
      {(snapshot.isDemo || needsRecovery) && (
        <div
          className="mb-5 border-b pb-3 text-[13px]"
          style={{ borderColor: "var(--rule)", color: "var(--ink-2)" }}
        >
          {isMock ? (
            <>
              Simulated offline preview, no Testnet calls. Explore the two-key ledger, open{" "}
              <a
                href="#/inspector"
                onClick={(e) => {
                  e.preventDefault();
                  onNavigate("#/inspector");
                }}
                className="underline underline-offset-2 hover:text-[var(--ink)]"
              >
                Protocol inspector
              </a>
              , or{" "}
              <a
                href="./#/"
                className="underline underline-offset-2 hover:text-[var(--ink)]"
              >
                switch to live Testnet
              </a>
              .
            </>
          ) : needsRecovery ? (
            <>
              This browser has no passkey for this vault. You can still freeze it or abandon ship with the offline sheet, or{" "}
              {routeLink("#/recover", "recover it")} to put a passkey on this device.
            </>
          ) : (
            <>
              <p className="max-w-[60ch] font-ledger-serif text-[18px] leading-snug text-[var(--ink)] sm:text-[20px]">
                {PRODUCT_TAGLINE}
              </p>
              <div className="mt-3 flex flex-wrap items-center gap-x-4 gap-y-2">
                <a
                  href="#/new"
                  onClick={(e) => {
                    e.preventDefault();
                    onNavigate("#/new");
                  }}
                  className="px-3.5 py-1.5 font-semibold transition hover:opacity-95"
                  style={{
                    backgroundColor: "var(--navy)",
                    color: "var(--navy-ink)",
                    borderRadius: "var(--r-control)",
                  }}
                >
                  Create your own vault
                </a>
                <a
                  href="?preview=mock#/"
                  className="font-medium text-[var(--ink)] underline underline-offset-2"
                >
                  Try the offline preview
                </a>
                <span>Below: a shared Testnet vault, read-only.</span>
              </div>
            </>
          )}
        </div>
      )}

      {/* Conditional Safety Alert Bands */}
      {status.recovery && (
        <div
          className="mb-5 flex flex-wrap items-center justify-between gap-4 px-5 py-3.5"
          style={{
            backgroundColor: "var(--seal)",
            color: "var(--ink)",
            borderRadius: "var(--r-control)",
          }}
        >
          <div className="min-w-0">
            <div className="text-[15px] font-semibold">
              Recovery started with your offline key ·{" "}
              <span className="tnum">
                {recoveryCountdown > 0
                  ? `Activates in ${formatDurationShort(recoveryCountdown)}`
                  : "Ready to finalize"}
              </span>
            </div>
            <div className="mt-0.5 text-[13px]">
              Replacement passkey{" "}
              <code className="font-ledger-mono">
                {middleTruncate(status.recovery.newPasskeyPubkeyHex, 8, 6)}
              </code>
              . Your active passkey can veto until it is finalized.
            </div>
          </div>
          <div className="flex flex-wrap items-center gap-2">
            {canSign && (
              <button
                type="button"
                disabled={busy}
                onClick={() => void runAction(() => adapter.vetoRecovery())}
                className="px-3.5 py-1.5 text-[13px] font-semibold transition disabled:opacity-60"
                style={{
                  backgroundColor: "var(--paper-raised)",
                  border: "1px solid var(--ink)",
                  borderRadius: "var(--r-control)",
                  color: "var(--ink)",
                }}
              >
                Veto with passkey
              </button>
            )}
            {recoveryCountdown > 0 ? (
              <span
                className="px-2.5 py-1.5 text-[13px] font-medium tnum"
                style={{ color: "var(--ink)" }}
              >
                Wait {formatDurationShort(recoveryCountdown)}
              </span>
            ) : (
              <button
                type="button"
                disabled={busy}
                onClick={() => void runAction(() => adapter.finalizeRecovery())}
                className="px-3.5 py-1.5 text-[13px] font-semibold transition"
                style={{
                  backgroundColor: "var(--navy)",
                  border: "1px solid var(--ink)",
                  borderRadius: "var(--r-control)",
                  color: "var(--navy-ink)",
                }}
              >
                Finalize recovery
              </button>
            )}
          </div>
        </div>
      )}

      {status.frozen && (
        <div
          className="surface-navy mb-5 flex flex-wrap items-center justify-between gap-4 px-5 py-3.5"
          style={{
            backgroundColor: "var(--navy)",
            color: "var(--navy-ink)",
            borderRadius: "var(--r-control)",
          }}
        >
          <div className="min-w-0">
            <div className="text-[15px] font-semibold">Passkey-only spending is frozen</div>
            <div className="mt-0.5 text-[13px] opacity-90">
              Transfers require both keys. Single-key evacuation to your lifeboat address and recovery veto remain active.
            </div>
          </div>
          {canSign && (
            <button
              type="button"
              disabled={busy}
              onClick={() => {
                openSafetySheet("unfreeze");
              }}
              className="px-3.5 py-1.5 text-[13px] font-semibold disabled:opacity-60"
              style={{
                backgroundColor: "var(--paper-raised)",
                borderRadius: "var(--r-control)",
                color: "var(--ink)",
              }}
            >
              Unfreeze with both keys
            </button>
          )}
        </div>
      )}

      {status.lifeboat.pending && (
        <div
          className="mb-5 flex flex-wrap items-center justify-between gap-4 px-5 py-3"
          style={{
            backgroundColor: "var(--paper-raised)",
            border: "1px solid var(--seal)",
            borderRadius: "var(--r-control)",
          }}
        >
          <div className="text-[13px] text-[var(--ink)]">
            Lifeboat address change to{" "}
            <code className="font-ledger-mono">
              {middleTruncate(status.lifeboat.pending.newLifeboat, 6, 6)}
            </code>{" "}
            {lifeboatCountdown > 0 ? "can be applied in" : "is"}{" "}
            <strong className="tnum">
              {lifeboatCountdown > 0 ? formatDurationShort(lifeboatCountdown) : "ready to apply"}
            </strong>
            . Either key can cancel.
          </div>
          <div className="flex items-center gap-2">
            <button
              type="button"
              disabled={busy || readOnlyShowcase}
              onClick={() => {
                setCancelKeyChoice(canSign ? "passkey" : "offline");
                openSafetySheet("cancel_lifeboat");
              }}
              className="px-3 py-1 text-[13px] font-medium disabled:cursor-not-allowed disabled:opacity-45"
              style={{
                border: "1px solid var(--rule-strong)",
                borderRadius: "var(--r-control)",
                color: "var(--ink)",
              }}
            >
              Cancel change
            </button>
            <button
              type="button"
              disabled={busy || lifeboatCountdown > 0}
              onClick={() => void runAction(() => adapter.applyLifeboatChange())}
              className="px-3 py-1 text-[13px] font-medium"
              style={{
                backgroundColor: lifeboatCountdown > 0 ? "var(--paper-sunk)" : "var(--navy)",
                color: lifeboatCountdown > 0 ? "var(--ink-3)" : "var(--navy-ink)",
                borderRadius: "var(--r-control)",
              }}
            >
              Apply
            </button>
          </div>
        </div>
      )}

      {/* Primary 12-Column Vault Grid */}
      <div className="grid grid-cols-1 gap-8 lg:grid-cols-12">
        {/* Cols 1-7: Balance + Double Rule + Bulkhead Gauge + Rolling Refill Strip + Recent Activity */}
        <section className="space-y-6 lg:col-span-7">
          <div className="space-y-6">
            <div>
              <div className="flex flex-wrap items-center justify-between gap-2">
                <span className="text-[13px] text-[var(--ink-2)]">Total balance</span>
                <AddressChip
                  value={snapshot.vaultAddress}
                  head={6}
                  tail={6}
                  explorerUrl={
                    isMock
                      ? undefined
                      : `https://stellar.expert/explorer/testnet/contract/${snapshot.vaultAddress}`
                  }
                />
              </div>

              <div className="mt-1.5 flex flex-wrap items-baseline gap-3">
                <h1 className="font-ledger-serif text-[36px] font-semibold leading-none tracking-[-0.02em] text-[var(--ink)] tnum sm:text-[44px]">
                  {formatXlmAmount(snapshot.balanceStroops)}
                </h1>
                {snapshot.extraBalances.map((tok) => (
                  <span key={tok.tokenId} className="tnum text-[15px] text-[var(--ink-2)]">
                    + {formatXlm(tok.balanceStroops)} {tok.symbol}
                  </span>
                ))}
              </div>

              <div className="double-rule mt-3 w-full" aria-hidden="true" />
            </div>

            <BulkheadGauge
              totalBalanceStroops={snapshot.balanceStroops}
              dailyLimitStroops={status.policy.dailyLimitStroops}
              windowSecs={status.policy.windowSecs}
              remainingStroops={allowance.remainingStroops}
              previewSendStroops={amountValid ? amountStroops : 0n}
              isApproveIntent={actionIntent === "approve"}
              frozen={status.frozen}
            />

            <RefillStrip status={status} view={allowance} nowSec={nowSec} />
          </div>

          {sortedLogs.length > 0 && (
            <div className="hidden border-t border-[var(--rule)] pt-4 lg:block">
              <div className="flex items-baseline justify-between gap-2 text-[12px] text-[var(--ink-2)]">
                <span className="font-medium text-[var(--ink)]">Recent activity</span>
                <a
                  href="#vault-full-log"
                  onClick={(e) => {
                    e.preventDefault();
                    document.getElementById("vault-full-log")?.scrollIntoView({ behavior: "smooth" });
                  }}
                  className="underline underline-offset-2 hover:text-[var(--ink)]"
                >
                  Full log ({sortedLogs.length})
                </a>
              </div>
              <div className="mt-2 divide-y divide-[var(--rule)] border-t border-[var(--rule)] text-[13px]">
                {sortedLogs.slice(0, 3).map((entry) => (
                  <div
                    key={entry.id}
                    className="flex items-center justify-between gap-3 py-2"
                  >
                    <div className="flex min-w-0 items-baseline gap-2.5">
                      {!entry.timeUnknown && (
                        <span className="shrink-0 font-ledger-mono text-[11px] text-[var(--ink-3)] tnum">
                          {formatClockTime(entry.timestampSec)}
                        </span>
                      )}
                      <span className="truncate text-[var(--ink)]">{entry.description}</span>
                    </div>
                    <span
                      className="shrink-0 text-[12px] font-medium"
                      style={{
                        color:
                          entry.outcome === "refused"
                            ? "var(--refused)"
                            : isMock
                              ? "var(--ink-2)"
                              : "var(--posted)",
                      }}
                    >
                      {entry.outcome === "refused" ? "Refused" : isMock ? "Preview" : "Posted"}
                    </span>
                  </div>
                ))}
              </div>
            </div>
          )}

          <p
            className="hidden border-t pt-3 text-[12px] lg:block"
            style={{ borderColor: "var(--rule)", color: "var(--ink-2)" }}
          >
            One key can freeze or evacuate. Two keys required above your {limit.name}.
          </p>
        </section>

        {/* Cols 8-12: Send Decision Sheet */}
        <section
          className="self-start p-5 lg:col-span-5"
          style={{
            backgroundColor: "var(--paper-raised)",
            border: "1px solid var(--rule-strong)",
          }}
        >
          <div className="border-b border-[var(--rule)] pb-3">
            <h2 className="font-ledger-serif text-[22px] font-semibold text-[var(--ink)]">Send</h2>
          </div>

          <div className="mt-4 space-y-4">
            <div>
              <div className="flex items-center justify-between text-[13px]">
                <label htmlFor="send-recipient" className="font-medium text-[var(--ink)]">
                  {actionIntent === "approve" ? "Spender" : "To"}
                </label>
                <button
                  type="button"
                  onClick={() => setUseCustomRecipient((v) => !v)}
                  className="text-[12px] text-[var(--ink-2)] underline underline-offset-2 hover:text-[var(--ink)]"
                >
                  {useCustomRecipient ? "Use saved payee" : "Paste address"}
                </button>
              </div>
              {useCustomRecipient ? (
                <input
                  id="send-recipient"
                  type="text"
                  value={customRecipient}
                  onChange={(e) => setCustomRecipient(e.target.value)}
                  placeholder="G... or C..."
                  className="mt-1.5 w-full px-3 py-2 font-ledger-mono text-[13px] text-[var(--ink)]"
                  style={{
                    backgroundColor: "var(--paper)",
                    border: "1px solid var(--rule-strong)",
                    borderRadius: "var(--r-control)",
                  }}
                />
              ) : (
                <select
                  id="send-recipient"
                  value={selectedPayeeIdx}
                  onChange={(e) => setSelectedPayeeIdx(Number(e.target.value))}
                  className="mt-1.5 w-full px-3 py-2 text-[14px] text-[var(--ink)]"
                  style={{
                    backgroundColor: "var(--paper)",
                    border: "1px solid var(--rule-strong)",
                    borderRadius: "var(--r-control)",
                  }}
                >
                  {PAYEES.map((p, idx) => (
                    <option key={p.address} value={idx}>
                      {p.label} ({middleTruncate(p.address, 4, 4)})
                    </option>
                  ))}
                </select>
              )}
            </div>

            <div>
              <label htmlFor="send-amount" className="block text-[13px] font-medium text-[var(--ink)]">
                {actionIntent === "approve" ? "Spender allowance cap" : "Amount"}
              </label>
              <div
                className="field-shell mt-1.5 flex items-baseline justify-between px-3 py-2"
                style={{
                  backgroundColor: "var(--paper)",
                  border: "1px solid var(--rule-strong)",
                  borderRadius: "var(--r-control)",
                }}
              >
                <input
                  id="send-amount"
                  type="text"
                  inputMode="decimal"
                  aria-invalid={amountHint !== null}
                  aria-describedby={amountHint ? "send-amount-hint" : undefined}
                  value={amountInput}
                  onChange={(e) => {
                    setAmountInput(e.target.value);
                    setSendFeedback(null);
                  }}
                  className="w-full bg-transparent text-[26px] font-medium leading-none text-[var(--ink)] outline-none tnum"
                />
                <span className="ml-2 text-[13px] font-medium text-[var(--ink-2)]">XLM</span>
              </div>
              {amountHint && (
                <p id="send-amount-hint" role="alert" className="mt-1 text-[12px] text-[var(--refused)]">
                  {amountHint}
                </p>
              )}
            </div>

            {/* Policy verdict & required keys */}
            <div
              className="p-3.5"
              style={{
                backgroundColor: "var(--paper)",
                border: "1px solid var(--rule)",
                borderLeft: decision.crossesBulkhead ? "3px solid var(--seal)" : "1px solid var(--rule)",
                borderRadius: "var(--r-control)",
              }}
            >
              <div className="flex flex-wrap items-center justify-between gap-2">
                <span className="text-[13px] font-medium text-[var(--ink-2)]">Keys needed</span>
                <div className="flex flex-wrap items-center gap-1.5">
                  <span
                    className="inline-flex items-center gap-1 px-2 py-0.5 text-[12px] font-medium text-[var(--ink)]"
                    style={{
                      backgroundColor: "var(--paper-raised)",
                      border: "1px solid var(--rule-strong)",
                      borderRadius: "var(--r-control)",
                    }}
                  >
                    <PasskeyGlyph className="h-3.5 w-3.5" />
                    <span>Passkey</span>
                  </span>

                  {decision.keysNeeded === "both" && (
                    <>
                      <span className="text-[12px] text-[var(--ink-2)]">+</span>
                      <span
                        className="inline-flex items-center gap-1.5 px-2 py-0.5 text-[12px] font-semibold"
                        style={{
                          backgroundColor: "var(--seal)",
                          color: "var(--ink)",
                          borderRadius: "var(--r-control)",
                        }}
                      >
                        <span
                          aria-hidden="true"
                          className="h-2 w-2 rounded-full"
                          style={{ backgroundColor: "var(--ink)" }}
                        />
                        <span>Offline key</span>
                      </span>
                    </>
                  )}
                </div>
              </div>

              <p className="mt-2 text-[13px] leading-snug text-[var(--ink)]">{decision.reason}</p>
              {decision.refillHint && (
                <p className="mt-1 text-[13px] font-medium text-[var(--seal-ink)]">
                  {decision.refillHint}
                </p>
              )}
            </div>

            {/* Inline Offline Key Unlock when crossing bulkhead */}
            {decision.keysNeeded === "both" && (
              <div>
                <div className="flex items-center justify-between gap-2 text-[12px]">
                  <label htmlFor="send-sheet-input" className="font-medium text-[var(--ink)]">
                    Offline recovery sheet ({formatFingerprint(status.offlineKey.pubkeySha256Hex)})
                  </label>
                  <button
                    type="button"
                    onClick={() => setShowSendSheet((v) => !v)}
                    className="text-[var(--ink-2)] underline underline-offset-2 hover:text-[var(--ink)]"
                  >
                    {showSendSheet ? "Hide" : "Show"}
                  </button>
                </div>
                <input
                  id="send-sheet-input"
                  type={showSendSheet ? "text" : "password"}
                  value={sheetText}
                  onChange={(e) => {
                    setSheetText(e.target.value);
                    setSheetError(null);
                  }}
                  autoComplete="off"
                  spellCheck={false}
                  autoCapitalize="off"
                  placeholder="Enter 8-group sheet code"
                  className="mt-1 w-full px-3 py-1.5 font-ledger-mono text-[12px] text-[var(--ink)]"
                  style={{
                    backgroundColor: "var(--paper)",
                    border: `1px solid ${sendSheetMatches ? "var(--posted)" : "var(--rule-strong)"}`,
                    borderRadius: "var(--r-control)",
                  }}
                />
                <div className="mt-1 flex items-center justify-between text-[12px]">
                  <span style={{ color: sheetText.trim() ? (sendSheetMatches ? "var(--posted)" : "var(--refused)") : "var(--ink-3)" }}>
                    {sheetText.trim()
                      ? sendSheetMatches
                        ? `Matches ML-DSA-${status.offlineKey.tier} seal`
                        : "Does not match this vault's current offline key"
                      : "Checked in this browser. Never sent or stored."}
                  </span>
                </div>
              </div>
            )}

            {sheetError && (
              <div
                role="alert"
                className="flex items-start gap-2 p-2.5 text-[13px]"
                style={{
                  backgroundColor: "var(--refused-soft)",
                  color: "var(--refused)",
                  border: "1px solid var(--refused)",
                  borderRadius: "var(--r-control)",
                }}
              >
                <WarningCircle size={16} className="mt-0.5 shrink-0" />
                <span>{sheetError}</span>
              </div>
            )}

            {sendFeedback && (
              <div
                role="status"
                className="flex items-start justify-between gap-2 p-3 text-[13px]"
                style={{
                  backgroundColor: "var(--paper)",
                  border: `1px solid ${
                    sendFeedback.kind === "posted" ? "var(--posted)" : "var(--refused)"
                  }`,
                  borderRadius: "var(--r-control)",
                }}
              >
                <div className="flex items-start gap-2">
                  {sendFeedback.kind === "posted" ? (
                    <CheckCircle
                      size={16}
                      weight="fill"
                      className="mt-0.5 shrink-0"
                      style={{ color: "var(--posted)" }}
                    />
                  ) : (
                    <WarningCircle
                      size={16}
                      weight="fill"
                      className="mt-0.5 shrink-0"
                      style={{ color: "var(--refused)" }}
                    />
                  )}
                  <div>
                    <div
                      className="font-medium"
                      style={{
                        color: sendFeedback.kind === "posted" ? "var(--posted)" : "var(--refused)",
                      }}
                    >
                      {sendFeedback.kind === "posted"
                        ? isMock
                          ? "Simulated"
                          : "Posted"
                        : isMock || sendFeedback.isSimulation
                          ? "Refused (not submitted)"
                          : "Refused"}
                    </div>
                    <div className="text-[var(--ink)]">{sendFeedback.text}</div>
                    {sendFeedback.recordedProof && (
                      <div className="mt-1.5 text-[12px]">
                        <a
                          href={sendFeedback.recordedProof.explorerUrl}
                          target="_blank"
                          rel="noreferrer"
                          className="inline-flex items-center gap-1 font-ledger-mono underline underline-offset-2"
                          style={{ color: "var(--posted)" }}
                        >
                          <span>Recorded on-chain proof: {sendFeedback.recordedProof.summary}</span>
                          <ArrowSquareOut size={12} />
                        </a>
                      </div>
                    )}
                  </div>
                </div>

                {!isMock && sendFeedback.explorerUrl && sendFeedback.ledger && (
                  <a
                    href={sendFeedback.explorerUrl}
                    target="_blank"
                    rel="noreferrer"
                    className="inline-flex shrink-0 items-center gap-1 font-ledger-mono text-[12px] text-[var(--posted)] underline underline-offset-2"
                  >
                    <span>L{new Intl.NumberFormat("en-US").format(sendFeedback.ledger)}</span>
                    <ArrowSquareOut size={12} />
                  </a>
                )}
              </div>
            )}

            {readOnlyShowcase || needsRecovery ? (
              <button
                type="button"
                onClick={() => onNavigate(readOnlyShowcase ? "#/new" : "#/recover")}
                className="w-full py-2.5 text-[14px] font-semibold transition hover:opacity-95 active:scale-[0.99]"
                style={{
                  backgroundColor: "var(--navy)",
                  color: "var(--navy-ink)",
                  borderRadius: "var(--r-control)",
                }}
              >
                {readOnlyShowcase ? "Create your own vault to send" : "Recover this vault to send"}
              </button>
            ) : (
              <button
                type="button"
                disabled={busy || !amountValid || overBalance}
                onClick={() => void handleSend(false)}
                className="w-full py-2.5 text-[14px] font-semibold transition hover:opacity-95 active:scale-[0.99] disabled:opacity-45"
                style={{
                  backgroundColor: decision.keysNeeded === "both" ? "var(--seal)" : "var(--navy)",
                  color: decision.keysNeeded === "both" ? "var(--ink)" : "var(--navy-ink)",
                  borderRadius: "var(--r-control)",
                }}
              >
                {busy
                  ? "Signing and verifying..."
                  : actionIntent === "approve"
                    ? `Approve${amountText} with passkey + offline key`
                    : decision.keysNeeded === "both"
                      ? `Send${amountText} with passkey + offline key`
                      : `Send${amountText} with passkey`}
              </button>
            )}

            {/* Collapsed Demo / Test Controls */}
            <details className="border-t border-[var(--rule)] pt-3 text-[12px]">
              <summary className="cursor-pointer select-none font-medium text-[var(--ink-2)] hover:text-[var(--ink)]">
                Demo controls
              </summary>
              <div className="mt-2.5 space-y-2.5">
                <div className="flex flex-wrap gap-1.5">
                  <button
                    type="button"
                    onClick={() => {
                      setActionIntent("transfer");
                      setAmountInput("35.00");
                      setSendFeedback(null);
                    }}
                    className="px-2 py-1 tnum"
                    style={{
                      backgroundColor:
                        actionIntent === "transfer" && amountInput === "35.00"
                          ? "var(--navy)"
                          : "var(--paper)",
                      color:
                        actionIntent === "transfer" && amountInput === "35.00"
                          ? "var(--navy-ink)"
                          : "var(--ink-2)",
                      border: "1px solid var(--rule-strong)",
                      borderRadius: "var(--r-control)",
                    }}
                  >
                    35.00 XLM
                  </button>
                  <button
                    type="button"
                    onClick={() => {
                      setActionIntent("transfer");
                      setAmountInput("250.00");
                      setSendFeedback(null);
                    }}
                    className="px-2 py-1 tnum"
                    style={{
                      backgroundColor:
                        actionIntent === "transfer" && amountInput === "250.00"
                          ? "var(--navy)"
                          : "var(--paper)",
                      color:
                        actionIntent === "transfer" && amountInput === "250.00"
                          ? "var(--navy-ink)"
                          : "var(--ink-2)",
                      border: "1px solid var(--rule-strong)",
                      borderRadius: "var(--r-control)",
                    }}
                  >
                    250.00 XLM
                  </button>
                  <button
                    type="button"
                    onClick={() => {
                      setActionIntent("approve");
                      setAmountInput("500.00");
                      setSendFeedback(null);
                    }}
                    className="px-2 py-1"
                    style={{
                      backgroundColor: actionIntent === "approve" ? "var(--navy)" : "var(--paper)",
                      color: actionIntent === "approve" ? "var(--navy-ink)" : "var(--ink-2)",
                      border: "1px solid var(--rule-strong)",
                      borderRadius: "var(--r-control)",
                    }}
                  >
                    approve()
                  </button>
                  {isMock && (
                    <button
                      type="button"
                      onClick={() => setSheetText(MOCK_DEMO_SHEET_CODE)}
                      className="px-2 py-1 text-[var(--ink-2)] underline underline-offset-2 hover:text-[var(--ink)]"
                    >
                      Fill preview sheet
                    </button>
                  )}
                </div>

                {decision.keysNeeded === "both" && (
                  <button
                    type="button"
                    disabled={busy || !amountValid}
                    onClick={() => void handleSend(true)}
                    className="text-left font-medium underline underline-offset-2 disabled:opacity-45"
                    style={{ color: "var(--refused)" }}
                  >
                    {isMock
                      ? "Try sending with the passkey only (simulated refusal)."
                      : !canSign
                        ? `Try sending with the passkey only (policy check${citedStep ? `; cites recorded Step ${citedStep} proof` : ""}).`
                        : "Try sending with the passkey only (refused in Testnet RPC simulation)."}
                  </button>
                )}
              </div>
            </details>
          </div>
        </section>
      </div>

      {/* Safety Strip: 3 Uniform Ruled Rows */}
      <section className="mt-10 border-t border-[var(--rule-strong)] pt-6">
        <h2 className="font-ledger-serif text-[22px] font-semibold text-[var(--ink)]">Safety</h2>
        <p className="mt-1 text-[13px] text-[var(--ink-2)]">
          One key can freeze spending, veto recovery, or abandon ship to your lifeboat address. Changing rules or moving reserve funds takes both keys.
        </p>
        {readOnlyShowcase && (
          <p className="mt-2 text-[13px] text-[var(--ink-2)]">
            Actions are disabled on this shared vault. {routeLink("#/new", "Create your own vault")} to try them on Testnet.
          </p>
        )}
        {needsRecovery && (
          <p className="mt-2 text-[13px] text-[var(--ink-2)]">
            Without a passkey in this browser, you can still freeze, abandon ship, or cancel a lifeboat change with the offline sheet alone. The other actions need both keys.
          </p>
        )}

        <div className="mt-4 divide-y divide-[var(--rule)] border-y border-[var(--rule)]">
          {/* Row 1: Passkey */}
          <div className="flex flex-col gap-2.5 py-3.5 sm:flex-row sm:items-center sm:justify-between">
            <div className="flex flex-col gap-1 sm:flex-row sm:items-baseline sm:gap-4">
              <span className="w-28 shrink-0 text-[14px] font-semibold text-[var(--ink)]">Passkey</span>
              <span className="text-[14px] text-[var(--ink-2)]">
                secp256r1 · {status.passkey.requireUv ? "user verified" : "presence only"} ·{" "}
                <span className="tnum">sign count {status.passkey.signCount}</span>
              </span>
            </div>
            <div className="flex items-center gap-2">
              {status.frozen ? (
                <button
                  type="button"
                  disabled={busy || !canSign}
                  onClick={() => {
                    openSafetySheet("unfreeze");
                  }}
                  className="inline-flex items-center gap-1.5 px-3 py-1.5 text-[13px] font-medium disabled:cursor-not-allowed disabled:opacity-45"
                  style={{
                    backgroundColor: "var(--navy)",
                    color: "var(--navy-ink)",
                    borderRadius: "var(--r-control)",
                  }}
                >
                  <SealDisc size={8} />
                  <span>Unfreeze (both keys)</span>
                </button>
              ) : (
                <button
                  type="button"
                  disabled={busy || readOnlyShowcase}
                  onClick={() => {
                    setFreezeKeyChoice(canSign ? "passkey" : "offline");
                    openSafetySheet("freeze");
                  }}
                  className="px-3 py-1.5 text-[13px] font-medium transition hover:bg-[var(--paper-raised)] disabled:cursor-not-allowed disabled:opacity-45"
                  style={{
                    border: "1px solid var(--rule-strong)",
                    borderRadius: "var(--r-control)",
                    color: "var(--ink)",
                  }}
                >
                  Freeze passkey
                </button>
              )}
            </div>
          </div>

          {/* Row 2: Offline ML-DSA Key */}
          <div className="flex flex-col gap-2.5 py-3.5 sm:flex-row sm:items-center sm:justify-between">
            <div className="flex flex-col gap-1 sm:flex-row sm:items-center sm:gap-4">
              <span className="inline-flex w-28 shrink-0 items-center gap-2 text-[14px] font-semibold text-[var(--ink)]">
                <SealDisc size={9} />
                <span>Offline key</span>
              </span>
              <span className="text-[14px] text-[var(--ink-2)]">
                ML-DSA-{status.offlineKey.tier} · fingerprint{" "}
                <code className="font-ledger-mono font-medium text-[var(--ink)]">
                  {formatFingerprint(status.offlineKey.pubkeySha256Hex)}
                </code>
              </span>
            </div>
            <div className="flex flex-wrap items-center gap-2">
              <button
                type="button"
                disabled={busy}
                onClick={() => {
                  openSafetySheet("verify_sheet");
                }}
                className="px-3 py-1.5 text-[13px] font-medium transition hover:bg-[var(--paper-raised)] disabled:cursor-not-allowed disabled:opacity-45"
                style={{
                  border: "1px solid var(--rule-strong)",
                  borderRadius: "var(--r-control)",
                  color: "var(--ink)",
                }}
              >
                Check sheet
              </button>
              <button
                type="button"
                disabled={busy || !canSign}
                onClick={() => {
                  // After an unconfirmed rotation the saved sheet may already be live, so offer that one again.
                  const reuseCandidate =
                    rotationUnconfirmed && rotatedCandidate?.sha256Hex !== status.offlineKey.pubkeySha256Hex;
                  if (!reuseCandidate) {
                    setRotatedCandidate(generateRecoverySheetKey(status.offlineKey.tier));
                    setRotateConfirm("");
                    setRotationUnconfirmed(false);
                  }
                  openSafetySheet("rotate_offline");
                }}
                className="px-3 py-1.5 text-[13px] font-medium transition hover:bg-[var(--paper-raised)] disabled:cursor-not-allowed disabled:opacity-45"
                style={{
                  border: "1px solid var(--rule-strong)",
                  borderRadius: "var(--r-control)",
                  color: "var(--ink)",
                }}
              >
                Rotate key
              </button>
            </div>
          </div>

          {/* Row 3: Lifeboat Address + Abandon Ship */}
          <div className="flex flex-col gap-2.5 py-3.5 sm:flex-row sm:items-center sm:justify-between">
            <div className="flex flex-col gap-1 sm:flex-row sm:items-center sm:gap-4">
              <span className="w-28 shrink-0 text-[14px] font-semibold text-[var(--ink)]">Lifeboat</span>
              <div className="flex flex-wrap items-center gap-3">
                <AddressChip
                  value={status.lifeboat.address}
                  head={5}
                  tail={5}
                  explorerUrl={
                    isMock
                      ? undefined
                      : `https://stellar.expert/explorer/testnet/${status.lifeboat.address.startsWith("C") ? "contract" : "account"}/${status.lifeboat.address}`
                  }
                />
                <span className="text-[13px] text-[var(--ink-2)]">
                  Changes take both keys + {formatDurationShort(status.policy.lifeboatDelaySecs)}
                </span>
              </div>
            </div>
            <div className="flex flex-wrap items-center gap-2">
              <button
                type="button"
                disabled={busy || !canSign}
                onClick={() => {
                  setModalLifeboatInput("");
                  openSafetySheet("propose_lifeboat");
                }}
                className="px-3 py-1.5 text-[13px] font-medium transition hover:bg-[var(--paper-raised)] disabled:cursor-not-allowed disabled:opacity-45"
                style={{
                  border: "1px solid var(--rule-strong)",
                  borderRadius: "var(--r-control)",
                  color: "var(--ink)",
                }}
              >
                Change
              </button>
              <HoldButton
                idleLabel="Hold 1.5s to abandon ship"
                disabled={busy || readOnlyShowcase}
                onComplete={() => {
                  setEvacuateKeyChoice(canSign ? "passkey" : "offline");
                  openSafetySheet("abandon_ship");
                }}
              />
            </div>
          </div>
        </div>
      </section>

      {/* Activity Ledger Table (sorted newest first) */}
      <section id="vault-full-log" className="mt-10 border-t border-[var(--rule-strong)] pt-6">
        <div className="flex items-baseline justify-between gap-2">
          <h2 className="font-ledger-serif text-[22px] font-semibold text-[var(--ink)]">Log</h2>
          <a
            href="#/inspector"
            onClick={(e) => {
              e.preventDefault();
              onNavigate("#/inspector");
            }}
            className="text-[13px] text-[var(--ink-2)] underline underline-offset-4 hover:text-[var(--ink)]"
          >
            Inspect full protocol &amp; proofs
          </a>
        </div>

        {!isMock && !snapshot.isDemo && (
          <p className="mt-1 text-[13px] text-[var(--ink-2)]">
            Lists only what you did since opening this page.{" "}
            <a
              href={`https://stellar.expert/explorer/testnet/contract/${snapshot.vaultAddress}`}
              target="_blank"
              rel="noreferrer"
              className="underline underline-offset-2 hover:text-[var(--ink)]"
            >
              See the full history on Stellar Expert
            </a>
          </p>
        )}

        <div className="mt-3 divide-y divide-[var(--rule)] border-t border-[var(--rule)]">
          {sortedLogs.length === 0 ? (
            <div className="py-5 text-[14px] text-[var(--ink-2)]">
              No transactions recorded in this session yet.
            </div>
          ) : (
            sortedLogs.map((entry) => (
              <div
                key={entry.id}
                className="flex flex-col items-start justify-between gap-2 py-3 text-[14px] sm:flex-row sm:items-center"
              >
                <div className="flex min-w-0 flex-col gap-0.5">
                  <div className="flex min-w-0 flex-wrap items-baseline gap-x-3 gap-y-1">
                    {!entry.timeUnknown && (
                      <span className="font-ledger-mono text-[12px] text-[var(--ink-3)] tnum">
                        {formatClockTime(entry.timestampSec)}
                      </span>
                    )}
                    <span className="font-medium text-[var(--ink)]">{entry.description}</span>
                  </div>
                  {entry.outcome === "refused" && (
                    <span className={`text-[12px] text-[var(--refused)] ${entry.timeUnknown ? "" : "sm:pl-14"}`}>
                      {entry.detail}
                    </span>
                  )}
                </div>

                <div className="flex flex-wrap items-center gap-3 text-[12px]">
                  <span className="inline-flex items-center gap-1 text-[var(--ink-2)]">
                    {(entry.keysUsed === "passkey" || entry.keysUsed === "both") && (
                      <span
                        className="px-1.5 py-0.5"
                        style={{
                          border: "1px solid var(--rule-strong)",
                          borderRadius: "var(--r-control)",
                        }}
                      >
                        passkey
                      </span>
                    )}
                    {(entry.keysUsed === "offline" || entry.keysUsed === "both") && (
                      <span
                        className="inline-flex items-center gap-1 px-1.5 py-0.5 font-medium"
                        style={{
                          backgroundColor: "var(--seal)",
                          color: "var(--ink)",
                          borderRadius: "var(--r-control)",
                        }}
                      >
                        offline
                      </span>
                    )}
                  </span>

                  {entry.outcome === "posted" ? (
                    !isMock && entry.explorerUrl && entry.ledger ? (
                      <a
                        href={entry.explorerUrl}
                        target="_blank"
                        rel="noreferrer"
                        className="inline-flex items-center gap-1 font-ledger-mono tnum hover:underline"
                        style={{ color: "var(--posted)" }}
                      >
                        <span>Posted · L{new Intl.NumberFormat("en-US").format(entry.ledger)}</span>
                        <ArrowSquareOut size={12} />
                      </a>
                    ) : (
                      <span className="font-medium" style={{ color: "var(--ink-2)" }}>
                        {isMock ? "Simulated" : "Posted"}
                      </span>
                    )
                  ) : !isMock && entry.explorerUrl && entry.ledger ? (
                    <a
                      href={entry.explorerUrl}
                      target="_blank"
                      rel="noreferrer"
                      className="inline-flex items-center gap-1 font-ledger-mono tnum hover:underline"
                      style={{ color: "var(--refused)" }}
                    >
                      <span>Refused · L{new Intl.NumberFormat("en-US").format(entry.ledger)}</span>
                      <ArrowSquareOut size={12} />
                    </a>
                  ) : (
                    <span className="font-medium" style={{ color: "var(--refused)" }}>
                      Refused
                    </span>
                  )}

                  <a
                    href="#/inspector"
                    onClick={(e) => {
                      e.preventDefault();
                      onNavigate("#/inspector");
                    }}
                    className="text-[var(--ink-2)] hover:text-[var(--ink)]"
                  >
                    Inspect
                  </a>
                </div>
              </div>
            ))
          )}
        </div>
      </section>

      {/* Safety Action Sheets */}
      <SheetModal
        open={safetySheet?.kind === "freeze"}
        title="Freeze passkey spending"
        busy={busy}
        onClose={() => setSafetySheet(null)}
      >
        <div className="space-y-4 text-[14px] text-[var(--ink-2)]">
          <p>
            Either key can freeze the vault on its own. While frozen, every transfer needs both keys, and so does unfreezing.
          </p>
          <div className="flex gap-2">
            {(["passkey", "offline"] as const).map((choice) => (
              <button
                key={choice}
                type="button"
                aria-pressed={freezeKeyChoice === choice}
                disabled={choice === "passkey" && !canSign}
                onClick={() => setFreezeKeyChoice(choice)}
                className="flex-1 py-1.5 text-[13px] font-medium disabled:cursor-not-allowed disabled:opacity-45"
                style={{
                  backgroundColor: freezeKeyChoice === choice ? "var(--navy)" : "var(--paper)",
                  color: freezeKeyChoice === choice ? "var(--navy-ink)" : "var(--ink)",
                  border: "1px solid var(--rule-strong)",
                  borderRadius: "var(--r-control)",
                }}
              >
                {choice === "passkey" ? "This browser's passkey" : "Offline recovery sheet"}
              </button>
            ))}
          </div>
          {freezeKeyChoice === "offline" && renderModalSheetInput()}
          {modalResult && <p role="alert" className="text-[13px] text-[var(--refused)]">{modalResult}</p>}
          <div className="flex justify-end gap-2">
            <button
              type="button"
              disabled={busy}
              onClick={() => setSafetySheet(null)}
              className="px-3.5 py-1.5 text-[13px] disabled:opacity-45"
              style={{ border: "1px solid var(--rule-strong)", borderRadius: "var(--r-control)" }}
            >
              Cancel
            </button>
            <button
              type="button"
              disabled={busy}
              onClick={() =>
                void runAction(
                  async () =>
                    adapter.freeze(
                      freezeKeyChoice,
                      freezeKeyChoice === "offline" ? parseOfflineRecoveryInput(modalSheetText) : undefined,
                    ),
                  { inSheet: true },
                )
              }
              className="px-4 py-1.5 text-[13px] font-semibold"
              style={{
                backgroundColor: "var(--navy)",
                color: "var(--navy-ink)",
                borderRadius: "var(--r-control)",
              }}
            >
              {busy ? "Freezing..." : "Freeze now"}
            </button>
          </div>
        </div>
      </SheetModal>

      <SheetModal
        open={safetySheet?.kind === "unfreeze"}
        title="Unfreeze passkey spending"
        busy={busy}
        onClose={() => setSafetySheet(null)}
      >
        <div className="space-y-4 text-[14px] text-[var(--ink-2)]">
          <p>Unfreezing requires both your active passkey and your offline recovery sheet.</p>
          {renderModalSheetInput()}
          {modalResult && <p role="alert" className="text-[13px] text-[var(--refused)]">{modalResult}</p>}
          <div className="flex justify-end gap-2">
            <button
              type="button"
              disabled={busy}
              onClick={() => setSafetySheet(null)}
              className="px-3.5 py-1.5 text-[13px] disabled:opacity-45"
              style={{ border: "1px solid var(--rule-strong)", borderRadius: "var(--r-control)" }}
            >
              Cancel
            </button>
            <button
              type="button"
              disabled={busy}
              onClick={() =>
                void runAction(async () => adapter.unfreeze(parseOfflineRecoveryInput(modalSheetText)), {
                  inSheet: true,
                })
              }
              className="px-4 py-1.5 text-[13px] font-semibold"
              style={{
                backgroundColor: "var(--seal)",
                color: "var(--ink)",
                borderRadius: "var(--r-control)",
              }}
            >
              {busy ? "Unfreezing..." : "Confirm unfreeze"}
            </button>
          </div>
        </div>
      </SheetModal>

      <SheetModal
        open={safetySheet?.kind === "verify_sheet"}
        title="Check offline recovery sheet"
        busy={busy}
        onClose={() => setSafetySheet(null)}
      >
        <div className="space-y-4 text-[14px] text-[var(--ink-2)]">
          <p>
            Signs a challenge locally and checks your ML-DSA-{status.offlineKey.tier} sheet against{" "}
            <code className="font-ledger-mono text-[var(--ink)]">mldsa-verifier</code>.
          </p>
          {renderModalSheetInput()}
          {modalResult && (
            <div
              role="status"
              className="p-3 text-[13px]"
              style={{
                backgroundColor: "var(--paper)",
                border: "1px solid var(--rule-strong)",
                color: "var(--ink)",
              }}
            >
              {modalResult}
            </div>
          )}
          <div className="flex justify-end gap-2">
            <button
              type="button"
              disabled={busy}
              onClick={() => setSafetySheet(null)}
              className="px-3.5 py-1.5 text-[13px] disabled:opacity-45"
              style={{ border: "1px solid var(--rule-strong)", borderRadius: "var(--r-control)" }}
            >
              Close
            </button>
            <button
              type="button"
              disabled={busy}
              onClick={() => void handleVerifySheet()}
              className="px-4 py-1.5 text-[13px] font-semibold"
              style={{
                backgroundColor: "var(--navy)",
                color: "var(--navy-ink)",
                borderRadius: "var(--r-control)",
              }}
            >
              {busy ? "Checking..." : "Verify sheet"}
            </button>
          </div>
        </div>
      </SheetModal>

      <SheetModal
        open={safetySheet?.kind === "rotate_offline"}
        title="Rotate offline ML-DSA key"
        busy={busy}
        onClose={() => setSafetySheet(null)}
      >
        <div className="space-y-4 text-[14px] text-[var(--ink-2)]">
          <p>
            The new sheet replaces the current one as soon as the rotation settles, and any pending recovery is cleared. Save the new sheet first: it cannot be shown again.
          </p>
          {renderModalSheetInput("1. Current recovery sheet")}
          {rotatedCandidate && (
            <div className="space-y-1.5">
              <div className="text-[13px] font-medium text-[var(--ink)]">2. Save or print the new sheet</div>
              <RecoverySheetCard
                offlineKey={rotatedCandidate}
                vaultAddress={snapshot.vaultAddress}
                compact
                copyGroup4
              />
            </div>
          )}
          <div>
            <label htmlFor="rotate-confirm-group-4" className="block text-[13px] font-medium text-[var(--ink)]">
              3. Enter Group 4 from the new sheet you saved
            </label>
            <input
              id="rotate-confirm-group-4"
              type="text"
              value={rotateConfirm}
              onChange={(e) => setRotateConfirm(e.target.value)}
              autoComplete="off"
              spellCheck={false}
              autoCapitalize="off"
              placeholder="7 characters from Group 4"
              className="slashed-zero mt-1.5 w-full px-3 py-2 font-ledger-mono text-[13px] uppercase text-[var(--ink)]"
              style={{
                backgroundColor: "var(--paper)",
                border: `1px solid ${rotateSheetSaved ? "var(--posted)" : "var(--rule-strong)"}`,
                borderRadius: "var(--r-control)",
              }}
            />
          </div>
          {modalResult && (
            <p role="alert" className="text-[13px] text-[var(--refused)]">
              {modalResult}
            </p>
          )}
          <div className="flex justify-end gap-2">
            <button
              type="button"
              disabled={busy}
              onClick={() => setSafetySheet(null)}
              className="px-3.5 py-1.5 text-[13px] disabled:opacity-45"
              style={{ border: "1px solid var(--rule-strong)", borderRadius: "var(--r-control)" }}
            >
              Cancel
            </button>
            <button
              type="button"
              disabled={busy || !rotateSheetSaved || !modalSheetText.trim()}
              onClick={() => {
                if (!rotatedCandidate) return;
                const nextCode = rotatedCandidate.sheetCode ?? "";
                void runAction(
                  async () =>
                    adapter.rotateOfflineKey(rotatedCandidate, parseOfflineRecoveryInput(modalSheetText)),
                  {
                    inSheet: true,
                    unconfirmedAdvice: "Keep both recovery sheets until Check sheet shows which one this vault accepts.",
                    onUnconfirmed: () => setRotationUnconfirmed(true),
                    onSettled: () => {
                      setRotationUnconfirmed(false);
                      onSheetCodeChange(nextCode);
                      setSheetText(nextCode);
                      setModalSheetText(nextCode);
                    },
                  },
                );
              }}
              className="px-4 py-1.5 text-[13px] font-semibold disabled:cursor-not-allowed disabled:opacity-45"
              style={{
                backgroundColor: "var(--seal)",
                color: "var(--ink)",
                borderRadius: "var(--r-control)",
              }}
            >
              {busy ? "Rotating..." : "Rotate key"}
            </button>
          </div>
        </div>
      </SheetModal>

      <SheetModal
        open={safetySheet?.kind === "propose_lifeboat"}
        title="Propose new lifeboat address"
        busy={busy}
        onClose={() => setSafetySheet(null)}
      >
        <div className="space-y-4 text-[14px] text-[var(--ink-2)]">
          <p>
            Requires both keys and waits {formatDurationShort(status.policy.lifeboatDelaySecs)}. Either key can cancel during the delay.
          </p>
          <div>
            <label htmlFor="new-lifeboat-address" className="block text-[13px] font-medium text-[var(--ink)]">
              New lifeboat address
            </label>
            <input
              id="new-lifeboat-address"
              type="text"
              value={modalLifeboatInput}
              onChange={(e) => setModalLifeboatInput(e.target.value)}
              placeholder="G... or C..."
              className="mt-1 w-full px-3 py-2 font-ledger-mono text-[13px] text-[var(--ink)]"
              style={{
                backgroundColor: "var(--paper)",
                border: "1px solid var(--rule-strong)",
                borderRadius: "var(--r-control)",
              }}
            />
          </div>
          {renderModalSheetInput()}
          {modalResult && <p role="alert" className="text-[13px] text-[var(--refused)]">{modalResult}</p>}
          <div className="flex justify-end gap-2">
            <button
              type="button"
              disabled={busy}
              onClick={() => setSafetySheet(null)}
              className="px-3.5 py-1.5 text-[13px] disabled:opacity-45"
              style={{ border: "1px solid var(--rule-strong)", borderRadius: "var(--r-control)" }}
            >
              Cancel
            </button>
            <button
              type="button"
              disabled={busy || !modalLifeboatInput.trim()}
              onClick={() =>
                void runAction(
                  async () =>
                    adapter.proposeLifeboat(modalLifeboatInput.trim(), parseOfflineRecoveryInput(modalSheetText)),
                  { inSheet: true },
                )
              }
              className="px-4 py-1.5 text-[13px] font-semibold"
              style={{
                backgroundColor: "var(--seal)",
                color: "var(--ink)",
                borderRadius: "var(--r-control)",
              }}
            >
              {busy ? "Submitting..." : "Start timelock"}
            </button>
          </div>
        </div>
      </SheetModal>

      <SheetModal
        open={safetySheet?.kind === "cancel_lifeboat"}
        title="Cancel the lifeboat change"
        busy={busy}
        onClose={() => setSafetySheet(null)}
      >
        <div className="space-y-4 text-[14px] text-[var(--ink-2)]">
          <p>Either key can cancel on its own. The vault keeps its current lifeboat address.</p>
          <div className="flex gap-2">
            {(["passkey", "offline"] as const).map((choice) => (
              <button
                key={choice}
                type="button"
                aria-pressed={cancelKeyChoice === choice}
                disabled={choice === "passkey" && !canSign}
                onClick={() => setCancelKeyChoice(choice)}
                className="flex-1 py-1.5 text-[13px] font-medium disabled:cursor-not-allowed disabled:opacity-45"
                style={{
                  backgroundColor: cancelKeyChoice === choice ? "var(--navy)" : "var(--paper)",
                  color: cancelKeyChoice === choice ? "var(--navy-ink)" : "var(--ink)",
                  border: "1px solid var(--rule-strong)",
                  borderRadius: "var(--r-control)",
                }}
              >
                {choice === "passkey" ? "This browser's passkey" : "Offline recovery sheet"}
              </button>
            ))}
          </div>
          {cancelKeyChoice === "offline" && renderModalSheetInput()}
          {modalResult && <p role="alert" className="text-[13px] text-[var(--refused)]">{modalResult}</p>}
          <div className="flex justify-end gap-2">
            <button
              type="button"
              disabled={busy}
              onClick={() => setSafetySheet(null)}
              className="px-3.5 py-1.5 text-[13px] disabled:opacity-45"
              style={{ border: "1px solid var(--rule-strong)", borderRadius: "var(--r-control)" }}
            >
              Close
            </button>
            <button
              type="button"
              disabled={busy}
              onClick={() =>
                void runAction(
                  async () =>
                    adapter.cancelLifeboatChange(
                      cancelKeyChoice,
                      cancelKeyChoice === "offline" ? parseOfflineRecoveryInput(modalSheetText) : undefined,
                    ),
                  { inSheet: true },
                )
              }
              className="px-4 py-1.5 text-[13px] font-semibold"
              style={{
                backgroundColor: "var(--navy)",
                color: "var(--navy-ink)",
                borderRadius: "var(--r-control)",
              }}
            >
              {busy ? "Cancelling..." : "Cancel the change"}
            </button>
          </div>
        </div>
      </SheetModal>

      <SheetModal
        open={safetySheet?.kind === "abandon_ship"}
        title="Abandon ship: evacuate all funds"
        busy={busy}
        onClose={() => setSafetySheet(null)}
      >
        <div className="space-y-4 text-[14px] text-[var(--ink-2)]">
          <p>
            Freezes <strong className="font-semibold text-[var(--ink)]">{snapshot.label}</strong> ({middleTruncate(snapshot.vaultAddress, 6, 6)}), then sends {sweepSummary} to your pre-committed lifeboat address. A token whose transfer fails is skipped and stays in the vault.
          </p>
          <div
            className="break-all p-3 font-ledger-mono text-[14px] font-medium text-[var(--ink)]"
            style={{
              backgroundColor: "var(--paper)",
              border: "1px solid var(--rule-strong)",
            }}
          >
            {status.lifeboat.address}
          </div>

          <div className="flex gap-2">
            {(["passkey", "offline"] as const).map((choice) => (
              <button
                key={choice}
                type="button"
                aria-pressed={evacuateKeyChoice === choice}
                disabled={choice === "passkey" && !canSign}
                onClick={() => setEvacuateKeyChoice(choice)}
                className="flex-1 py-1.5 text-[13px] font-medium disabled:cursor-not-allowed disabled:opacity-45"
                style={{
                  backgroundColor:
                    evacuateKeyChoice === choice ? "var(--navy)" : "var(--paper)",
                  color: evacuateKeyChoice === choice ? "var(--navy-ink)" : "var(--ink)",
                  border: "1px solid var(--rule-strong)",
                  borderRadius: "var(--r-control)",
                }}
              >
                {choice === "passkey" ? "Use passkey alone" : "Use offline key alone"}
              </button>
            ))}
          </div>

          {evacuateKeyChoice === "offline" && renderModalSheetInput()}
          {modalResult && <p role="alert" className="text-[13px] text-[var(--refused)]">{modalResult}</p>}

          <div className="flex justify-end gap-2">
            <button
              type="button"
              disabled={busy}
              onClick={() => setSafetySheet(null)}
              className="px-3.5 py-1.5 text-[13px] disabled:opacity-45"
              style={{ border: "1px solid var(--rule-strong)", borderRadius: "var(--r-control)" }}
            >
              Cancel
            </button>
            <button
              type="button"
              disabled={busy}
              onClick={() =>
                void runAction(
                  async () =>
                    adapter.evacuate(
                      evacuateKeyChoice,
                      evacuateKeyChoice === "offline" ? parseOfflineRecoveryInput(modalSheetText) : undefined,
                    ),
                  { inSheet: true },
                )
              }
              className="px-4 py-1.5 text-[13px] font-semibold"
              style={{
                backgroundColor: "var(--refused)",
                color: "var(--navy-ink)",
                borderRadius: "var(--r-control)",
              }}
            >
              {busy ? "Evacuating..." : "Evacuate to lifeboat now"}
            </button>
          </div>
        </div>
      </SheetModal>

      <ActionNotice notice={notice} isMock={isMock} onDismiss={() => setNotice(null)} />
    </div>
  );
}

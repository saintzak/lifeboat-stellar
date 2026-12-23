import { ArrowSquareOut, CheckCircle, WarningCircle } from "@phosphor-icons/react";
import { useEffect, useState } from "react";
import type { VaultAdapter } from "../adapters/VaultAdapter.ts";
import { MOCK_DEMO_SHEET_CODE } from "../adapters/mockAdapter.ts";
import {
  formatClockTime,
  formatDurationShort,
  formatFingerprint,
  formatXlmAmount,
  middleTruncate,
  xlmToStroops,
} from "../domain/format.ts";
import { evaluateSendDecision } from "../domain/policy.ts";
import type { VaultLogEntry, VaultSnapshot } from "../domain/types.ts";
import {
  generateRecoverySheetKey,
  parseOfflineRecoveryInput,
  type DerivedPqKeypair,
} from "../keys/recoverySheet.ts";
import { AddressChip } from "../ui/AddressChip.tsx";
import { BulkheadGauge } from "../ui/BulkheadGauge.tsx";
import { HoldButton } from "../ui/HoldButton.tsx";
import { PasskeyGlyph, SealDisc } from "../ui/Marks.tsx";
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
  | { kind: "abandon_ship" };

interface VaultScreenProps {
  adapter: VaultAdapter;
  snapshot: VaultSnapshot;
  logs: VaultLogEntry[];
  nowSec: number;
  sessionSheetCode?: string | null;
  onRefresh: () => Promise<void>;
  onNavigate: (route: AppRoute) => void;
}

export function VaultScreen({
  adapter,
  snapshot,
  logs,
  nowSec,
  sessionSheetCode,
  onRefresh,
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

  const [sheetText, setSheetText] = useState(sessionSheetCode ?? "");
  const [showSendSheet, setShowSendSheet] = useState(false);
  const [sheetError, setSheetError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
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
  const [modalSheetText, setModalSheetText] = useState(sessionSheetCode ?? "");
  const [showModalSheet, setShowModalSheet] = useState(false);
  const [modalLifeboatInput, setModalLifeboatInput] = useState("");
  const [modalResult, setModalResult] = useState<string | null>(null);
  const [freezeKeyChoice, setFreezeKeyChoice] = useState<"passkey" | "offline">("passkey");
  const [evacuateKeyChoice, setEvacuateKeyChoice] = useState<"passkey" | "offline">("passkey");
  const [rotatedCandidate, setRotatedCandidate] = useState<DerivedPqKeypair | null>(null);

  useEffect(() => {
    if (sessionSheetCode && !sheetText) {
      setSheetText(sessionSheetCode);
    }
    if (sessionSheetCode && !modalSheetText) {
      setModalSheetText(sessionSheetCode);
    }
  }, [sessionSheetCode, sheetText, modalSheetText]);

  let amountStroops = 0n;
  let amountValid = false;
  try {
    amountStroops = xlmToStroops(amountInput);
    amountValid = amountStroops > 0n;
  } catch {
    amountValid = false;
  }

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
    setBusy(true);
    setSheetError(null);
    setSendFeedback(null);
    try {
      if (decision.keysNeeded === "both" && !forcePasskeyOnly) {
        if (!parsedSendSheet) {
          throw new Error("Enter your offline recovery sheet code to co-sign.");
        }
        if (!sendSheetMatches) {
          throw new Error("Entered offline key does not match this vault's fingerprint.");
        }
      }
      const res = await adapter.send({
        action: actionIntent,
        recipient: recipientAddress,
        recipientLabel,
        amountStroops,
        forcePasskeyOnly,
        offlineSecret: !forcePasskeyOnly && parsedSendSheet ? parsedSendSheet : undefined,
      });
      await onRefresh();
      setSendFeedback({
        kind: res.logEntry.outcome,
        text:
          res.logEntry.outcome === "posted"
            ? res.logEntry.description
            : res.logEntry.detail,
        explorerUrl: isMock ? undefined : res.logEntry.explorerUrl,
        ledger: isMock ? undefined : res.logEntry.ledger,
        isSimulation: res.logEntry.outcome === "refused" && !res.logEntry.explorerUrl,
        recordedProof: isMock ? undefined : res.recordedProof,
      });
    } catch (err) {
      setSheetError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  };

  const handleVeto = async () => {
    setBusy(true);
    try {
      await adapter.vetoRecovery();
      await onRefresh();
    } catch (err) {
      setSendFeedback({ kind: "refused", text: err instanceof Error ? err.message : String(err) });
    } finally {
      setBusy(false);
    }
  };

  const handleFinalizeRecovery = async () => {
    setBusy(true);
    try {
      await adapter.finalizeRecovery();
      await onRefresh();
    } catch (err) {
      setSendFeedback({ kind: "refused", text: err instanceof Error ? err.message : String(err) });
    } finally {
      setBusy(false);
    }
  };

  const handleCancelLifeboatChange = async () => {
    setBusy(true);
    try {
      await adapter.cancelLifeboatChange("passkey");
      await onRefresh();
    } catch (err) {
      setSendFeedback({ kind: "refused", text: err instanceof Error ? err.message : String(err) });
    } finally {
      setBusy(false);
    }
  };

  const handleApplyLifeboatChange = async () => {
    setBusy(true);
    try {
      await adapter.applyLifeboatChange();
      await onRefresh();
    } catch (err) {
      setSendFeedback({ kind: "refused", text: err instanceof Error ? err.message : String(err) });
    } finally {
      setBusy(false);
    }
  };

  const renderModalSheetInput = () => (
    <div>
      <div className="flex items-center justify-between gap-2 text-[13px]">
        <label className="font-medium text-[var(--ink)]">Offline recovery sheet</label>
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
              Shared Testnet vault, read-only here. Its balance and rules are read live from Soroban contract storage.{" "}
              {routeLink("#/new", "Create your own vault")} to send, freeze, or recover.{" "}
              <a
                href="?preview=mock#/"
                className="underline underline-offset-2 hover:text-[var(--ink)]"
              >
                Open interactive offline preview
              </a>
              .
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
              . Your active passkey can veto at any time before expiry.
            </div>
          </div>
          <div className="flex flex-wrap items-center gap-2">
            {canSign && (
              <button
                type="button"
                disabled={busy}
                onClick={() => void handleVeto()}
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
                onClick={() => void handleFinalizeRecovery()}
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
          className="mb-5 flex flex-wrap items-center justify-between gap-4 px-5 py-3.5"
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
              onClick={() => {
                setModalResult(null);
                setSafetySheet({ kind: "unfreeze" });
              }}
              className="px-3.5 py-1.5 text-[13px] font-semibold"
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
            activates in{" "}
            <strong className="tnum">
              {lifeboatCountdown > 0 ? formatDurationShort(lifeboatCountdown) : "now"}
            </strong>
            . Either key can cancel.
          </div>
          <div className="flex items-center gap-2">
            <button
              type="button"
              disabled={busy || !canSign}
              onClick={() => void handleCancelLifeboatChange()}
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
              onClick={() => void handleApplyLifeboatChange()}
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
                    + {formatXlmAmount(tok.balanceStroops, 2).replace(" XLM", ` ${tok.symbol}`)}
                  </span>
                ))}
              </div>

              <div className="double-rule mt-3 w-full" aria-hidden="true" />
            </div>

            <BulkheadGauge
              totalBalanceStroops={snapshot.balanceStroops}
              dailyLimitStroops={status.policy.dailyLimitStroops}
              spentRollingStroops={status.allowance.spentRollingStroops}
              remainingStroops={status.allowance.remainingAllowanceStroops}
              previewSendStroops={amountValid ? amountStroops : 0n}
              isApproveIntent={actionIntent === "approve"}
              frozen={status.frozen}
            />

            <RefillStrip status={status} nowSec={nowSec} />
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
                      <span className="shrink-0 font-ledger-mono text-[11px] text-[var(--ink-3)] tnum">
                        {formatClockTime(entry.timestampSec)}
                      </span>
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
            One key can freeze or evacuate. Two keys required above your daily passkey limit.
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
                className="mt-1.5 flex items-baseline justify-between px-3 py-2"
                style={{
                  backgroundColor: "var(--paper)",
                  border: "1px solid var(--rule-strong)",
                  borderRadius: "var(--r-control)",
                }}
              >
                <input
                  id="send-amount"
                  type="text"
                  value={amountInput}
                  onChange={(e) => {
                    setAmountInput(e.target.value);
                    setSendFeedback(null);
                  }}
                  className="w-full bg-transparent text-[26px] font-medium leading-none text-[var(--ink)] outline-none tnum"
                />
                <span className="ml-2 text-[13px] font-medium text-[var(--ink-2)]">XLM</span>
              </div>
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
                        : "Does not match this vault's offline key"
                      : "Checked in this browser. Never sent or stored."}
                  </span>
                </div>
              </div>
            )}

            {sheetError && (
              <div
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
                disabled={busy || !amountValid}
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
                    ? "Approve with passkey + offline key"
                    : decision.keysNeeded === "both"
                      ? "Send with passkey + offline key"
                      : "Send with passkey"}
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
                        ? "Try sending with the passkey only (policy check; cites recorded Step 6 proof)."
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
            Without a passkey in this browser, freeze and abandon ship work with the offline sheet alone. The other actions need both keys.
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
                  disabled={!canSign}
                  onClick={() => {
                    setModalResult(null);
                    setSafetySheet({ kind: "unfreeze" });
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
                    setModalResult(null);
                    setFreezeKeyChoice(canSign ? "passkey" : "offline");
                    setSafetySheet({ kind: "freeze" });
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
                onClick={() => {
                  setModalResult(null);
                  setSafetySheet({ kind: "verify_sheet" });
                }}
                className="px-3 py-1.5 text-[13px] font-medium transition hover:bg-[var(--paper-raised)]"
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
                disabled={!canSign}
                onClick={() => {
                  setModalResult(null);
                  setRotatedCandidate(generateRecoverySheetKey(status.offlineKey.tier));
                  setSafetySheet({ kind: "rotate_offline" });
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
                      : `https://stellar.expert/explorer/testnet/account/${status.lifeboat.address}`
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
                disabled={!canSign}
                onClick={() => {
                  setModalResult(null);
                  setModalLifeboatInput("");
                  setSafetySheet({ kind: "propose_lifeboat" });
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
                disabled={readOnlyShowcase}
                onComplete={() => {
                  setModalResult(null);
                  setEvacuateKeyChoice(canSign ? "passkey" : "offline");
                  setSafetySheet({ kind: "abandon_ship" });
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
                    <span className="font-ledger-mono text-[12px] text-[var(--ink-3)] tnum">
                      {formatClockTime(entry.timestampSec)}
                    </span>
                    <span className="font-medium text-[var(--ink)]">{entry.description}</span>
                  </div>
                  {entry.outcome === "refused" && (
                    <span className="pl-0 text-[12px] text-[var(--refused)] sm:pl-14">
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
          {modalResult && <p className="text-[13px] text-[var(--refused)]">{modalResult}</p>}
          <div className="flex justify-end gap-2">
            <button
              type="button"
              onClick={() => setSafetySheet(null)}
              className="px-3.5 py-1.5 text-[13px]"
              style={{ border: "1px solid var(--rule-strong)", borderRadius: "var(--r-control)" }}
            >
              Cancel
            </button>
            <button
              type="button"
              disabled={busy}
              onClick={async () => {
                setBusy(true);
                setModalResult(null);
                try {
                  const key =
                    freezeKeyChoice === "offline" ? parseOfflineRecoveryInput(modalSheetText) : undefined;
                  await adapter.freeze(freezeKeyChoice, key);
                  await onRefresh();
                  setSafetySheet(null);
                } catch (err) {
                  setModalResult(err instanceof Error ? err.message : String(err));
                } finally {
                  setBusy(false);
                }
              }}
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
        onClose={() => setSafetySheet(null)}
      >
        <div className="space-y-4 text-[14px] text-[var(--ink-2)]">
          <p>Unfreezing requires both your active passkey and your offline recovery sheet.</p>
          {renderModalSheetInput()}
          {modalResult && <p className="text-[13px] text-[var(--refused)]">{modalResult}</p>}
          <div className="flex justify-end gap-2">
            <button
              type="button"
              onClick={() => setSafetySheet(null)}
              className="px-3.5 py-1.5 text-[13px]"
              style={{ border: "1px solid var(--rule-strong)", borderRadius: "var(--r-control)" }}
            >
              Cancel
            </button>
            <button
              type="button"
              disabled={busy}
              onClick={async () => {
                setBusy(true);
                setModalResult(null);
                try {
                  const key = parseOfflineRecoveryInput(modalSheetText);
                  await adapter.unfreeze(key);
                  await onRefresh();
                  setSafetySheet(null);
                } catch (err) {
                  setModalResult(err instanceof Error ? err.message : String(err));
                } finally {
                  setBusy(false);
                }
              }}
              className="px-4 py-1.5 text-[13px] font-semibold"
              style={{
                backgroundColor: "var(--seal)",
                color: "var(--ink)",
                borderRadius: "var(--r-control)",
              }}
            >
              Confirm unfreeze
            </button>
          </div>
        </div>
      </SheetModal>

      <SheetModal
        open={safetySheet?.kind === "verify_sheet"}
        title="Check offline recovery sheet"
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
              onClick={() => setSafetySheet(null)}
              className="px-3.5 py-1.5 text-[13px]"
              style={{ border: "1px solid var(--rule-strong)", borderRadius: "var(--r-control)" }}
            >
              Close
            </button>
            <button
              type="button"
              disabled={busy}
              onClick={async () => {
                setBusy(true);
                try {
                  const key = parseOfflineRecoveryInput(modalSheetText);
                  const res = await adapter.verifyOfflineSheetOnChain(key);
                  setModalResult(res.summary);
                } catch (err) {
                  setModalResult(err instanceof Error ? err.message : String(err));
                } finally {
                  setBusy(false);
                }
              }}
              className="px-4 py-1.5 text-[13px] font-semibold"
              style={{
                backgroundColor: "var(--navy)",
                color: "var(--navy-ink)",
                borderRadius: "var(--r-control)",
              }}
            >
              Verify sheet
            </button>
          </div>
        </div>
      </SheetModal>

      <SheetModal
        open={safetySheet?.kind === "rotate_offline"}
        title="Rotate offline ML-DSA key"
        onClose={() => setSafetySheet(null)}
      >
        <div className="space-y-4 text-[14px] text-[var(--ink-2)]">
          <p>
            Rotating your offline key clears any pending recovery and invalidates old backup sheets immediately.
          </p>
          {rotatedCandidate && (
            <div
              className="p-3"
              style={{
                backgroundColor: "var(--paper)",
                border: "1px solid var(--rule-strong)",
              }}
            >
              <div className="text-[12px] text-[var(--ink-2)]">
                New fingerprint:{" "}
                <strong className="font-ledger-mono text-[var(--ink)]">
                  {rotatedCandidate.fingerprint}
                </strong>
              </div>
              <div className="slashed-zero mt-1 break-all font-ledger-mono text-[12px] text-[var(--ink)]">
                {rotatedCandidate.sheetCode}
              </div>
            </div>
          )}
          {modalResult && <p className="text-[13px] text-[var(--refused)]">{modalResult}</p>}
          <div className="flex justify-end gap-2">
            <button
              type="button"
              onClick={() => setSafetySheet(null)}
              className="px-3.5 py-1.5 text-[13px]"
              style={{ border: "1px solid var(--rule-strong)", borderRadius: "var(--r-control)" }}
            >
              Cancel
            </button>
            <button
              type="button"
              disabled={busy || !rotatedCandidate}
              onClick={async () => {
                if (!rotatedCandidate) return;
                setBusy(true);
                try {
                  let currentKey: DerivedPqKeypair | undefined = parsedSendSheet ?? undefined;
                  if (!currentKey && modalSheetText.trim()) {
                    try {
                      currentKey = parseOfflineRecoveryInput(modalSheetText);
                    } catch {
                      currentKey = undefined;
                    }
                  }
                  await adapter.rotateOfflineKey(rotatedCandidate, currentKey);
                  setSheetText(rotatedCandidate.sheetCode ?? "");
                  setModalSheetText(rotatedCandidate.sheetCode ?? "");
                  await onRefresh();
                  setSafetySheet(null);
                } catch (err) {
                  setModalResult(err instanceof Error ? err.message : String(err));
                } finally {
                  setBusy(false);
                }
              }}
              className="px-4 py-1.5 text-[13px] font-semibold"
              style={{
                backgroundColor: "var(--seal)",
                color: "var(--ink)",
                borderRadius: "var(--r-control)",
              }}
            >
              Rotate key
            </button>
          </div>
        </div>
      </SheetModal>

      <SheetModal
        open={safetySheet?.kind === "propose_lifeboat"}
        title="Propose new lifeboat address"
        onClose={() => setSafetySheet(null)}
      >
        <div className="space-y-4 text-[14px] text-[var(--ink-2)]">
          <p>
            Requires both keys and waits {formatDurationShort(status.policy.lifeboatDelaySecs)}. Either key can cancel during the delay.
          </p>
          <div>
            <label className="block text-[13px] font-medium text-[var(--ink)]">
              New lifeboat address
            </label>
            <input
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
          {modalResult && <p className="text-[13px] text-[var(--refused)]">{modalResult}</p>}
          <div className="flex justify-end gap-2">
            <button
              type="button"
              onClick={() => setSafetySheet(null)}
              className="px-3.5 py-1.5 text-[13px]"
              style={{ border: "1px solid var(--rule-strong)", borderRadius: "var(--r-control)" }}
            >
              Cancel
            </button>
            <button
              type="button"
              disabled={busy || !modalLifeboatInput.trim()}
              onClick={async () => {
                setBusy(true);
                setModalResult(null);
                try {
                  const key = parseOfflineRecoveryInput(modalSheetText);
                  await adapter.proposeLifeboat(modalLifeboatInput.trim(), key);
                  await onRefresh();
                  setSafetySheet(null);
                } catch (err) {
                  setModalResult(err instanceof Error ? err.message : String(err));
                } finally {
                  setBusy(false);
                }
              }}
              className="px-4 py-1.5 text-[13px] font-semibold"
              style={{
                backgroundColor: "var(--seal)",
                color: "var(--ink)",
                borderRadius: "var(--r-control)",
              }}
            >
              Start timelock
            </button>
          </div>
        </div>
      </SheetModal>

      <SheetModal
        open={safetySheet?.kind === "abandon_ship"}
        title="Abandon ship: evacuate all funds"
        onClose={() => setSafetySheet(null)}
      >
        <div className="space-y-4 text-[14px] text-[var(--ink-2)]">
          <p>
            Freezes the vault and sweeps all {status.sweepTokens.length} registered token balances directly to your pre-committed lifeboat address:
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
          {modalResult && <p className="text-[13px] text-[var(--refused)]">{modalResult}</p>}

          <div className="flex justify-end gap-2">
            <button
              type="button"
              onClick={() => setSafetySheet(null)}
              className="px-3.5 py-1.5 text-[13px]"
              style={{ border: "1px solid var(--rule-strong)", borderRadius: "var(--r-control)" }}
            >
              Cancel
            </button>
            <button
              type="button"
              disabled={busy}
              onClick={async () => {
                setBusy(true);
                setModalResult(null);
                try {
                  const key =
                    evacuateKeyChoice === "offline"
                      ? parseOfflineRecoveryInput(modalSheetText)
                      : undefined;
                  await adapter.evacuate(evacuateKeyChoice, key);
                  await onRefresh();
                  setSafetySheet(null);
                } catch (err) {
                  setModalResult(err instanceof Error ? err.message : String(err));
                } finally {
                  setBusy(false);
                }
              }}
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
    </div>
  );
}

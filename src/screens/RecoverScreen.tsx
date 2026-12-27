import { useEffect, useRef, useState } from "react";
import { assertActiveVault, type VaultAdapter } from "../adapters/VaultAdapter.ts";
import { MOCK_DEMO_SHEET_CODE } from "../adapters/mockAdapter.ts";
import type { ActionLock } from "../domain/actionLock.ts";
import { formatDurationShort, formatFingerprint, middleTruncate } from "../domain/format.ts";
import { TxOutcomeUnknownError } from "../domain/txOutcome.ts";
import { parseVaultAddressInput } from "../domain/vaultAddress.ts";
import type { SignerMode, VaultLogEntry, VaultSnapshot } from "../domain/types.ts";
import {
  parseOfflineRecoveryInput,
  sheetCodeForVault,
  type DerivedPqKeypair,
} from "../keys/recoverySheet.ts";
import type { ActionNoticeContent } from "../ui/ActionNotice.tsx";
import { AddressChip } from "../ui/AddressChip.tsx";
import { SealDisc } from "../ui/Marks.tsx";
import type { AppRoute } from "../ui/TopNavBar.tsx";

interface RecoverScreenProps {
  adapter: VaultAdapter;
  snapshot: VaultSnapshot;
  nowSec: number;
  sessionSheetCode?: string | null;
  busy: boolean;
  actionLock: ActionLock;
  onNotice: (vaultAddress: string, notice: ActionNoticeContent | null) => void;
  onLoadVault: (vaultId: string) => Promise<void>;
  onRefresh: () => Promise<void>;
  onNavigate: (route: AppRoute) => void;
}

export function RecoverScreen({
  adapter,
  snapshot,
  nowSec,
  sessionSheetCode,
  busy,
  actionLock,
  onNotice,
  onLoadVault,
  onRefresh,
  onNavigate,
}: RecoverScreenProps) {
  const { status } = snapshot;
  const isMock = adapter.modeName === "mock";

  const [sheetInput, setSheetInput] = useState(() =>
    sheetCodeForVault(sessionSheetCode, status.offlineKey.pubkeySha256Hex),
  );
  const [showSheet, setShowSheet] = useState(false);
  const [passkeyMode, setPasskeyMode] = useState<SignerMode>("virtual");
  const [failure, setFailure] = useState<{ text: string; explorerUrl?: string } | null>(null);
  const [okMsg, setOkMsg] = useState<string | null>(null);
  const [finalized, setFinalized] = useState(false);
  const [vaultInput, setVaultInput] = useState("");
  const [loadingVault, setLoadingVault] = useState(false);
  const [vaultError, setVaultError] = useState<string | null>(null);

  const clearMessages = () => {
    setFailure(null);
    setOkMsg(null);
    setFinalized(false);
  };

  // Messages describe one vault. The typed sheet stays, since it may be meant for the new one.
  useEffect(clearMessages, [snapshot.vaultAddress]);

  // An action can outlive this screen, or the visitor can load another vault here meanwhile.
  // Its result then goes to the notice on the page of the vault it belongs to.
  const shownVault = useRef(snapshot.vaultAddress);
  shownVault.current = snapshot.vaultAddress;
  const mounted = useRef(true);
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);

  const stillShown = () => mounted.current && shownVault.current === snapshot.vaultAddress;

  let parsedKey: DerivedPqKeypair | null = null;
  let fingerprintMatch = false;
  if (sheetInput.trim()) {
    try {
      parsedKey = parseOfflineRecoveryInput(sheetInput);
      fingerprintMatch = parsedKey.sha256Hex === status.offlineKey.pubkeySha256Hex;
    } catch {
      parsedKey = null;
    }
  }

  const pending = status.recovery;
  const secsLeft = pending ? Math.max(0, pending.etaTimestamp - nowSec) : 0;
  const readyToStart = !busy && parsedKey !== null && fingerprintMatch;

  const handleLoadVault = async () => {
    setVaultError(null);
    clearMessages();
    setLoadingVault(true);
    try {
      const parsed = parseVaultAddressInput(vaultInput);
      await onLoadVault(parsed.vaultAddress);
      if (parsed.sheetCode) setSheetInput(parsed.sheetCode);
      setVaultInput("");
    } catch (err) {
      setVaultError(err instanceof Error ? err.message : String(err));
    } finally {
      setLoadingVault(false);
    }
  };

  const showResult = (text: string, logEntry: VaultLogEntry) => {
    if (stillShown()) setOkMsg(text);
    else {
      onNotice(snapshot.vaultAddress, {
        kind: logEntry.outcome,
        text,
        explorerUrl: logEntry.explorerUrl,
        ledger: logEntry.ledger,
      });
    }
  };

  const showFailure = async (err: unknown) => {
    const text = err instanceof Error ? err.message : String(err);
    const unknown = err instanceof TxOutcomeUnknownError ? err : null;
    if (stillShown()) setFailure({ text, explorerUrl: unknown?.explorerUrl });
    else {
      onNotice(snapshot.vaultAddress, {
        kind: unknown ? "unconfirmed" : "refused",
        text,
        explorerUrl: unknown?.explorerUrl,
      });
    }
    await onRefresh();
  };

  const handleStart = async () => {
    if (!parsedKey || !fingerprintMatch) return;
    const sheet = parsedKey;
    try {
      await actionLock.run(async () => {
        clearMessages();
        onNotice(snapshot.vaultAddress, null);
        assertActiveVault(adapter, snapshot.vaultAddress);
        const { replacementSaved, result } = await adapter.initiateRecovery(sheet, passkeyMode);
        showResult(
          replacementSaved
            ? "Recovery countdown started. Wait for the timelock, then finalize below."
            : "Recovery countdown started, but this browser blocked saving the replacement passkey. Keep this tab open until you finalize, or the new passkey is lost.",
          result.logEntry,
        );
        await onRefresh();
      });
    } catch (err) {
      await showFailure(err);
    }
  };

  const handleFinalize = async () => {
    try {
      await actionLock.run(async () => {
        clearMessages();
        onNotice(snapshot.vaultAddress, null);
        assertActiveVault(adapter, snapshot.vaultAddress);
        const { logEntry } = await adapter.finalizeRecovery();
        showResult(logEntry.detail, logEntry);
        if (stillShown()) setFinalized(true);
        await onRefresh();
      });
    } catch (err) {
      await showFailure(err);
    }
  };

  return (
    <div className="mx-auto max-w-[760px] px-4 py-8 sm:px-6">
      <div className="border-b border-[var(--rule-strong)] pb-4">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <h1 className="font-ledger-serif text-[30px] font-semibold text-[var(--ink)]">
            Recover with offline key
          </h1>
          <AddressChip value={snapshot.vaultAddress} head={5} tail={5} />
        </div>
        <p className="mt-1 text-[14px] text-[var(--ink-2)]">
          Replace a lost passkey device using your printed ML-DSA-{status.offlineKey.tier} recovery sheet. Your active passkey can veto before finalization.
        </p>
      </div>

      <div className="mt-8 space-y-5">
        {!isMock && (
          <section
            className="p-5"
            style={{
              backgroundColor: "var(--paper-raised)",
              border: "1px solid var(--rule-strong)",
            }}
          >
            <h2 className="text-[15px] font-semibold text-[var(--ink)]">Vault to recover</h2>
            <p className="mt-1 text-[13px] text-[var(--ink-2)]">
              {snapshot.isDemo
                ? "Showing the shared demo vault. To recover your own vault on this device, enter its address or paste the text from your sheet's QR code."
                : "On a new device? Enter the vault address from your sheet, or paste the text from its QR code."}
            </p>
            <form
              className="mt-3 flex flex-wrap gap-2"
              onSubmit={(e) => {
                e.preventDefault();
                void handleLoadVault();
              }}
            >
              <input
                type="text"
                value={vaultInput}
                onChange={(e) => {
                  setVaultInput(e.target.value);
                  setVaultError(null);
                }}
                aria-label="Vault address"
                autoComplete="off"
                spellCheck={false}
                autoCapitalize="off"
                placeholder="C... or lifeboat://recover?..."
                className="min-w-[200px] flex-1 px-3 py-2 font-ledger-mono text-[13px] text-[var(--ink)]"
                style={{
                  backgroundColor: "var(--paper)",
                  border: "1px solid var(--rule-strong)",
                  borderRadius: "var(--r-control)",
                }}
              />
              <button
                type="submit"
                disabled={loadingVault || busy || !vaultInput.trim()}
                className="px-4 py-2 text-[13px] font-semibold disabled:opacity-50"
                style={{
                  backgroundColor: "var(--navy)",
                  color: "var(--navy-ink)",
                  borderRadius: "var(--r-control)",
                }}
              >
                {loadingVault ? "Loading..." : "Load vault"}
              </button>
            </form>
            {vaultError && (
              <p role="alert" className="mt-2 text-[12px]" style={{ color: "var(--refused)" }}>
                {vaultError}
              </p>
            )}
          </section>
        )}

        {/* Step 1: Load Recovery Sheet */}
        <section
          className="p-5"
          style={{
            backgroundColor: "var(--paper-raised)",
            border: "1px solid var(--rule-strong)",
          }}
        >
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="flex items-center gap-2">
              <SealDisc size={9} />
              <h2 className="text-[15px] font-semibold text-[var(--ink)]">
                1. Enter recovery sheet (expected{" "}
                <code className="font-ledger-mono">
                  {formatFingerprint(status.offlineKey.pubkeySha256Hex)}
                </code>
                )
              </h2>
            </div>
            <button
              type="button"
              onClick={() => setShowSheet((v) => !v)}
              className="text-[12px] text-[var(--ink-2)] underline underline-offset-2 hover:text-[var(--ink)]"
            >
              {showSheet ? "Hide" : "Show"}
            </button>
          </div>

          <input
            type={showSheet ? "text" : "password"}
            aria-label="Offline recovery sheet code"
            aria-describedby="recover-sheet-status"
            value={sheetInput}
            onChange={(e) => {
              setSheetInput(e.target.value);
              setFailure(null);
            }}
            disabled={pending !== null}
            autoComplete="off"
            spellCheck={false}
            autoCapitalize="off"
            placeholder="Enter 8-group sheet code"
            className="mt-3 w-full px-3 py-2 font-ledger-mono text-[13px] text-[var(--ink)] disabled:opacity-50"
            style={{
              backgroundColor: "var(--paper)",
              border: "1px solid var(--rule-strong)",
              borderRadius: "var(--r-control)",
            }}
          />

          <div
            id="recover-sheet-status"
            className="mt-2 text-[12px]"
            style={{
              color: sheetInput.trim()
                ? parsedKey && fingerprintMatch
                  ? "var(--posted)"
                  : "var(--refused)"
                : "var(--ink-3)",
            }}
          >
            {sheetInput.trim()
              ? parsedKey
                ? fingerprintMatch
                  ? `Checksum valid · fingerprint ${parsedKey.fingerprint} matches vault seal`
                  : `Parsed fingerprint ${parsedKey.fingerprint}, but vault expects ${formatFingerprint(status.offlineKey.pubkeySha256Hex)}`
                : "Checksum or code format incomplete"
              : "Checked in this browser. Never sent or stored."}
          </div>

          {isMock && !pending && (
            <details className="mt-3 border-t border-[var(--rule)] pt-2.5 text-[12px]">
              <summary className="cursor-pointer select-none font-medium text-[var(--ink-2)] hover:text-[var(--ink)]">
                Demo controls
              </summary>
              <button
                type="button"
                onClick={() => setSheetInput(MOCK_DEMO_SHEET_CODE)}
                className="mt-2 underline underline-offset-2 text-[var(--ink-2)] hover:text-[var(--ink)]"
              >
                Fill preview sheet
              </button>
            </details>
          )}
        </section>

        {/* Step 2: Replacement Passkey */}
        <section
          className="p-5"
          style={{
            backgroundColor: "var(--paper-raised)",
            border: "1px solid var(--rule-strong)",
          }}
        >
          <h2 className="text-[15px] font-semibold text-[var(--ink)]">
            2. Register replacement passkey on this device
          </h2>
          <div className="mt-3 flex flex-wrap gap-3">
            {(["virtual", "hardware"] as const).map((m) => (
              <button
                key={m}
                type="button"
                aria-pressed={passkeyMode === m}
                disabled={pending !== null || busy}
                onClick={() => setPasskeyMode(m)}
                className="px-3.5 py-2 text-[13px] font-medium disabled:opacity-50"
                style={{
                  backgroundColor: passkeyMode === m ? "var(--navy)" : "var(--paper)",
                  color: passkeyMode === m ? "var(--navy-ink)" : "var(--ink)",
                  border: "1px solid var(--rule-strong)",
                  borderRadius: "var(--r-control)",
                }}
              >
                {m === "virtual" ? "Simulated Testnet P-256" : "Hardware WebAuthn passkey"}
              </button>
            ))}
          </div>
        </section>

        {/* Step 3: Start Recovery */}
        <section
          className="p-5"
          style={{
            backgroundColor: pending ? "var(--paper)" : "var(--paper-raised)",
            border: "1px solid var(--rule-strong)",
          }}
        >
          <h2 className="text-[15px] font-semibold text-[var(--ink)]">
            3. Start {formatDurationShort(status.policy.recoveryDelaySecs)} recovery timelock
          </h2>
          <p className="mt-1.5 text-[13px] text-[var(--ink-2)]">
            Submits <code className="font-ledger-mono text-[var(--ink)]">initiate_recovery</code> signed strictly by your offline ML-DSA key.
          </p>
          {!pending && (
            <button
              type="button"
              disabled={!readyToStart}
              onClick={() => void handleStart()}
              className="mt-3 px-5 py-2.5 text-[14px] font-semibold transition"
              style={{
                backgroundColor: readyToStart ? "var(--seal)" : "var(--paper-sunk)",
                color: readyToStart ? "var(--ink)" : "var(--ink-3)",
                border: `1px solid ${readyToStart ? "var(--seal)" : "var(--rule-strong)"}`,
                borderRadius: "var(--r-control)",
                cursor: readyToStart ? "pointer" : "not-allowed",
              }}
            >
              {busy ? "Signing ML-DSA recovery..." : "Start recovery with offline key"}
            </button>
          )}
        </section>

        {/* Step 4 & 5: Waiting Room & Finish */}
        <section
          className="p-5"
          style={{
            backgroundColor: pending ? "var(--seal-soft)" : "var(--paper)",
            border: `1px solid ${pending ? "var(--seal)" : "var(--rule)"}`,
            color: pending ? "var(--ink)" : "var(--ink-2)",
          }}
        >
          <h2 className="text-[15px] font-semibold">
            4. Waiting room &amp; 5. Finalize passkey rotation
          </h2>
          {pending ? (
            <div className="mt-3 space-y-3">
              <div className="text-[13px]">
                Proposed passkey:{" "}
                <code className="font-ledger-mono">
                  {middleTruncate(pending.newPasskeyPubkeyHex, 10, 8)}
                </code>
              </div>
              <div className="font-ledger-serif text-[26px] font-semibold text-[var(--ink)] tnum">
                {secsLeft > 0 ? `Activates in ${formatDurationShort(secsLeft)}` : "Timelock complete"}
              </div>
              <button
                type="button"
                disabled={busy || secsLeft > 0}
                onClick={() => void handleFinalize()}
                className="px-5 py-2 text-[14px] font-semibold"
                style={{
                  backgroundColor: secsLeft > 0 ? "var(--paper-raised)" : "var(--navy)",
                  color: secsLeft > 0 ? "var(--ink-2)" : "var(--navy-ink)",
                  border: "1px solid var(--ink)",
                  borderRadius: "var(--r-control)",
                }}
              >
                {busy
                  ? "Finalizing..."
                  : secsLeft > 0
                    ? `Wait ${formatDurationShort(secsLeft)}`
                    : "Finalize rotation"}
              </button>
            </div>
          ) : (
            <p className="mt-1.5 text-[13px]">
              {isMock
                ? `Once started, recovery enters a ${formatDurationShort(status.policy.recoveryDelaySecs)} waiting room before the new passkey takes over.`
                : `Once started, recovery enters a ${formatDurationShort(status.policy.recoveryDelaySecs)} waiting room. The replacement passkey is kept in this browser until you finalize.`}
            </p>
          )}
        </section>

        {failure && (
          <div
            role="alert"
            className="p-3 text-[13px]"
            style={{
              backgroundColor: "var(--refused-soft)",
              border: "1px solid var(--refused)",
              color: "var(--refused)",
            }}
          >
            {failure.text}
            {!isMock && failure.explorerUrl && (
              <a
                href={failure.explorerUrl}
                target="_blank"
                rel="noreferrer"
                className="ml-1 underline underline-offset-2"
              >
                View transaction
              </a>
            )}
          </div>
        )}

        {okMsg && (
          <div
            role="status"
            className="p-3 text-[13px]"
            style={{
              backgroundColor: "var(--paper-raised)",
              border: "1px solid var(--posted)",
              color: "var(--posted)",
            }}
          >
            <p>{okMsg}</p>
            {finalized && (
              <button
                type="button"
                onClick={() => onNavigate("#/")}
                className="mt-2.5 px-4 py-1.5 font-semibold"
                style={{
                  backgroundColor: "var(--navy)",
                  color: "var(--navy-ink)",
                  borderRadius: "var(--r-control)",
                }}
              >
                Open vault ledger
              </button>
            )}
          </div>
        )}

        <div>
          <a
            href="#/"
            onClick={(e) => {
              e.preventDefault();
              onNavigate("#/");
            }}
            className="text-[14px] text-[var(--ink-2)] underline underline-offset-4 hover:text-[var(--ink)]"
          >
            Return to vault ledger
          </a>
        </div>
      </div>
    </div>
  );
}

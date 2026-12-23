import { useState } from "react";
import type { VaultAdapter } from "../adapters/VaultAdapter.ts";
import { MOCK_DEMO_SHEET_CODE } from "../adapters/mockAdapter.ts";
import { formatDurationShort, formatFingerprint, middleTruncate } from "../domain/format.ts";
import { parseVaultAddressInput } from "../domain/vaultAddress.ts";
import type { SignerMode, VaultSnapshot } from "../domain/types.ts";
import { parseOfflineRecoveryInput, type DerivedPqKeypair } from "../keys/recoverySheet.ts";
import { AddressChip } from "../ui/AddressChip.tsx";
import { SealDisc } from "../ui/Marks.tsx";
import type { AppRoute } from "../ui/TopNavBar.tsx";

interface RecoverScreenProps {
  adapter: VaultAdapter;
  snapshot: VaultSnapshot;
  nowSec: number;
  sessionSheetCode?: string | null;
  onLoadVault: (vaultId: string) => Promise<void>;
  onRefresh: () => Promise<void>;
  onNavigate: (route: AppRoute) => void;
}

export function RecoverScreen({
  adapter,
  snapshot,
  nowSec,
  sessionSheetCode,
  onLoadVault,
  onRefresh,
  onNavigate,
}: RecoverScreenProps) {
  const { status } = snapshot;
  const isMock = adapter.modeName === "mock";

  const [sheetInput, setSheetInput] = useState(sessionSheetCode ?? "");
  const [showSheet, setShowSheet] = useState(false);
  const [passkeyMode, setPasskeyMode] = useState<SignerMode>("virtual");
  const [busy, setBusy] = useState(false);
  const [errMsg, setErrMsg] = useState<string | null>(null);
  const [okMsg, setOkMsg] = useState<string | null>(null);
  const [vaultInput, setVaultInput] = useState("");
  const [loadingVault, setLoadingVault] = useState(false);
  const [vaultError, setVaultError] = useState<string | null>(null);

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
    setErrMsg(null);
    setOkMsg(null);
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

  const handleStart = async () => {
    setErrMsg(null);
    setOkMsg(null);
    if (!parsedKey) {
      setErrMsg("Enter a valid 8-group recovery sheet code.");
      return;
    }
    if (!fingerprintMatch) {
      setErrMsg("This recovery sheet does not match the vault's configured offline key.");
      return;
    }
    setBusy(true);
    try {
      await adapter.initiateRecovery(parsedKey, passkeyMode);
      await onRefresh();
      setOkMsg("Recovery countdown started. Wait for the timelock, then finalize below.");
    } catch (err) {
      setErrMsg(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  };

  const handleFinalize = async () => {
    setErrMsg(null);
    setBusy(true);
    try {
      const res = await adapter.finalizeRecovery();
      await onRefresh();
      setOkMsg(res.logEntry.detail);
      setTimeout(() => onNavigate("#/"), 800);
    } catch (err) {
      setErrMsg(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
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
              <p className="mt-2 text-[12px]" style={{ color: "var(--refused)" }}>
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
            value={sheetInput}
            onChange={(e) => {
              setSheetInput(e.target.value);
              setErrMsg(null);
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
                disabled={pending !== null}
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
                : `Once started, recovery enters a ${formatDurationShort(status.policy.recoveryDelaySecs)} waiting room. The replacement passkey is saved in this browser, so you can close the tab and come back to finalize.`}
            </p>
          )}
        </section>

        {errMsg && (
          <div
            className="p-3 text-[13px]"
            style={{
              backgroundColor: "var(--refused-soft)",
              border: "1px solid var(--refused)",
              color: "var(--refused)",
            }}
          >
            {errMsg}
          </div>
        )}

        {okMsg && (
          <div
            className="p-3 text-[13px]"
            style={{
              backgroundColor: "var(--paper-raised)",
              border: "1px solid var(--posted)",
              color: "var(--posted)",
            }}
          >
            {okMsg}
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

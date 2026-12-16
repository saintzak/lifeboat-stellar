import { useState } from "react";
import type { VaultAdapter } from "../adapters/VaultAdapter.ts";
import type { PqTier, SignerMode } from "../domain/types.ts";
import {
  generateRecoverySheetKey,
  type DerivedPqKeypair,
} from "../keys/recoverySheet.ts";
import { AddressChip } from "../ui/AddressChip.tsx";
import { RecoverySheetCard } from "../ui/RecoverySheetCard.tsx";
import type { AppRoute } from "../ui/TopNavBar.tsx";

interface NewVaultScreenProps {
  adapter: VaultAdapter;
  onDeployed: (sheetCode: string) => Promise<void>;
  onNavigate: (route: AppRoute) => void;
}

export function NewVaultScreen({ adapter, onDeployed, onNavigate }: NewVaultScreenProps) {
  const [label, setLabel] = useState("Operating treasury");
  const [dailyLimitXlm, setDailyLimitXlm] = useState("100");
  const [windowSecs, setWindowSecs] = useState(86_400);
  const [passkeyMode, setPasskeyMode] = useState<SignerMode>("virtual");
  const [pqTier, setPqTier] = useState<PqTier>(65);
  const [offlineKey, setOfflineKey] = useState<DerivedPqKeypair>(() =>
    generateRecoverySheetKey(65),
  );

  const groups = (offlineKey.sheetCode ?? "").split("-");
  const [confirmGroup4, setConfirmGroup4] = useState("");
  const [skipSheetCheck, setSkipSheetCheck] = useState(false);

  const [lifeboatMode, setLifeboatMode] = useState<"auto" | "custom">("auto");
  const [customLifeboat, setCustomLifeboat] = useState("");
  const [seedXlm, setSeedXlm] = useState("1000");
  const [busy, setBusy] = useState(false);
  const [errMsg, setErrMsg] = useState<string | null>(null);

  const [deployedReceipt, setDeployedReceipt] = useState<{
    vaultAddress: string;
    lifeboatAddress: string;
    generatedLifeboatSecret?: string;
  } | null>(null);
  const [showLbSecret, setShowLbSecret] = useState(false);
  const [copiedLbSecret, setCopiedLbSecret] = useState(false);

  const handleTierSwitch = (nextTier: PqTier) => {
    setPqTier(nextTier);
    setOfflineKey(generateRecoverySheetKey(nextTier));
    setConfirmGroup4("");
  };

  const sheetVerified =
    skipSheetCheck || confirmGroup4.trim().toUpperCase() === (groups[3] ?? "");

  const handleSubmit = async () => {
    setErrMsg(null);
    if (!sheetVerified) {
      setErrMsg("Confirm Group 4 from your printed recovery sheet, or choose Testnet evaluation skip.");
      return;
    }
    if (lifeboatMode === "custom" && !customLifeboat.trim()) {
      setErrMsg("Paste a valid G... or C... lifeboat address, or choose Testnet auto-create.");
      return;
    }

    setBusy(true);
    try {
      const deployed = await adapter.deployVault({
        label: label.trim() || "Operating treasury",
        dailyLimitXlm,
        windowSecs,
        recoveryDelaySecs: 60,
        lifeboatDelaySecs: 60,
        passkeyMode,
        offlineKey,
        lifeboatAddress: lifeboatMode === "custom" ? customLifeboat.trim() : "",
        createLifeboatIfEmpty: lifeboatMode === "auto",
        seedXlm,
      });
      await onDeployed(offlineKey.sheetCode ?? "");
      setDeployedReceipt({
        vaultAddress: deployed.vaultAddress,
        lifeboatAddress: deployed.lifeboatAddress,
        generatedLifeboatSecret: deployed.generatedLifeboatSecret,
      });
    } catch (err) {
      setErrMsg(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  };

  if (deployedReceipt) {
    return (
      <div className="mx-auto max-w-[780px] space-y-6 px-4 py-8 sm:px-6">
        <div className="border-b border-[var(--rule-strong)] pb-4">
          <h1 className="font-ledger-serif text-[30px] font-semibold text-[var(--ink)]">
            Vault ready
          </h1>
          <p className="mt-1 text-[14px] text-[var(--ink-2)]">
            Print your recovery sheet again if you want the final deployed contract address embedded in its QR code.
          </p>
        </div>

        <div className="grid grid-cols-1 gap-3 border border-[var(--rule)] bg-[var(--paper-raised)] p-4 text-[13px] sm:grid-cols-2">
          <div>
            <div className="text-[var(--ink-2)]">Vault contract</div>
            <div className="mt-1">
              <AddressChip value={deployedReceipt.vaultAddress} head={6} tail={6} />
            </div>
          </div>
          <div>
            <div className="text-[var(--ink-2)]">Lifeboat destination</div>
            <div className="mt-1">
              <AddressChip value={deployedReceipt.lifeboatAddress} head={6} tail={6} />
            </div>
          </div>
        </div>

        {deployedReceipt.generatedLifeboatSecret && (
          <div
            className="space-y-3 border p-4 text-[13px]"
            style={{
              backgroundColor: "var(--paper-raised)",
              borderColor: "var(--seal)",
              borderLeft: "3px solid var(--seal)",
            }}
          >
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div>
                <div className="font-semibold text-[var(--ink)]">
                  One-time Testnet lifeboat secret key
                </div>
                <p className="mt-0.5 text-[12px] text-[var(--ink-2)]">
                  Not saved in localStorage. Back up this key once if you want to spend swept funds later from {deployedReceipt.lifeboatAddress.slice(0, 6)}...{deployedReceipt.lifeboatAddress.slice(-6)}.
                </p>
              </div>
              <div className="flex flex-wrap items-center gap-2 text-[12px]">
                <button
                  type="button"
                  onClick={() => setShowLbSecret((v) => !v)}
                  className="px-2.5 py-1 text-[var(--ink)] underline underline-offset-2"
                >
                  {showLbSecret ? "Hide" : "Show"}
                </button>
                <button
                  type="button"
                  onClick={() => {
                    void navigator.clipboard.writeText(deployedReceipt.generatedLifeboatSecret ?? "");
                    setCopiedLbSecret(true);
                    setTimeout(() => setCopiedLbSecret(false), 1800);
                  }}
                  className="px-2.5 py-1 font-medium text-[var(--ink)]"
                  style={{
                    border: "1px solid var(--rule-strong)",
                    borderRadius: "var(--r-control)",
                  }}
                >
                  {copiedLbSecret ? "Copied" : "Copy secret"}
                </button>
                <button
                  type="button"
                  onClick={() => {
                    const body = [
                      "LIFEBOAT DESTINATION TESTNET SECRET KEY (KEEP OFFLINE)",
                      `Lifeboat Public: ${deployedReceipt.lifeboatAddress}`,
                      `Lifeboat Secret: ${deployedReceipt.generatedLifeboatSecret}`,
                      `Bound Vault: ${deployedReceipt.vaultAddress}`,
                    ].join("\n");
                    const blob = new Blob([body], { type: "text/plain;charset=utf-8" });
                    const url = URL.createObjectURL(blob);
                    const a = document.createElement("a");
                    a.href = url;
                    a.download = `lifeboat-destination-${deployedReceipt.lifeboatAddress.slice(0, 8)}.txt`;
                    a.click();
                    URL.revokeObjectURL(url);
                  }}
                  className="px-2.5 py-1 font-medium text-[var(--ink)]"
                  style={{
                    border: "1px solid var(--rule-strong)",
                    borderRadius: "var(--r-control)",
                  }}
                >
                  Save lifeboat key .txt
                </button>
              </div>
            </div>
            <div
              className="overflow-x-auto px-3 py-2 font-ledger-mono text-[12px] text-[var(--ink)]"
              style={{
                backgroundColor: "var(--paper)",
                border: "1px solid var(--rule)",
                borderRadius: "var(--r-control)",
              }}
            >
              {showLbSecret
                ? deployedReceipt.generatedLifeboatSecret
                : `${deployedReceipt.generatedLifeboatSecret.slice(0, 6)}••••••••••••••••••••••••••••••••••••••••••${deployedReceipt.generatedLifeboatSecret.slice(-6)}`}
            </div>
          </div>
        )}

        <RecoverySheetCard
          offlineKey={offlineKey}
          vaultAddress={deployedReceipt.vaultAddress}
        />

        <div className="flex justify-end">
          <button
            type="button"
            onClick={() => onNavigate("#/")}
            className="px-6 py-2.5 text-[14px] font-semibold"
            style={{
              backgroundColor: "var(--navy)",
              color: "var(--navy-ink)",
              borderRadius: "var(--r-control)",
            }}
          >
            Open vault ledger
          </button>
        </div>
      </div>
    );
  }

  return (
    <div className="mx-auto max-w-[780px] px-4 py-8 sm:px-6">
      <div className="border-b border-[var(--rule-strong)] pb-4">
        <h1 className="font-ledger-serif text-[30px] font-semibold text-[var(--ink)]">
          Create a two-key vault
        </h1>
        <p className="mt-1 text-[14px] text-[var(--ink-2)]">
          Deploys an immutable Soroban smart account bound to your passkey, offline ML-DSA recovery sheet, and evacuation lifeboat address.
        </p>
      </div>

      <div className="mt-8 space-y-8">
        {/* Step 1 */}
        <section className="space-y-4 border-b border-[var(--rule)] pb-7">
          <h2 className="font-ledger-serif text-[20px] font-semibold text-[var(--ink)]">
            1. Name and daily passkey limit
          </h2>
          <div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
            <div>
              <label className="block text-[13px] font-medium text-[var(--ink)]">Vault label</label>
              <input
                type="text"
                value={label}
                onChange={(e) => setLabel(e.target.value)}
                className="mt-1.5 w-full px-3 py-2 text-[14px] text-[var(--ink)]"
                style={{
                  backgroundColor: "var(--paper-raised)",
                  border: "1px solid var(--rule-strong)",
                  borderRadius: "var(--r-control)",
                }}
              />
            </div>

            <div>
              <label className="block text-[13px] font-medium text-[var(--ink)]">
                Rolling window
              </label>
              <select
                value={windowSecs}
                onChange={(e) => setWindowSecs(Number(e.target.value))}
                className="mt-1.5 w-full px-3 py-2 text-[14px] text-[var(--ink)]"
                style={{
                  backgroundColor: "var(--paper-raised)",
                  border: "1px solid var(--rule-strong)",
                  borderRadius: "var(--r-control)",
                }}
              >
                <option value={86_400}>24 hours (production default)</option>
                <option value={240}>4 minutes (short Testnet refill demo)</option>
              </select>
            </div>
          </div>

          <div>
            <label className="block text-[13px] font-medium text-[var(--ink)]">
              Daily passkey limit (XLM / day)
            </label>
            <div className="mt-1.5 flex flex-wrap items-center gap-2">
              {["100", "500", "1000"].map((preset) => (
                <button
                  key={preset}
                  type="button"
                  onClick={() => setDailyLimitXlm(preset)}
                  className="px-3.5 py-1.5 text-[13px] font-medium tnum"
                  style={{
                    backgroundColor:
                      dailyLimitXlm === preset ? "var(--navy)" : "var(--paper-raised)",
                    color: dailyLimitXlm === preset ? "var(--navy-ink)" : "var(--ink)",
                    border: "1px solid var(--rule-strong)",
                    borderRadius: "var(--r-control)",
                  }}
                >
                  {new Intl.NumberFormat("en-US").format(Number(preset))}.00 XLM
                </button>
              ))}
              <div
                className="inline-flex items-center px-3 py-1.5"
                style={{
                  backgroundColor: "var(--paper-raised)",
                  border: "1px solid var(--rule-strong)",
                  borderRadius: "var(--r-control)",
                }}
              >
                <input
                  type="text"
                  value={dailyLimitXlm}
                  onChange={(e) => setDailyLimitXlm(e.target.value)}
                  aria-label="Custom daily cap in XLM"
                  className="w-20 bg-transparent text-[13px] text-[var(--ink)] outline-none tnum"
                />
                <span className="ml-1.5 text-[12px] text-[var(--ink-2)]">XLM / day</span>
              </div>
            </div>
          </div>
        </section>

        {/* Step 2 */}
        <section className="space-y-4 border-b border-[var(--rule)] pb-7">
          <h2 className="font-ledger-serif text-[20px] font-semibold text-[var(--ink)]">
            2. Passkey for daily spends and freeze
          </h2>
          <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
            <button
              type="button"
              onClick={() => setPasskeyMode("virtual")}
              className="p-4 text-left"
              style={{
                backgroundColor: "var(--paper-raised)",
                border: `2px solid ${
                  passkeyMode === "virtual" ? "var(--navy)" : "var(--rule)"
                }`,
                borderRadius: "var(--r-control)",
              }}
            >
              <div className="text-[14px] font-semibold text-[var(--ink)]">
                Simulated Testnet P-256
              </div>
              <p className="mt-1 text-[13px] text-[var(--ink-2)]">
                In-memory secp256r1 authenticator setting UP+UV flags for hardware-free evaluation on Testnet.
              </p>
            </button>

            <button
              type="button"
              onClick={() => setPasskeyMode("hardware")}
              className="p-4 text-left"
              style={{
                backgroundColor: "var(--paper-raised)",
                border: `2px solid ${
                  passkeyMode === "hardware" ? "var(--navy)" : "var(--rule)"
                }`,
                borderRadius: "var(--r-control)",
              }}
            >
              <div className="text-[14px] font-semibold text-[var(--ink)]">
                Hardware WebAuthn passkey
              </div>
              <p className="mt-1 text-[13px] text-[var(--ink-2)]">
                Creates a real resident credential via Touch ID, Windows Hello, or security key (requires localhost or HTTPS).
              </p>
            </button>
          </div>
        </section>

        {/* Step 3 */}
        <section className="space-y-4 border-b border-[var(--rule)] pb-7">
          <div className="flex flex-wrap items-baseline justify-between gap-2">
            <h2 className="font-ledger-serif text-[20px] font-semibold text-[var(--ink)]">
              3. Offline post-quantum recovery sheet
            </h2>
            <div className="flex items-center gap-2 text-[12px]">
              <button
                type="button"
                onClick={() => handleTierSwitch(pqTier === 65 ? 44 : 65)}
                className="underline text-[var(--ink-2)] hover:text-[var(--ink)]"
              >
                Use ML-DSA-{pqTier === 65 ? "44" : "65"}
              </button>
              <span className="text-[var(--rule-strong)]">·</span>
              <button
                type="button"
                onClick={() => {
                  setOfflineKey(generateRecoverySheetKey(pqTier));
                  setConfirmGroup4("");
                }}
                className="underline text-[var(--ink-2)] hover:text-[var(--ink)]"
              >
                Generate fresh seed
              </button>
            </div>
          </div>

          <RecoverySheetCard offlineKey={offlineKey} />

          <div
            className="no-print p-4"
            style={{
              backgroundColor: "var(--paper-raised)",
              border: "1px solid var(--rule)",
            }}
          >
            <div className="flex flex-wrap items-center justify-between gap-2">
              <label htmlFor="confirm-group-4" className="text-[13px] font-medium text-[var(--ink)]">
                Confirm backup word: enter Group 4 from your sheet
              </label>
              <label className="inline-flex cursor-pointer items-center gap-2 text-[12px] text-[var(--ink-2)]">
                <input
                  type="checkbox"
                  checked={skipSheetCheck}
                  onChange={(e) => setSkipSheetCheck(e.target.checked)}
                />
                <span>I&apos;m evaluating on Testnet (skip)</span>
              </label>
            </div>

            {!skipSheetCheck && (
              <div className="mt-3 max-w-xs">
                <input
                  id="confirm-group-4"
                  type="text"
                  value={confirmGroup4}
                  onChange={(e) => setConfirmGroup4(e.target.value)}
                  autoComplete="off"
                  spellCheck={false}
                  autoCapitalize="off"
                  placeholder="7 characters from Group 4"
                  className="slashed-zero w-full px-3 py-1.5 font-ledger-mono text-[13px] uppercase text-[var(--ink)]"
                  style={{
                    backgroundColor: "var(--paper)",
                    border: "1px solid var(--rule-strong)",
                    borderRadius: "var(--r-control)",
                  }}
                />
              </div>
            )}
          </div>
        </section>

        {/* Step 4 */}
        <section className="space-y-4 border-b border-[var(--rule)] pb-7">
          <h2 className="font-ledger-serif text-[20px] font-semibold text-[var(--ink)]">
            4. Lifeboat evacuation address
          </h2>
          <p className="text-[13px] text-[var(--ink-2)]">
            If your phone or offline backup is ever compromised, either key alone can sweep all funds immediately to this destination.
          </p>

          <div className="flex flex-wrap gap-3">
            <button
              type="button"
              onClick={() => setLifeboatMode("auto")}
              className="px-3.5 py-2 text-[13px] font-medium"
              style={{
                backgroundColor:
                  lifeboatMode === "auto" ? "var(--navy)" : "var(--paper-raised)",
                color: lifeboatMode === "auto" ? "var(--navy-ink)" : "var(--ink)",
                border: "1px solid var(--rule-strong)",
                borderRadius: "var(--r-control)",
              }}
            >
              Create Testnet G... lifeboat (reveals secret key once)
            </button>
            <button
              type="button"
              onClick={() => setLifeboatMode("custom")}
              className="px-3.5 py-2 text-[13px] font-medium"
              style={{
                backgroundColor:
                  lifeboatMode === "custom" ? "var(--navy)" : "var(--paper-raised)",
                color: lifeboatMode === "custom" ? "var(--navy-ink)" : "var(--ink)",
                border: "1px solid var(--rule-strong)",
                borderRadius: "var(--r-control)",
              }}
            >
              Use existing G... account or Lifeboat vault (C...)
            </button>
          </div>

          {lifeboatMode === "custom" && (
            <div className="space-y-1.5">
              <input
                type="text"
                value={customLifeboat}
                onChange={(e) => setCustomLifeboat(e.target.value)}
                placeholder="G... or C..."
                className="w-full px-3 py-2 font-ledger-mono text-[13px] text-[var(--ink)]"
                style={{
                  backgroundColor: "var(--paper-raised)",
                  border: "1px solid var(--rule-strong)",
                  borderRadius: "var(--r-control)",
                }}
              />
              <p className="text-[12px] text-[var(--ink-3)]">
                Tip: point to another post-quantum C... Lifeboat vault for end-to-end quantum custody if classical ECC fails.
              </p>
            </div>
          )}
        </section>

        {/* Step 5 */}
        <section className="space-y-4">
          <h2 className="font-ledger-serif text-[20px] font-semibold text-[var(--ink)]">
            5. Review and deploy
          </h2>
          <div
            className="space-y-1.5 p-4 text-[13px] text-[var(--ink-2)]"
            style={{
              backgroundColor: "var(--paper-raised)",
              border: "1px solid var(--rule)",
            }}
          >
            <div>
              Tx 1: Factory <code className="font-ledger-mono text-[var(--ink)]">deploy</code>{" "}
              (salt bound to your passkey, ML-DSA-{pqTier} key, {dailyLimitXlm}.00 XLM cap, and lifeboat address).
            </div>
            <div>
              Tx 2: Seed vault with{" "}
              <input
                type="text"
                value={seedXlm}
                onChange={(e) => setSeedXlm(e.target.value)}
                aria-label="Initial Testnet XLM seed"
                className="mx-1 inline-block w-20 px-2 py-0.5 font-ledger-mono text-[12px] text-[var(--ink)] tnum"
                style={{
                  backgroundColor: "var(--paper)",
                  border: "1px solid var(--rule-strong)",
                }}
              />{" "}
              Testnet XLM.
            </div>
          </div>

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

          <div className="flex flex-wrap items-center justify-between gap-3 pt-2">
            <a
              href="#/"
              onClick={(e) => {
                e.preventDefault();
                onNavigate("#/");
              }}
              className="text-[14px] text-[var(--ink-2)] underline underline-offset-4 hover:text-[var(--ink)]"
            >
              Back to vault
            </a>

            <button
              type="button"
              disabled={busy}
              onClick={() => void handleSubmit()}
              className="px-6 py-2.5 text-[14px] font-semibold transition hover:opacity-95 disabled:opacity-50"
              style={{
                backgroundColor: "var(--navy)",
                color: "var(--navy-ink)",
                borderRadius: "var(--r-control)",
              }}
            >
              {busy ? "Deploying..." : "Deploy Lifeboat vault"}
            </button>
          </div>
        </section>
      </div>
    </div>
  );
}

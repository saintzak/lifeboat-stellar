import { useEffect, useState } from "react";
import type { DeployStage, VaultAdapter } from "../adapters/VaultAdapter.ts";
import type { ActionLock } from "../domain/actionLock.ts";
import { formatXlmAmount, limitWording, middleTruncate, xlmToStroops } from "../domain/format.ts";
import type { PqTier, SignerMode } from "../domain/types.ts";
import {
  generateRecoverySheetKey,
  normalizeSheetSymbols,
  type DerivedPqKeypair,
} from "../keys/recoverySheet.ts";
import { AddressChip } from "../ui/AddressChip.tsx";
import { RecoverySheetCard } from "../ui/RecoverySheetCard.tsx";
import type { AppRoute } from "../ui/TopNavBar.tsx";

/** Why leaving the screen now would lose something. */
export type NewVaultHold = "deploying" | "unsaved_key" | "unsaved_sheet" | null;

interface NewVaultScreenProps {
  adapter: VaultAdapter;
  /** True while any action runs in this tab, including one started on another page. */
  actionBusy: boolean;
  actionLock: ActionLock;
  onDeployed: (sheetCode: string) => Promise<void>;
  onHoldChange: (hold: NewVaultHold) => void;
  onNavigate: (route: AppRoute) => void;
}

function readLimit(input: string): { text: string; error: string | null } {
  if (!input.trim()) return { text: "no", error: "Enter a passkey limit." };
  try {
    return { text: formatXlmAmount(xlmToStroops(input)), error: null };
  } catch (err) {
    return { text: "no", error: err instanceof Error ? err.message : String(err) };
  }
}

export function NewVaultScreen({
  adapter,
  actionBusy,
  actionLock,
  onDeployed,
  onHoldChange,
  onNavigate,
}: NewVaultScreenProps) {
  const isMock = adapter.modeName === "mock";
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
  const [stage, setStage] = useState<DeployStage | null>(null);

  const [deployedReceipt, setDeployedReceipt] = useState<{
    vaultAddress: string;
    offlineKey: DerivedPqKeypair;
    lifeboatAddress: string;
    generatedLifeboatSecret?: string;
    passkeySaved: boolean;
    seedError?: string;
  } | null>(null);
  const [lifeboatKeySaved, setLifeboatKeySaved] = useState(false);
  const [sheetSaved, setSheetSaved] = useState(false);
  const [showLbSecret, setShowLbSecret] = useState(false);
  const [copiedLbSecret, setCopiedLbSecret] = useState(false);

  let hold: NewVaultHold = null;
  if (!deployedReceipt) {
    if (busy) hold = "deploying";
  } else if (!isMock) {
    if (deployedReceipt.generatedLifeboatSecret && !lifeboatKeySaved) hold = "unsaved_key";
    else if (!sheetSaved) hold = "unsaved_sheet";
  }
  useEffect(() => {
    onHoldChange(hold);
    return () => onHoldChange(null);
  }, [hold, onHoldChange]);

  const handleTierSwitch = (nextTier: PqTier) => {
    setPqTier(nextTier);
    setOfflineKey(generateRecoverySheetKey(nextTier));
    setConfirmGroup4("");
  };

  const sheetVerified =
    skipSheetCheck || normalizeSheetSymbols(confirmGroup4) === groups[3];
  const limit = readLimit(dailyLimitXlm);
  const { name: limitName, per: limitPer } = limitWording(windowSecs);

  const deploySteps: Array<{ stage: DeployStage; label: string }> = [
    {
      stage: "passkey",
      label: passkeyMode === "hardware" ? "Confirm the passkey on your device" : "Create the simulated passkey",
    },
    { stage: "fee_account", label: isMock ? "Set up a simulated fee account" : "Fund a Testnet fee account" },
    ...(lifeboatMode === "auto"
      ? [{ stage: "lifeboat_account" as const, label: "Create the lifeboat account" }]
      : []),
    { stage: "deploy", label: "Deploy the vault contract" },
    { stage: "seed", label: "Send the opening balance" },
  ];
  const activeStep = deploySteps.findIndex((s) => s.stage === stage);

  const handleSubmit = async () => {
    setErrMsg(null);
    setStage(null);
    if (!sheetVerified) {
      setErrMsg("Confirm Group 4 from your printed recovery sheet, or choose Testnet evaluation skip.");
      return;
    }
    if (limit.error) {
      setErrMsg(`Passkey limit: ${limit.error}`);
      return;
    }
    if (lifeboatMode === "custom" && !customLifeboat.trim()) {
      setErrMsg("Paste a valid G... or C... lifeboat address, or choose Testnet auto-create.");
      return;
    }

    setBusy(true);
    try {
      const deployed = await actionLock.run(() =>
        adapter.deployVault({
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
          onProgress: setStage,
        }),
      );
      // Show the one-time key first: refreshing the ledger can be slow and must not delay it.
      setDeployedReceipt({
        vaultAddress: deployed.vaultAddress,
        offlineKey: deployed.offlineKey,
        lifeboatAddress: deployed.lifeboatAddress,
        generatedLifeboatSecret: deployed.generatedLifeboatSecret,
        passkeySaved: deployed.passkeySaved,
        seedError: deployed.seedError,
      });
      await onDeployed(deployed.offlineKey.sheetCode ?? "");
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
            Save or print the recovery sheet below again. This version includes the vault address, which you need to recover on a new device.
          </p>
        </div>

        {!deployedReceipt.passkeySaved && (
          <div
            role="alert"
            className="p-3 text-[13px]"
            style={{
              backgroundColor: "var(--refused-soft)",
              border: "1px solid var(--refused)",
              color: "var(--refused)",
            }}
          >
            This browser blocked saving the passkey, so it stops working here when you close this tab. Keep the recovery sheet below: it is how you regain access.
          </div>
        )}

        {deployedReceipt.seedError && (
          <div
            role="alert"
            className="p-3 text-[13px]"
            style={{
              backgroundColor: "var(--refused-soft)",
              border: "1px solid var(--refused)",
              color: "var(--refused)",
            }}
          >
            The vault is live, but the opening transfer was not confirmed. Check the balance in the vault ledger. If it is empty, send Testnet XLM to the vault contract address below. ({deployedReceipt.seedError})
          </div>
        )}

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
                  {isMock ? "Simulated lifeboat secret key" : "One-time Testnet lifeboat secret key"}
                </div>
                <p className="mt-0.5 text-[12px] text-[var(--ink-2)]">
                  {isMock
                    ? "Preview only. No account was created and it holds no funds. On Testnet, this is the one time you would see this key."
                    : `Save this now. It is shown only once, and without it anything abandon ship sends to ${middleTruncate(deployedReceipt.lifeboatAddress, 6, 6)} is lost.`}
                </p>
                {!isMock && (
                  <p className="mt-1.5 text-[12px] font-medium text-[var(--refused)]">
                    Keep it apart from your phone and recovery sheet. Anyone with this key and either of those can take everything in the vault at once, with no limit or delay.
                  </p>
                )}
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
                    void navigator.clipboard.writeText(deployedReceipt.generatedLifeboatSecret ?? "").then(
                      () => {
                        setCopiedLbSecret(true);
                        setTimeout(() => setCopiedLbSecret(false), 1800);
                      },
                      () => setShowLbSecret(true),
                    );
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
                      "Store this apart from your phone and recovery sheet. With either one, this key can empty the vault.",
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
                    setLifeboatKeySaved(true);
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
              tabIndex={0}
              role="region"
              aria-label="Lifeboat account secret key"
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
            <label className="inline-flex cursor-pointer items-center gap-2 text-[13px] text-[var(--ink)]">
              <input
                type="checkbox"
                checked={lifeboatKeySaved}
                onChange={(e) => setLifeboatKeySaved(e.target.checked)}
              />
              <span>I have saved this key</span>
            </label>
          </div>
        )}

        <RecoverySheetCard
          offlineKey={deployedReceipt.offlineKey}
          vaultAddress={deployedReceipt.vaultAddress}
          onSaved={() => setSheetSaved(true)}
        />
        <label className="inline-flex cursor-pointer items-center gap-2 text-[13px] text-[var(--ink)]">
          <input type="checkbox" checked={sheetSaved} onChange={(e) => setSheetSaved(e.target.checked)} />
          <span>I have saved or printed this recovery sheet</span>
        </label>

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
            1. Name and passkey limit
          </h2>
          <div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
            <div>
              <label htmlFor="vault-label" className="block text-[13px] font-medium text-[var(--ink)]">
                Vault label
              </label>
              <input
                id="vault-label"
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
              <label htmlFor="rolling-window" className="block text-[13px] font-medium text-[var(--ink)]">
                Rolling window
              </label>
              <select
                id="rolling-window"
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
            <div id="daily-limit-label" className="text-[13px] font-medium text-[var(--ink)]">
              {limitName.charAt(0).toUpperCase() + limitName.slice(1)} (XLM / {limitPer})
            </div>
            <div role="group" aria-labelledby="daily-limit-label" className="mt-1.5 flex flex-wrap items-center gap-2">
              {["100", "500", "1000"].map((preset) => (
                <button
                  key={preset}
                  type="button"
                  aria-pressed={dailyLimitXlm === preset}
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
                className="field-shell inline-flex items-center px-3 py-1.5"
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
                  inputMode="decimal"
                  aria-label={`Custom limit in XLM per ${limitPer}`}
                  aria-invalid={limit.error !== null}
                  aria-describedby={limit.error ? "limit-error" : undefined}
                  className="w-20 bg-transparent text-[13px] text-[var(--ink)] outline-none tnum"
                />
                <span className="ml-1.5 text-[12px] text-[var(--ink-2)]">XLM / {limitPer}</span>
              </div>
            </div>
            {limit.error && (
              <p id="limit-error" role="alert" className="mt-1.5 text-[12px] text-[var(--refused)]">
                {limit.error}
              </p>
            )}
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
              aria-pressed={passkeyMode === "virtual"}
              onClick={() => setPasskeyMode("virtual")}
              className="flex flex-col items-start p-4 text-left"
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
                Software secp256r1 key saved in this browser's storage. It sets the UP and UV flags, so you can evaluate without a security key.
              </p>
            </button>

            <button
              type="button"
              aria-pressed={passkeyMode === "hardware"}
              onClick={() => setPasskeyMode("hardware")}
              className="flex flex-col items-start p-4 text-left"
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
                Creates a real resident credential with Face ID, Touch ID, an Android screen lock, Windows Hello on Windows 11 (22H2 or later), or a security key. Needs HTTPS or localhost.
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
                disabled={busy}
                onClick={() => handleTierSwitch(pqTier === 65 ? 44 : 65)}
                className="underline text-[var(--ink-2)] hover:text-[var(--ink)] disabled:cursor-not-allowed disabled:opacity-45"
              >
                Use ML-DSA-{pqTier === 65 ? "44" : "65"}
              </button>
              <span className="text-[var(--rule-strong)]">·</span>
              <button
                type="button"
                disabled={busy}
                onClick={() => {
                  setOfflineKey(generateRecoverySheetKey(pqTier));
                  setConfirmGroup4("");
                }}
                className="underline text-[var(--ink-2)] hover:text-[var(--ink)] disabled:cursor-not-allowed disabled:opacity-45"
              >
                Generate fresh seed
              </button>
            </div>
          </div>

          <RecoverySheetCard offlineKey={offlineKey} copyGroup4 />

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
              aria-pressed={lifeboatMode === "auto"}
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
              aria-pressed={lifeboatMode === "custom"}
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
                aria-label="Lifeboat address"
                placeholder="G... or C..."
                className="w-full px-3 py-2 font-ledger-mono text-[13px] text-[var(--ink)]"
                style={{
                  backgroundColor: "var(--paper-raised)",
                  border: "1px solid var(--rule-strong)",
                  borderRadius: "var(--r-control)",
                }}
              />
            </div>
          )}
          <p className="text-[12px] text-[var(--ink-2)]">
            A G... lifeboat is protected by classical ed25519 only. For a post-quantum exit, use the C... address of another Lifeboat vault.
          </p>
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
              (salt bound to your passkey, ML-DSA-{pqTier} key, {limit.text} limit, and lifeboat address).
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

          {activeStep >= 0 && (
            <ol role="status" className="space-y-1 text-[13px]">
              {deploySteps.map((step, idx) => {
                const done = idx < activeStep;
                const current = idx === activeStep;
                const state = done ? "Done" : !current ? "Waiting" : busy ? "In progress" : "Stopped here";
                return (
                  <li
                    key={step.stage}
                    className="flex items-baseline justify-between gap-3"
                    style={{ color: current ? "var(--ink)" : "var(--ink-2)", fontWeight: current ? 600 : 400 }}
                  >
                    <span>{step.label}</span>
                    <span
                      className="shrink-0"
                      style={{
                        color: done ? "var(--posted)" : current && !busy ? "var(--refused)" : undefined,
                      }}
                    >
                      {state}
                    </span>
                  </li>
                );
              })}
              {busy && (
                <li className="pt-1 text-[12px] text-[var(--ink-2)]">Keep this tab open until the vault is ready.</li>
              )}
            </ol>
          )}

          {errMsg && (
            <div
              role="alert"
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
              disabled={busy || actionBusy}
              onClick={() => void handleSubmit()}
              className="px-6 py-2.5 text-[14px] font-semibold transition hover:opacity-95 disabled:opacity-50"
              style={{
                backgroundColor: "var(--navy)",
                color: "var(--navy-ink)",
                borderRadius: "var(--r-control)",
              }}
            >
              {busy ? "Deploying..." : actionBusy ? "Waiting for the current action..." : "Deploy Lifeboat vault"}
            </button>
          </div>
        </section>
      </div>
    </div>
  );
}

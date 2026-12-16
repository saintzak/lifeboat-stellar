import { CheckCircle, DownloadSimple, Fingerprint, Key, LockKey, X } from "@phosphor-icons/react";
import { Address, Keypair } from "@stellar/stellar-sdk";
import { useState } from "react";
import { buildRecoveryKitJson, generatePqKeypair, type PqKeypair } from "../lib/crypto/pq.ts";
import {
  createHardwarePasskey,
  createVirtualPasskey,
  hexToBytes,
  type PasskeyIdentity,
} from "../lib/crypto/webauthn.ts";
import {
  createRpcServer,
  deployVaultViaFactory,
  ensureFundedTestnetKeypair,
  nativeXlmSacId,
  submitStandardInvocation,
} from "../lib/soroban/lifeboatClient.ts";
import { encodeI128, xlmToStroops } from "../lib/soroban/scval.ts";
import type { InteractiveVaultSession, SessionReceipt } from "../types/vault.ts";

interface VaultWizardModalProps {
  open: boolean;
  factoryId: string;
  feePayer: Keypair;
  onClose: () => void;
  onDeployed: (session: InteractiveVaultSession, receipts: SessionReceipt[]) => void;
}

export function VaultWizardModal({
  open,
  factoryId,
  feePayer,
  onClose,
  onDeployed,
}: VaultWizardModalProps) {
  const [passkeyMode, setPasskeyMode] = useState<"virtual" | "hardware">("virtual");
  const [dailyLimitXlm, setDailyLimitXlm] = useState("100");
  const [recoveryDelaySecs, setRecoveryDelaySecs] = useState("45");
  const [cooldownSecs, setCooldownSecs] = useState("120");
  const [pqPreview, setPqPreview] = useState<PqKeypair>(() => generatePqKeypair(65));
  const [busyStep, setBusyStep] = useState<string | null>(null);
  const [errMsg, setErrMsg] = useState<string | null>(null);

  if (!open) return null;

  const handleRegeneratePq = () => {
    setPqPreview(generatePqKeypair(65));
  };

  const handleDownloadKit = (vaultAddr = "PENDING_DEPLOYMENT") => {
    const json = buildRecoveryKitJson(vaultAddr, pqPreview);
    const blob = new Blob([json], { type: "application/json" });
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url;
    a.download = `lifeboat-pq-kit-${pqPreview.sha256Hex.slice(0, 8)}.json`;
    a.click();
    URL.revokeObjectURL(url);
  };

  const handleDeploy = async () => {
    setErrMsg(null);
    try {
      const dailyStroops = xlmToStroops(dailyLimitXlm);
      const delayNum = Number.parseInt(recoveryDelaySecs, 10);
      const cooldownNum = Number.parseInt(cooldownSecs, 10);
      if (!Number.isFinite(delayNum) || delayNum < 10) {
        throw new Error("Recovery delay must be at least 10 seconds.");
      }
      if (!Number.isFinite(cooldownNum) || cooldownNum < 10) {
        throw new Error("Guardian cooldown must be at least 10 seconds.");
      }

      setBusyStep("Creating P-256 passkey credential...");
      const passkey: PasskeyIdentity =
        passkeyMode === "hardware"
          ? await createHardwarePasskey("Lifeboat Treasury Vault")
          : createVirtualPasskey("Interactive Virtual P-256 Key");

      const server = createRpcServer();
      setBusyStep("Funding browser fee-payer account via Friendbot...");
      await ensureFundedTestnetKeypair(feePayer, server);

      const salt32 = crypto.getRandomValues(new Uint8Array(32));
      setBusyStep("Deploying LifeboatAccount on Stellar Testnet via factory...");
      const { vaultAddress, receipt: deployTx } = await deployVaultViaFactory({
        server,
        feePayer,
        factoryId,
        salt32,
        passkeyPubkey65: hexToBytes(passkey.pubkeyHex),
        passkeyCredId: hexToBytes(passkey.credIdHex),
        pqTier: 65,
        pqPublicKey: pqPreview.publicKey,
        dailyLimitStroops: dailyStroops,
        windowSecs: 86_400,
        recoveryDelaySecs: delayNum,
        guardianCooldownSecs: cooldownNum,
      });

      setBusyStep("Funding new vault with 1,000 Testnet XLM...");
      const fundTx = await submitStandardInvocation({
        server,
        feePayer,
        contractId: nativeXlmSacId(),
        method: "transfer",
        args: [
          Address.fromString(feePayer.publicKey()).toScVal(),
          Address.fromString(vaultAddress).toScVal(),
          encodeI128(xlmToStroops(1000)),
        ],
      });

      const nowIso = new Date().toISOString();
      const receipts: SessionReceipt[] = [
        {
          id: deployTx.hash,
          timestamp: nowIso,
          title: `Deploy Vault ${vaultAddress.slice(0, 6)}...`,
          actionKind: "deploy",
          status: "SUCCESS",
          tierLabel: "Factory Deployment",
          sigBytesLabel: "secp256r1 (65 B) + ML-DSA-65 (1,952 B)",
          txHash: deployTx.hash,
          ledger: deployTx.ledger,
          explorerUrl: deployTx.explorerUrl,
          detail: `${dailyLimitXlm} XLM/24h passkey cap · ${delayNum}s recovery delay`,
        },
        {
          id: fundTx.hash,
          timestamp: nowIso,
          title: "Fund Vault (1,000 XLM)",
          actionKind: "deploy",
          status: "SUCCESS",
          tierLabel: "Native SAC",
          sigBytesLabel: "Ed25519 Fee-Payer",
          txHash: fundTx.hash,
          ledger: fundTx.ledger,
          explorerUrl: fundTx.explorerUrl,
          detail: "Seeded test vault from Friendbot fee-payer",
        },
      ];

      onDeployed(
        {
          vaultAddress,
          passkey,
          pq: pqPreview,
          recoveryDelaySecs: delayNum,
          guardianCooldownSecs: cooldownNum,
          dailyLimitXlm,
          createdTxHash: deployTx.hash,
        },
        receipts,
      );
    } catch (err) {
      setErrMsg(err instanceof Error ? err.message : String(err));
    } finally {
      setBusyStep(null);
    }
  };

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-zinc-950/80 p-4 backdrop-blur-sm">
      <div className="w-full max-w-xl rounded-lg border border-zinc-800 bg-zinc-900 shadow-2xl">
        <div className="flex items-center justify-between border-b border-zinc-800 px-5 py-4">
          <div className="flex items-center gap-2.5">
            <LockKey size={18} className="text-emerald-400" weight="bold" />
            <h2 className="text-sm font-semibold text-zinc-100">
              Create test vault (passkey + ML-DSA-65)
            </h2>
          </div>
          <button
            type="button"
            onClick={onClose}
            disabled={busyStep !== null}
            className="rounded p-1 text-zinc-400 transition hover:bg-zinc-800 hover:text-zinc-200 disabled:opacity-40"
            aria-label="Close modal"
          >
            <X size={16} />
          </button>
        </div>

        <div className="space-y-5 p-5">
          <div>
            <label className="block text-xs font-medium text-zinc-300">
              1. Passkey (secp256r1)
            </label>
            <div className="mt-2 grid grid-cols-1 gap-2.5 sm:grid-cols-2">
              <button
                type="button"
                onClick={() => setPasskeyMode("virtual")}
                className={`rounded-md border p-3 text-left transition ${
                  passkeyMode === "virtual"
                    ? "border-emerald-500/60 bg-emerald-500/10"
                    : "border-zinc-800 bg-zinc-950 hover:border-zinc-700"
                }`}
              >
                <div className="flex items-center justify-between">
                  <span className="text-xs font-semibold text-zinc-100">Virtual P-256 Passkey</span>
                  {passkeyMode === "virtual" && (
                    <CheckCircle size={15} className="text-emerald-400" weight="fill" />
                  )}
                </div>
                <p className="mt-1 text-xs leading-relaxed text-zinc-400">
                  1-click simulated authenticator; verifies real on-chain{" "}
                  <code className="text-zinc-300">secp256r1</code> signatures.
                </p>
              </button>

              <button
                type="button"
                onClick={() => setPasskeyMode("hardware")}
                className={`rounded-md border p-3 text-left transition ${
                  passkeyMode === "hardware"
                    ? "border-emerald-500/60 bg-emerald-500/10"
                    : "border-zinc-800 bg-zinc-950 hover:border-zinc-700"
                }`}
              >
                <div className="flex items-center justify-between">
                  <span className="flex items-center gap-1.5 text-xs font-semibold text-zinc-100">
                    <Fingerprint size={14} className="text-emerald-400" />
                    Hardware WebAuthn
                  </span>
                  {passkeyMode === "hardware" && (
                    <CheckCircle size={15} className="text-emerald-400" weight="fill" />
                  )}
                </div>
                <p className="mt-1 text-xs leading-relaxed text-zinc-400">
                  Windows Hello, Touch ID, YubiKey, or Chrome DevTools virtual authenticator.
                </p>
              </button>
            </div>
          </div>

          <div>
            <div className="flex flex-wrap items-center justify-between gap-2">
              <label className="text-xs font-medium text-zinc-300">2. Limits</label>
              <span className="text-xs text-zinc-400">
                Short for the demo. Production default: 72 h.
              </span>
            </div>
            <div className="mt-2 grid grid-cols-1 gap-3 sm:grid-cols-3">
              <div>
                <label className="block text-xs text-zinc-400">24h Passkey Cap (XLM)</label>
                <input
                  type="number"
                  min="1"
                  value={dailyLimitXlm}
                  onChange={(e) => setDailyLimitXlm(e.target.value)}
                  className="mt-1 w-full rounded-md border border-zinc-800 bg-zinc-950 px-3 py-2 font-mono text-xs text-zinc-100 outline-none focus:border-emerald-500"
                />
              </div>
              <div>
                <label className="block text-xs text-zinc-400">Recovery Delay (sec)</label>
                <input
                  type="number"
                  min="10"
                  value={recoveryDelaySecs}
                  onChange={(e) => setRecoveryDelaySecs(e.target.value)}
                  className="mt-1 w-full rounded-md border border-zinc-800 bg-zinc-950 px-3 py-2 font-mono text-xs text-zinc-100 outline-none focus:border-emerald-500"
                />
              </div>
              <div>
                <label className="block text-xs text-zinc-400">Cancel Cooldown (sec)</label>
                <input
                  type="number"
                  min="10"
                  value={cooldownSecs}
                  onChange={(e) => setCooldownSecs(e.target.value)}
                  className="mt-1 w-full rounded-md border border-zinc-800 bg-zinc-950 px-3 py-2 font-mono text-xs text-zinc-100 outline-none focus:border-emerald-500"
                />
              </div>
            </div>
          </div>

          <div className="rounded-md border border-zinc-800 bg-zinc-950 p-3.5">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div className="flex items-center gap-2 text-xs font-medium text-zinc-200">
                <Key size={15} className="text-orange-400" />
                <span>3. Quantum recovery key (ML-DSA-65 · 1,952 B pubkey)</span>
              </div>
              <div className="flex items-center gap-2">
                <button
                  type="button"
                  onClick={handleRegeneratePq}
                  className="rounded border border-zinc-800 px-2 py-1 text-xs text-zinc-300 hover:border-zinc-700"
                >
                  Regenerate key
                </button>
                <button
                  type="button"
                  onClick={() => handleDownloadKit()}
                  className="inline-flex items-center gap-1 rounded border border-orange-500/40 bg-orange-500/10 px-2 py-1 text-xs font-medium text-orange-300 hover:bg-orange-500/20"
                >
                  <DownloadSimple size={12} />
                  <span>Download recovery key</span>
                </button>
              </div>
            </div>
            <div className="mt-2 truncate font-mono text-xs text-zinc-400">
              SHA-256: {pqPreview.sha256Hex}
            </div>
          </div>

          {errMsg && (
            <div className="rounded-md border border-rose-500/40 bg-rose-500/10 px-3 py-2.5 text-xs text-rose-200">
              {errMsg}
            </div>
          )}

          {busyStep && (
            <div className="rounded-md border border-emerald-500/30 bg-emerald-500/10 px-3 py-2.5 text-xs text-emerald-200">
              {busyStep}
            </div>
          )}

          <div className="flex items-center justify-end gap-2.5 border-t border-zinc-800 pt-4">
            <button
              type="button"
              onClick={onClose}
              disabled={busyStep !== null}
              className="rounded-md border border-zinc-700 px-3.5 py-2 text-xs font-medium text-zinc-300 transition hover:bg-zinc-800 disabled:opacity-40"
            >
              Cancel
            </button>
            <button
              type="button"
              onClick={() => void handleDeploy()}
              disabled={busyStep !== null}
              className="rounded-md bg-emerald-500 px-4 py-2 text-xs font-semibold text-zinc-950 transition hover:bg-emerald-400 active:scale-[0.98] disabled:opacity-50"
            >
              {busyStep ? "Deploying on Testnet..." : "Create test vault"}
            </button>
          </div>
        </div>
      </div>
    </div>
  );
}

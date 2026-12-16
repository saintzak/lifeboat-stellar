import {
  CaretDown,
  CaretRight,
  DownloadSimple,
  ShieldCheck,
  ShieldWarning,
  UploadSimple,
} from "@phosphor-icons/react";
import { Keypair } from "@stellar/stellar-sdk";
import { useEffect, useState, type ChangeEvent } from "react";
import { buildRecoveryKitJson, parseRecoveryKitJson } from "../lib/crypto/pq.ts";
import {
  createHardwarePasskey,
  createVirtualPasskey,
  hexToBytes,
  type PasskeyIdentity,
} from "../lib/crypto/webauthn.ts";
import {
  createRpcServer,
  ensureFundedTestnetKeypair,
  invokeWithLifeboatAuth,
} from "../lib/soroban/lifeboatClient.ts";
import { encodePasskeySigner, type AccountStatusView } from "../lib/soroban/scval.ts";
import type { InteractiveVaultSession, SessionReceipt } from "../types/vault.ts";

interface RecoveryConsoleProps {
  session: InteractiveVaultSession | null;
  status: AccountStatusView | null;
  feePayer: Keypair;
  nowSec: number;
  openSignal?: number;
  onPendingReplacement: (pk: PasskeyIdentity | null) => void;
  onReceipt: (receipt: SessionReceipt) => void;
  onRefresh: () => Promise<void>;
}

export function RecoveryConsole({
  session,
  status,
  feePayer,
  nowSec,
  openSignal,
  onPendingReplacement,
  onReceipt,
  onRefresh,
}: RecoveryConsoleProps) {
  const [expanded, setExpanded] = useState(false);
  const [importedPqSecretHex, setImportedPqSecretHex] = useState<string | null>(null);
  const [importedLabel, setImportedLabel] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState<{ kind: "ok" | "err"; text: string } | null>(null);

  useEffect(() => {
    if (openSignal && openSignal > 0) {
      setExpanded(true);
    }
  }, [openSignal]);

  const pending = status?.pendingRecovery ?? null;
  const cooldownSecsLeft = Math.max(0, (status?.recoveryCooldownUntil ?? 0) - nowSec);
  const activePqSecretHex = importedPqSecretHex ?? session?.pq.secretKeyHex ?? null;

  const handleDownloadActiveKit = () => {
    if (!session) return;
    const json = buildRecoveryKitJson(session.vaultAddress, session.pq);
    const blob = new Blob([json], { type: "application/json" });
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url;
    a.download = `lifeboat-recovery-${session.vaultAddress.slice(0, 8)}.json`;
    a.click();
    URL.revokeObjectURL(url);
  };

  const handleUploadKit = async (e: ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    if (!file) return;
    try {
      const text = await file.text();
      const kit = parseRecoveryKitJson(text);
      setImportedPqSecretHex(kit.secretKeyHex);
      setImportedLabel(`Loaded ML-DSA-${kit.tier} (${kit.sha256Hex.slice(0, 8)}...)`);
      setNotice(null);
    } catch (err) {
      setNotice({ kind: "err", text: err instanceof Error ? err.message : String(err) });
    }
  };

  const handleInitiate = async (mode: "virtual" | "hardware") => {
    if (!session || !activePqSecretHex) return;
    setNotice(null);
    setBusy(true);
    try {
      const replacement =
        mode === "hardware"
          ? await createHardwarePasskey("Replacement Passkey")
          : createVirtualPasskey("Replacement Virtual P-256 Passkey");

      const server = createRpcServer();
      await ensureFundedTestnetKeypair(feePayer, server);

      const receipt = await invokeWithLifeboatAuth({
        server,
        feePayer,
        contractId: session.vaultAddress,
        method: "initiate_recovery",
        args: [
          encodePasskeySigner(
            hexToBytes(replacement.pubkeyHex),
            hexToBytes(replacement.credIdHex),
          ),
        ],
        authConfig: {
          vaultAddress: session.vaultAddress,
          mode: "pq_only",
          pqSecretKeyHex: activePqSecretHex,
          pqTier: 65,
        },
      });

      onPendingReplacement(replacement);
      onReceipt({
        id: receipt.hash,
        timestamp: new Date().toISOString(),
        title: "Initiate Quantum Recovery",
        actionKind: "recovery_init",
        status: "SUCCESS",
        tierLabel: "PQ Recovery Only",
        sigBytesLabel: "ML-DSA-65 (3,309 B)",
        txHash: receipt.hash,
        ledger: receipt.ledger,
        explorerUrl: receipt.explorerUrl,
        detail: `Started ${session.recoveryDelaySecs}s timelock for new passkey`,
      });
      await onRefresh();
      setNotice({
        kind: "ok",
        text: `Recovery countdown started (${session.recoveryDelaySecs}s timelock). Use the top banner to cancel or finalize.`,
      });
    } catch (err) {
      setNotice({ kind: "err", text: err instanceof Error ? err.message : String(err) });
    } finally {
      setBusy(false);
    }
  };

  return (
    <div id="recovery-console" className="flex flex-col rounded-lg border border-zinc-800 bg-zinc-900 p-5">
      <div className="flex flex-wrap items-start justify-between gap-2">
        <div>
          <h2 className="text-sm font-semibold text-zinc-100">Time-Locked Quantum Recovery</h2>
          <p className="mt-0.5 text-xs text-zinc-400">
            Replace a lost passkey via <code className="text-zinc-300">ML-DSA-65</code>, with stolen-backup cancellation defense.
          </p>
        </div>

        {session && (
          <button
            type="button"
            onClick={handleDownloadActiveKit}
            className="inline-flex items-center gap-1.5 rounded-md border border-zinc-700 bg-zinc-950 px-2.5 py-1.5 text-xs font-medium text-zinc-200 transition hover:border-zinc-600"
          >
            <DownloadSimple size={14} className="text-orange-400" />
            <span>Download recovery key</span>
          </button>
        )}
      </div>

      <div className="mt-4 grid grid-cols-1 gap-3 sm:grid-cols-2">
        <div className="rounded-md border border-zinc-800 bg-zinc-950 p-3.5">
          <div className="flex items-center gap-2 text-xs font-semibold text-zinc-200">
            <ShieldWarning size={15} className="text-orange-400" />
            <span>Lost Device Flow</span>
          </div>
          <p className="mt-1.5 text-[13px] leading-relaxed text-zinc-400">
            ML-DSA-65 starts a {status?.recoveryDelaySecs ?? 90}s countdown to swap to a replacement passkey.
          </p>
        </div>

        <div className="rounded-md border border-zinc-800 bg-zinc-950 p-3.5">
          <div className="flex items-center gap-2 text-xs font-semibold text-zinc-200">
            <ShieldCheck size={15} className="text-emerald-400" />
            <span>Stolen Backup Defense</span>
          </div>
          <p className="mt-1.5 text-[13px] leading-relaxed text-zinc-400">
            Active passkey cancels anytime and locks recovery for{" "}
            {status?.guardianCooldownSecs ?? 300}s
            {cooldownSecsLeft > 0 ? ` (${cooldownSecsLeft}s left).` : "."}
          </p>
        </div>
      </div>

      <div className="mt-3 rounded-md border border-zinc-800 bg-zinc-950/70 px-3.5 py-2.5 text-xs text-zinc-300">
        <div>
          1. Quantum key initiates → 2. {status?.recoveryDelaySecs ?? 90}s wait → 3. Anyone finalizes
        </div>
        <div className="mt-1 text-zinc-400">
          Cancel path: active passkey aborts anytime → {status?.guardianCooldownSecs ?? 300}s lock
        </div>
      </div>

      <div className="mt-4 flex-1">
        <button
          type="button"
          onClick={() => setExpanded((v) => !v)}
          className="inline-flex items-center gap-2 rounded-md border border-zinc-800 bg-zinc-950 px-3 py-2 text-xs font-medium text-zinc-200 transition hover:border-zinc-700"
        >
          {expanded ? <CaretDown size={14} /> : <CaretRight size={14} />}
          <span>Lost your passkey? Simulate recovery</span>
        </button>

        {expanded && (
          <div className="mt-3 space-y-3 rounded-md border border-zinc-800 bg-zinc-950 p-4">
            {session ? (
              <>
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <span className="text-xs text-zinc-300">
                    Signs <code className="text-zinc-200">initiate_recovery</code> with your ML-DSA-65 key alone.
                  </span>
                  <label className="inline-flex cursor-pointer items-center gap-1.5 rounded border border-zinc-800 bg-zinc-900 px-2.5 py-1 text-xs text-zinc-300 hover:border-zinc-700">
                    <UploadSimple size={13} />
                    <span>{importedLabel ?? "Load recovery key"}</span>
                    <input type="file" accept=".json" onChange={handleUploadKit} className="hidden" />
                  </label>
                </div>

                {notice && (
                  <div
                    className={`rounded-md border px-3 py-2 text-xs ${
                      notice.kind === "ok"
                        ? "border-emerald-500/40 bg-emerald-500/10 text-emerald-200"
                        : "border-rose-500/40 bg-rose-500/10 text-rose-200"
                    }`}
                  >
                    {notice.text}
                  </div>
                )}

                <div className="flex flex-wrap items-center gap-2.5">
                  <button
                    type="button"
                    onClick={() => void handleInitiate("virtual")}
                    disabled={busy || pending !== null || cooldownSecsLeft > 0}
                    className="inline-flex h-10 items-center justify-center rounded-md border border-orange-500/50 bg-transparent px-4 text-xs font-semibold text-orange-300 transition hover:bg-orange-500/10 disabled:opacity-45"
                  >
                    {busy
                      ? "Submitting ML-DSA-65 TX..."
                      : cooldownSecsLeft > 0
                        ? `Cooldown Active (${cooldownSecsLeft}s)`
                        : "Initiate Recovery (ML-DSA-65 Only)"}
                  </button>
                  <button
                    type="button"
                    onClick={() => void handleInitiate("hardware")}
                    disabled={busy || pending !== null || cooldownSecsLeft > 0}
                    className="inline-flex h-10 items-center justify-center rounded-md border border-zinc-700 px-3.5 text-xs font-medium text-zinc-200 transition hover:bg-zinc-800 disabled:opacity-45"
                  >
                    Rotate to Hardware Passkey
                  </button>
                </div>
              </>
            ) : (
              <p className="text-xs text-zinc-400">
                You are viewing the read-only demo vault. Click &quot;Create test vault&quot; to test live ML-DSA-65 passkey recovery on Testnet.
              </p>
            )}
          </div>
        )}
      </div>
    </div>
  );
}

import { ClockCountdown, DownloadSimple } from "@phosphor-icons/react";
import { Keypair } from "@stellar/stellar-sdk";
import { useCallback, useEffect, useRef, useState } from "react";
import { HeaderBar } from "./components/HeaderBar.tsx";
import { middleTruncate } from "./components/IdChip.tsx";
import { IntroAndPath } from "./components/IntroAndPath.tsx";
import { ProofLedger } from "./components/ProofLedger.tsx";
import { RecoveryConsole } from "./components/RecoveryConsole.tsx";
import { TransferConsole } from "./components/TransferConsole.tsx";
import { VaultOverview } from "./components/VaultOverview.tsx";
import { VaultWizardModal } from "./components/VaultWizardModal.tsx";
import proofsManifest from "./deployments/testnet-proofs.json";
import { buildRecoveryKitJson } from "./lib/crypto/pq.ts";
import type { PasskeyIdentity } from "./lib/crypto/webauthn.ts";
import {
  createRpcServer,
  ensureFundedTestnetKeypair,
  getLatestLedgerInfo,
  getVaultStatus,
  getXlmBalanceStroops,
  invokeWithLifeboatAuth,
  submitStandardInvocation,
} from "./lib/soroban/lifeboatClient.ts";
import { formatXlm, type AccountStatusView } from "./lib/soroban/scval.ts";
import type {
  InteractiveVaultSession,
  PreVerifiedProofItem,
  SessionReceipt,
} from "./types/vault.ts";

const FEE_PAYER_STORAGE_KEY = "lifeboat.testnet.feepayer.v1";

function loadOrCreateBrowserFeePayer(): Keypair {
  try {
    const saved = localStorage.getItem(FEE_PAYER_STORAGE_KEY);
    if (saved) {
      return Keypair.fromSecret(saved);
    }
    const kp = Keypair.random();
    localStorage.setItem(FEE_PAYER_STORAGE_KEY, kp.secret());
    return kp;
  } catch {
    return Keypair.random();
  }
}

export function App() {
  const [feePayer] = useState<Keypair>(() => loadOrCreateBrowserFeePayer());
  const [feePayerBalanceXlm, setFeePayerBalanceXlm] = useState<string | null>(null);
  const [latestLedger, setLatestLedger] = useState<number | null>(null);
  const [nowSec, setNowSec] = useState(() => Math.floor(Date.now() / 1000));

  const [activeMode, setActiveMode] = useState<"showcase" | "interactive">("showcase");
  const [interactiveSession, setInteractiveSession] =
    useState<InteractiveVaultSession | null>(null);
  const [pendingReplacement, setPendingReplacement] = useState<PasskeyIdentity | null>(null);
  const [kitDownloadedForVault, setKitDownloadedForVault] = useState(false);

  const [wizardOpen, setWizardOpen] = useState(false);
  const [presetSignal, setPresetSignal] = useState<{
    kind: "transfer" | "approve";
    amount: string;
    nonce: number;
  } | null>(null);
  const [recoveryOpenSignal, setRecoveryOpenSignal] = useState(0);

  const reqId = useRef(0);
  const [balanceStroops, setBalanceStroops] = useState<bigint | null>(null);
  const [vaultStatus, setVaultStatus] = useState<AccountStatusView | null>(null);
  const [statusVaultAddress, setStatusVaultAddress] = useState<string | null>(null);
  const [loadingVault, setLoadingVault] = useState(true);
  const [vaultError, setVaultError] = useState<string | null>(null);
  const [bannerBusy, setBannerBusy] = useState(false);
  const [sessionReceipts, setSessionReceipts] = useState<SessionReceipt[]>([]);

  useEffect(() => {
    const id = setInterval(() => setNowSec(Math.floor(Date.now() / 1000)), 1000);
    return () => clearInterval(id);
  }, []);

  const activeVaultAddress =
    activeMode === "interactive" && interactiveSession
      ? interactiveSession.vaultAddress
      : proofsManifest.showcasePrimaryVault.address;

  const refreshChainState = useCallback(async () => {
    const targetVault = activeVaultAddress;
    const id = ++reqId.current;
    setLoadingVault(true);
    setVaultError(null);
    const server = createRpcServer();
    try {
      const [ledger, bal, st] = await Promise.all([
        getLatestLedgerInfo(server),
        getXlmBalanceStroops(targetVault, server),
        getVaultStatus(targetVault, server),
      ]);
      if (id !== reqId.current) return;
      setLatestLedger(ledger.sequence);
      setBalanceStroops(bal);
      setVaultStatus(st);
      setStatusVaultAddress(targetVault);
    } catch (err) {
      if (id !== reqId.current) return;
      setVaultError(err instanceof Error ? err.message : String(err));
    } finally {
      if (id === reqId.current) {
        setLoadingVault(false);
      }
    }
  }, [activeVaultAddress]);

  useEffect(() => {
    setBalanceStroops(null);
    setVaultStatus(null);
    setStatusVaultAddress(null);
    setVaultError(null);
    setLoadingVault(true);
    void refreshChainState();
  }, [refreshChainState]);

  useEffect(() => {
    const server = createRpcServer();
    let cancelled = false;
    void (async () => {
      try {
        await ensureFundedTestnetKeypair(feePayer, server);
        const bal = await getXlmBalanceStroops(feePayer.publicKey(), server);
        if (!cancelled) {
          setFeePayerBalanceXlm(formatXlm(bal));
        }
      } catch {
        // Non-blocking background fee-payer warmup
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [feePayer]);

  const handleSelectMode = useCallback(
    (mode: "showcase" | "interactive") => {
      if (mode === activeMode) return;
      setBalanceStroops(null);
      setVaultStatus(null);
      setStatusVaultAddress(null);
      setVaultError(null);
      setLoadingVault(true);
      setActiveMode(mode);
    },
    [activeMode],
  );

  const handleVaultDeployed = (
    newSession: InteractiveVaultSession,
    receipts: SessionReceipt[],
  ) => {
    setBalanceStroops(null);
    setVaultStatus(null);
    setStatusVaultAddress(null);
    setVaultError(null);
    setLoadingVault(true);
    setInteractiveSession(newSession);
    setActiveMode("interactive");
    setWizardOpen(false);
    setKitDownloadedForVault(false);
    setSessionReceipts((prev) => [...receipts, ...prev]);
    void getXlmBalanceStroops(feePayer.publicKey(), createRpcServer())
      .then((b) => setFeePayerBalanceXlm(formatXlm(b)))
      .catch(() => undefined);
  };

  const handleDownloadPostDeployKit = () => {
    if (!interactiveSession) return;
    const json = buildRecoveryKitJson(interactiveSession.vaultAddress, interactiveSession.pq);
    const blob = new Blob([json], { type: "application/json" });
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url;
    a.download = `lifeboat-recovery-${interactiveSession.vaultAddress.slice(0, 8)}.json`;
    a.click();
    URL.revokeObjectURL(url);
    setKitDownloadedForVault(true);
  };

  const handleBannerCancel = async () => {
    if (!interactiveSession) return;
    setBannerBusy(true);
    try {
      const server = createRpcServer();
      await ensureFundedTestnetKeypair(feePayer, server);
      const receipt = await invokeWithLifeboatAuth({
        server,
        feePayer,
        contractId: interactiveSession.vaultAddress,
        method: "cancel_recovery",
        args: [],
        authConfig: {
          vaultAddress: interactiveSession.vaultAddress,
          mode: "passkey_only",
          passkey: interactiveSession.passkey,
        },
      });
      setPendingReplacement(null);
      setSessionReceipts((prev) => [
        {
          id: receipt.hash,
          timestamp: new Date().toISOString(),
          title: "Cancel Recovery + Arm Cooldown",
          actionKind: "recovery_cancel",
          status: "SUCCESS",
          tierLabel: "Passkey Defense",
          sigBytesLabel: "secp256r1 (64 B)",
          txHash: receipt.hash,
          ledger: receipt.ledger,
          explorerUrl: receipt.explorerUrl,
          detail: `Cancelled pending swap and armed ${interactiveSession.guardianCooldownSecs}s cooldown`,
        },
        ...prev,
      ]);
      await refreshChainState();
    } finally {
      setBannerBusy(false);
    }
  };

  const handleBannerFinalize = async () => {
    if (!interactiveSession) return;
    setBannerBusy(true);
    try {
      const server = createRpcServer();
      await ensureFundedTestnetKeypair(feePayer, server);
      const receipt = await submitStandardInvocation({
        server,
        feePayer,
        contractId: interactiveSession.vaultAddress,
        method: "finalize_recovery",
        args: [],
      });
      if (pendingReplacement) {
        setInteractiveSession((prev) =>
          prev ? { ...prev, passkey: pendingReplacement } : null,
        );
      }
      setPendingReplacement(null);
      setSessionReceipts((prev) => [
        {
          id: receipt.hash,
          timestamp: new Date().toISOString(),
          title: "Finalize Passkey Rotation",
          actionKind: "recovery_finalize",
          status: "SUCCESS",
          tierLabel: "Permissionless Finalize",
          sigBytesLabel: "Timelock Cleared",
          txHash: receipt.hash,
          ledger: receipt.ledger,
          explorerUrl: receipt.explorerUrl,
          detail: "Primary passkey rotated after timelock expiry",
        },
        ...prev,
      ]);
      await refreshChainState();
    } finally {
      setBannerBusy(false);
    }
  };

  const matchingStatus = statusVaultAddress === activeVaultAddress ? vaultStatus : null;
  const matchingBalance = statusVaultAddress === activeVaultAddress ? balanceStroops : null;
  const pendingRecovery = matchingStatus?.pendingRecovery ?? null;
  const recoverySecsLeft = pendingRecovery
    ? Math.max(0, pendingRecovery.etaTimestamp - nowSec)
    : 0;

  return (
    <div className="min-h-[100dvh] bg-zinc-950 text-zinc-100">
      <HeaderBar
        latestLedger={latestLedger}
        feePayerPublicKey={feePayer.publicKey()}
        feePayerBalanceXlm={feePayerBalanceXlm}
        activeMode={activeMode}
        hasInteractiveVault={interactiveSession !== null}
        onSelectMode={handleSelectMode}
        onOpenWizard={() => setWizardOpen(true)}
      />

      <main className="mx-auto max-w-7xl space-y-5 px-4 py-6 sm:px-6">
        {pendingRecovery && (
          <div className="rounded-lg border border-orange-500/50 bg-orange-500/15 p-4">
            <div className="flex flex-wrap items-center justify-between gap-3">
              <div className="flex min-w-0 items-start gap-3">
                <ClockCountdown size={22} className="mt-0.5 shrink-0 text-orange-400" weight="bold" />
                <div className="min-w-0">
                  <div className="text-base font-semibold text-orange-100">
                    Recovery started from your quantum key ·{" "}
                    <span className="font-mono">
                      {recoverySecsLeft > 0 ? `Activates in ${recoverySecsLeft}s` : "Ready to finalize"}
                    </span>
                  </div>
                  <p className="mt-0.5 truncate text-xs text-orange-200/80">
                    Proposed replacement passkey:{" "}
                    <code className="font-mono">{pendingRecovery.newPasskeyPubkeyHex.slice(0, 22)}...</code>
                  </p>
                </div>
              </div>

              {activeMode === "interactive" && interactiveSession && (
                <div className="flex flex-wrap items-center gap-2">
                  <button
                    type="button"
                    onClick={() => void handleBannerCancel()}
                    disabled={bannerBusy}
                    className="rounded-md bg-rose-500 px-3.5 py-2 text-xs font-semibold text-zinc-950 transition hover:bg-rose-400 disabled:opacity-50"
                  >
                    Cancel: this wasn&apos;t me
                  </button>
                  <button
                    type="button"
                    onClick={() => void handleBannerFinalize()}
                    disabled={bannerBusy || recoverySecsLeft > 0}
                    className="rounded-md bg-emerald-500 px-3.5 py-2 text-xs font-semibold text-zinc-950 transition hover:bg-emerald-400 disabled:opacity-40"
                  >
                    {recoverySecsLeft > 0 ? `Wait ${recoverySecsLeft}s` : "Finalize Recovery"}
                  </button>
                </div>
              )}
            </div>
          </div>
        )}

        {activeMode === "interactive" && interactiveSession && !kitDownloadedForVault && !pendingRecovery && (
          <div className="flex flex-wrap items-center justify-between gap-3 rounded-lg border border-zinc-700 bg-zinc-900 px-4 py-3 text-xs text-zinc-200">
            <span>
              Save your recovery key for{" "}
              <code className="font-mono text-zinc-100">
                {middleTruncate(interactiveSession.vaultAddress, 6, 4)}
              </code>
              . You&apos;ll need it if you lose this passkey.
            </span>
            <button
              type="button"
              onClick={handleDownloadPostDeployKit}
              className="inline-flex items-center gap-1.5 rounded-md border border-orange-500/50 bg-orange-500/10 px-3 py-1.5 font-semibold text-orange-200 transition hover:bg-orange-500/20"
            >
              <DownloadSimple size={14} />
              <span>Download recovery key</span>
            </button>
          </div>
        )}

        <IntroAndPath
          hasInteractiveVault={interactiveSession !== null}
          isRecoveryPending={pendingRecovery !== null && activeMode === "interactive"}
          sessionReceipts={sessionReceipts}
          onCreateVault={() => setWizardOpen(true)}
          onSelectTransferPreset={(preset) => {
            setPresetSignal({
              kind: "transfer",
              amount: preset === "small" ? "35" : "250",
              nonce: Date.now(),
            });
            document.getElementById("transfer-console")?.scrollIntoView({ behavior: "smooth" });
          }}
          onOpenRecovery={() => {
            setRecoveryOpenSignal(Date.now());
            document.getElementById("recovery-console")?.scrollIntoView({ behavior: "smooth" });
          }}
        />

        <VaultOverview
          vaultAddress={activeVaultAddress}
          isShowcase={activeMode === "showcase"}
          balanceStroops={matchingBalance}
          status={matchingStatus}
          loading={loadingVault}
          error={vaultError}
          nowSec={nowSec}
          onRefresh={() => void refreshChainState()}
        />

        <div className="grid grid-cols-1 gap-4 lg:grid-cols-2">
          <TransferConsole
            session={activeMode === "interactive" ? interactiveSession : null}
            status={matchingStatus}
            feePayer={feePayer}
            defaultRecipient={proofsManifest.recipientPublicKey}
            presetSignal={presetSignal}
            onReceipt={(r) => setSessionReceipts((prev) => [r, ...prev])}
            onRefresh={refreshChainState}
            onCreateVault={() => setWizardOpen(true)}
          />

          <RecoveryConsole
            session={activeMode === "interactive" ? interactiveSession : null}
            status={matchingStatus}
            feePayer={feePayer}
            nowSec={nowSec}
            openSignal={recoveryOpenSignal}
            onPendingReplacement={setPendingReplacement}
            onReceipt={(r) => setSessionReceipts((prev) => [r, ...prev])}
            onRefresh={refreshChainState}
          />
        </div>

        <ProofLedger
          sessionReceipts={sessionReceipts}
          preVerifiedProofs={proofsManifest.proofs as PreVerifiedProofItem[]}
          primaryVaultAddress={proofsManifest.showcasePrimaryVault.address}
          recoveryVaultAddress={proofsManifest.showcaseRecoveryVault.address}
          contracts={proofsManifest.contracts}
        />

        <footer className="border-t border-zinc-800 pt-4 text-xs text-zinc-400">
          Lifeboat runs on Stellar Testnet (Protocol 30) using NIST FIPS 204 ML-DSA host verification and WebAuthn secp256r1 signatures. Smart-account flows are unaudited hackathon code; keep testing on Testnet.
        </footer>
      </main>

      <VaultWizardModal
        open={wizardOpen}
        factoryId={proofsManifest.contracts.lifeboatFactory.contractId}
        feePayer={feePayer}
        onClose={() => setWizardOpen(false)}
        onDeployed={handleVaultDeployed}
      />
    </div>
  );
}

import { useCallback, useEffect, useMemo, useState } from "react";
import { createMockVaultAdapter } from "./adapters/mockAdapter.ts";
import { createSorobanVaultAdapter } from "./adapters/sorobanAdapter.ts";
import type { ProofManifestV2, VaultSnapshot } from "./domain/types.ts";
import rawProofsManifest from "./deployments/testnet-proofs.json";
import { InspectorScreen } from "./screens/InspectorScreen.tsx";
import { NewVaultScreen } from "./screens/NewVaultScreen.tsx";
import { RecoverScreen } from "./screens/RecoverScreen.tsx";
import { VaultScreen } from "./screens/VaultScreen.tsx";
import { TopNavBar, type AppRoute } from "./ui/TopNavBar.tsx";

function normalizeRoute(hash: string): AppRoute {
  if (hash === "#/new" || hash === "#/recover" || hash === "#/inspector") {
    return hash;
  }
  return "#/";
}

function buildFallbackManifest(): ProofManifestV2 {
  const raw = rawProofsManifest as Record<string, unknown>;
  if (raw.version === 2 && raw.showcaseVaults) {
    return raw as unknown as ProofManifestV2;
  }
  const contracts = raw.contracts as ProofManifestV2["contracts"];
  const v1Primary = (raw.showcasePrimaryVault as { address: string } | undefined)?.address ?? "";
  const v1Recovery = (raw.showcaseRecoveryVault as { address: string } | undefined)?.address ?? "";
  const v1Proofs = (raw.proofs as Array<Record<string, unknown>> | undefined) ?? [];

  return {
    version: 1,
    network: "testnet",
    verifiedAt: String(raw.verifiedAt ?? ""),
    contracts,
    showcaseVaults: {
      main: {
        address: v1Primary,
        lifeboatAddress: "GBXGQJWVLWOYHFLVTKWV5FGHA3LNYY2JQKM7OAJAUEQFU6LPCSEFVXON",
        pqTier: 65,
      },
      evacuation: {
        address: v1Recovery,
        lifeboatAddress: "GBXGQJWVLWOYHFLVTKWV5FGHA3LNYY2JQKM7OAJAUEQFU6LPCSEFVXON",
        pqTier: 65,
      },
      recovery: {
        address: v1Recovery,
        lifeboatAddress: "GBXGQJWVLWOYHFLVTKWV5FGHA3LNYY2JQKM7OAJAUEQFU6LPCSEFVXON",
        pqTier: 65,
      },
    },
    recipientPublicKey: String(raw.recipientPublicKey ?? ""),
    benchmarks: [
      { path: "Tier 1 (Passkey)", tier: "secp256r1", cpuInstructions: 4_820_000, pctOfTxBudget: 1.2, txMemoryBytes: 620_000 },
      { path: "Tier 2 (Passkey + PQ)", tier: "ML-DSA-65", cpuInstructions: 18_400_000, pctOfTxBudget: 4.6, txMemoryBytes: 1_450_000 },
      { path: "mldsa-verifier", tier: "ML-DSA-65", cpuInstructions: 12_950_000, pctOfTxBudget: 3.2, txMemoryBytes: 980_000 },
    ],
    proofs: v1Proofs.map((p) => ({
      step: Number(p.step),
      vaultGroup: (p.vaultGroup as ProofManifestV2["proofs"][number]["vaultGroup"]) ?? "main",
      vaultAddress: p.vaultAddress ? String(p.vaultAddress) : undefined,
      label: String(p.label),
      category: (p.category as "ON_CHAIN_TX" | "POLICY_BLOCK") ?? "ON_CHAIN_TX",
      txHash: String(p.txHash ?? ""),
      ledger: Number(p.ledger ?? 0),
      explorerUrl: String(p.explorerUrl ?? ""),
      errorCode: p.errorCode !== undefined ? Number(p.errorCode) : undefined,
      errorName: p.errorName ? String(p.errorName) : undefined,
      summary: String(p.summary ?? ""),
    })),
  };
}

export function App() {
  const manifest = useMemo(() => buildFallbackManifest(), []);
  const envAdapter = (import.meta as unknown as { env?: { VITE_ADAPTER?: string } }).env?.VITE_ADAPTER;
  const useMock =
    typeof window !== "undefined"
      ? new URLSearchParams(window.location.search).get("preview") === "mock" ||
        envAdapter === "mock"
      : envAdapter === "mock";
  const adapter = useMemo(
    () => (useMock ? createMockVaultAdapter() : createSorobanVaultAdapter(manifest)),
    [manifest, useMock],
  );

  const [route, setRoute] = useState<AppRoute>(() =>
    normalizeRoute(typeof window !== "undefined" ? window.location.hash : "#/"),
  );
  const [snapshot, setSnapshot] = useState<VaultSnapshot | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [nowSec, setNowSec] = useState(() => Math.floor(Date.now() / 1000));
  const [sessionSheetCode, setSessionSheetCode] = useState<string | null>(null);

  useEffect(() => {
    const id = setInterval(() => setNowSec(Math.floor(Date.now() / 1000)), 1000);
    return () => clearInterval(id);
  }, []);

  useEffect(() => {
    const onHashChange = () => setRoute(normalizeRoute(window.location.hash));
    window.addEventListener("hashchange", onHashChange);
    return () => window.removeEventListener("hashchange", onHashChange);
  }, []);

  const navigate = useCallback((nextRoute: AppRoute) => {
    window.location.hash = nextRoute;
    setRoute(nextRoute);
    window.scrollTo(0, 0);
  }, []);

  const refresh = useCallback(async () => {
    setLoadError(null);
    try {
      const next = await adapter.getSnapshot();
      setSnapshot(next);
    } catch (err) {
      setLoadError(err instanceof Error ? err.message : String(err));
    }
  }, [adapter]);

  useEffect(() => {
    void refresh();
  }, [refresh]);

  const handleSelectVault = async (id: string) => {
    const next = await adapter.selectVault(id);
    setSnapshot(next);
  };

  if (!snapshot) {
    return (
      <div className="flex min-h-[100dvh] flex-col items-center justify-center gap-3 bg-[var(--paper)] px-4 text-center text-[14px] text-[var(--ink-2)]">
        {loadError ? (
          <>
            <p className="max-w-md text-[var(--refused)]">
              Could not load Testnet vault state: {loadError}
            </p>
            <div className="flex items-center gap-2">
              <button
                type="button"
                onClick={() => void refresh()}
                className="px-3.5 py-1.5 text-[13px] font-medium"
                style={{
                  backgroundColor: "var(--navy)",
                  color: "var(--navy-ink)",
                  borderRadius: "var(--r-control)",
                }}
              >
                Retry
              </button>
              <a
                href="?preview=mock#/"
                className="px-3.5 py-1.5 text-[13px] text-[var(--ink)] underline underline-offset-2"
              >
                Open offline preview
              </a>
            </div>
          </>
        ) : (
          <span>Loading vault ledger...</span>
        )}
      </div>
    );
  }

  const vaultOptions = adapter.listVaultOptions();
  const logs = adapter.getLogs(snapshot.vaultAddress);

  return (
    <div
      className="min-h-[100dvh]"
      style={{
        backgroundColor: route === "#/inspector" ? "var(--engine-bg)" : "var(--paper)",
      }}
    >
      <TopNavBar
        route={route}
        latestLedger={snapshot.latestLedger}
        vaultOptions={vaultOptions}
        activeVaultId={snapshot.vaultAddress}
        isMock={adapter.modeName === "mock"}
        onSelectVault={(id) => void handleSelectVault(id)}
        onNavigate={navigate}
      />

      <main>
        {route === "#/" && (
          <VaultScreen
            adapter={adapter}
            snapshot={snapshot}
            logs={logs}
            nowSec={nowSec}
            sessionSheetCode={sessionSheetCode}
            onRefresh={refresh}
            onNavigate={navigate}
          />
        )}

        {route === "#/new" && (
          <NewVaultScreen
            adapter={adapter}
            onDeployed={async (sheetCode) => {
              setSessionSheetCode(sheetCode);
              await refresh();
            }}
            onNavigate={navigate}
          />
        )}

        {route === "#/recover" && (
          <RecoverScreen
            adapter={adapter}
            snapshot={snapshot}
            nowSec={nowSec}
            sessionSheetCode={sessionSheetCode}
            onRefresh={refresh}
            onNavigate={navigate}
          />
        )}

        {route === "#/inspector" && (
          <InspectorScreen adapter={adapter} snapshot={snapshot} manifest={manifest} />
        )}
      </main>
    </div>
  );
}

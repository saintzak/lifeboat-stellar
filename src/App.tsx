import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { createMockVaultAdapter } from "./adapters/mockAdapter.ts";
import { createSorobanVaultAdapter } from "./adapters/sorobanAdapter.ts";
import { createActionLock } from "./domain/actionLock.ts";
import { distinctLabels } from "./domain/format.ts";
import { PRODUCT_TAGLINE } from "./domain/product.ts";
import type { ProofManifestV2, VaultSnapshot } from "./domain/types.ts";
import rawProofsManifest from "./deployments/testnet-proofs.json";
import { InspectorScreen } from "./screens/InspectorScreen.tsx";
import { NewVaultScreen, type NewVaultHold } from "./screens/NewVaultScreen.tsx";
import { RecoverScreen } from "./screens/RecoverScreen.tsx";
import { VaultScreen } from "./screens/VaultScreen.tsx";
import type { ActionNoticeContent } from "./ui/ActionNotice.tsx";
import { TopNavBar, type AppRoute } from "./ui/TopNavBar.tsx";

function normalizeRoute(hash: string): AppRoute {
  if (hash === "#/new" || hash === "#/recover" || hash === "#/inspector") {
    return hash;
  }
  return "#/";
}

const manifest = rawProofsManifest as unknown as ProofManifestV2;

const SLOW_RPC_NOTICE_MS = 6_000;

export function App() {
  const envAdapter = (import.meta as unknown as { env?: { VITE_ADAPTER?: string } }).env?.VITE_ADAPTER;
  const useMock =
    typeof window !== "undefined"
      ? new URLSearchParams(window.location.search).get("preview") === "mock" ||
        envAdapter === "mock"
      : envAdapter === "mock";
  const adapter = useMemo(
    () => (useMock ? createMockVaultAdapter() : createSorobanVaultAdapter(manifest)),
    [useMock],
  );

  const [route, setRoute] = useState<AppRoute>(() =>
    normalizeRoute(typeof window !== "undefined" ? window.location.hash : "#/"),
  );
  const [snapshot, setSnapshot] = useState<VaultSnapshot | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [deviceNowSec, setDeviceNowSec] = useState(() => Math.floor(Date.now() / 1000));
  const [sessionSheetCode, setSessionSheetCode] = useState<string | null>(null);
  const [switchingTo, setSwitchingTo] = useState<string | null>(null);
  const [failedSwitch, setFailedSwitch] = useState<string | null>(null);
  // Held here rather than in a screen: a transaction keeps running when its screen is left.
  const [actionBusy, setActionBusy] = useState(false);
  const actionLock = useMemo(() => createActionLock(setActionBusy), []);
  const [notices, setNotices] = useState<Record<string, ActionNoticeContent | null>>({});
  const showNotice = useCallback((vaultAddress: string, notice: ActionNoticeContent | null) => {
    setNotices((shown) => ({ ...shown, [vaultAddress]: notice }));
  }, []);
  const [newVaultHold, setNewVaultHold] = useState<NewVaultHold>(null);
  const [newVaultKept, setNewVaultKept] = useState(false);

  useEffect(() => {
    const id = setInterval(() => setDeviceNowSec(Math.floor(Date.now() / 1000)), 1000);
    return () => clearInterval(id);
  }, []);

  // The New vault screen holds the only copy of the new keys, so it stays mounted
  // (hidden) when the visitor leaves it mid-deployment or before saving them.
  const routeRef = useRef(route);
  const newVaultHoldRef = useRef<NewVaultHold>(null);
  newVaultHoldRef.current = newVaultHold;

  const changeRoute = useCallback((nextRoute: AppRoute) => {
    if (routeRef.current === "#/new" && nextRoute !== "#/new") {
      setNewVaultKept(newVaultHoldRef.current !== null);
    }
    routeRef.current = nextRoute;
    setRoute(nextRoute);
  }, []);

  useEffect(() => {
    const onHashChange = () => changeRoute(normalizeRoute(window.location.hash));
    window.addEventListener("hashchange", onHashChange);
    return () => window.removeEventListener("hashchange", onHashChange);
  }, [changeRoute]);

  useEffect(() => {
    if (!newVaultHold) return;
    const warnBeforeLeaving = (e: BeforeUnloadEvent) => e.preventDefault();
    window.addEventListener("beforeunload", warnBeforeLeaving);
    return () => window.removeEventListener("beforeunload", warnBeforeLeaving);
  }, [newVaultHold]);

  const navigate = useCallback(
    (nextRoute: AppRoute) => {
      window.location.hash = nextRoute;
      changeRoute(nextRoute);
      window.scrollTo(0, 0);
    },
    [changeRoute],
  );

  // Actions run on the adapter's active vault, so the screen may only ever show that vault.
  const latestLoad = useRef(0);

  const refresh = useCallback(async () => {
    const loadId = ++latestLoad.current;
    setLoadError(null);
    setFailedSwitch(null);
    setSnapshot((shown) => (shown?.vaultAddress === adapter.getActiveVaultId() ? shown : null));
    try {
      const next = await adapter.getSnapshot();
      if (loadId === latestLoad.current && next.vaultAddress === adapter.getActiveVaultId()) setSnapshot(next);
    } catch (err) {
      if (loadId === latestLoad.current) setLoadError(err instanceof Error ? err.message : String(err));
    }
  }, [adapter]);

  useEffect(() => {
    void refresh();
  }, [refresh]);

  const loadVault = useCallback(
    async (id: string) => {
      const next = await adapter.selectVault(id);
      if (next.vaultAddress !== adapter.getActiveVaultId()) return;
      latestLoad.current++;
      setLoadError(null);
      setFailedSwitch(null);
      setSnapshot(next);
    },
    [adapter],
  );

  const latestSwitch = useRef(0);

  const handleSelectVault = async (id: string) => {
    const switchId = ++latestSwitch.current;
    setLoadError(null);
    setFailedSwitch(null);
    setSwitchingTo(id);
    try {
      await loadVault(id);
    } catch (err) {
      if (switchId === latestSwitch.current) {
        setLoadError(err instanceof Error ? err.message : String(err));
        setFailedSwitch(id);
      }
    } finally {
      if (switchId === latestSwitch.current) setSwitchingTo(null);
    }
  };

  const retryFailedLoad = () => void (failedSwitch ? handleSelectVault(failedSwitch) : refresh());

  const vaultOptions = distinctLabels(adapter.listVaultOptions());
  const nowSec = deviceNowSec + (snapshot?.clockOffsetSec ?? 0);
  const logs = snapshot ? adapter.getLogs(snapshot.vaultAddress) : [];
  const isInspectorRoute = route === "#/inspector";
  // A finishing deployment switches the active vault, and both flows share one fee account,
  // so other vaults stay readable but take no actions until it is done.
  const actionsPaused = newVaultHold === "deploying";
  const vaultPending = (!snapshot && route !== "#/new") || (switchingTo !== null && route === "#/");

  return (
    <div
      className={`min-h-[100dvh] ${isInspectorRoute ? "surface-inspector" : ""}`}
      style={{
        backgroundColor: isInspectorRoute ? "var(--engine-bg)" : "var(--paper)",
      }}
    >
      <TopNavBar
        route={route}
        latestLedger={snapshot?.latestLedger ?? null}
        vaultOptions={vaultOptions}
        activeVaultId={switchingTo ?? snapshot?.vaultAddress ?? adapter.getActiveVaultId()}
        isMock={adapter.modeName === "mock"}
        vaultSelectDisabled={actionBusy}
        onSelectVault={(id) => void handleSelectVault(id)}
        onNavigate={navigate}
      />

      {snapshot && loadError && (
        <div
          role="alert"
          className="px-4 py-2.5 text-[13px] sm:px-6 lg:px-8"
          style={{
            backgroundColor: isInspectorRoute ? "var(--engine-surface)" : "var(--paper-raised)",
            borderBottom: `1px solid ${isInspectorRoute ? "var(--engine-refused)" : "var(--refused)"}`,
            color: isInspectorRoute ? "var(--engine-ink)" : "var(--ink)",
          }}
        >
          <div className="mx-auto flex max-w-[1200px] flex-wrap items-center justify-between gap-3">
            <span style={{ color: isInspectorRoute ? "var(--engine-refused)" : "var(--refused)" }}>
              Testnet RPC error: {loadError}
            </span>
            <div className="flex flex-wrap items-center gap-3">
              <button
                type="button"
                disabled={actionBusy}
                onClick={retryFailedLoad}
                className="px-2.5 py-1 text-[12px] font-medium"
                style={{
                  backgroundColor: isInspectorRoute ? "var(--engine-ink)" : "var(--navy)",
                  color: isInspectorRoute ? "var(--engine-bg)" : "var(--navy-ink)",
                  borderRadius: "var(--r-control)",
                }}
              >
                Retry
              </button>
              <a
                href="?preview=mock#/"
                className="text-[12px] font-medium underline underline-offset-2"
                style={{ color: isInspectorRoute ? "var(--engine-ink)" : "var(--ink)" }}
              >
                Open offline preview
              </a>
              <button
                type="button"
                onClick={() => setLoadError(null)}
                className="text-[12px] underline underline-offset-2"
                style={{ color: isInspectorRoute ? "var(--engine-ink-2)" : "var(--ink-2)" }}
              >
                Dismiss
              </button>
            </div>
          </div>
        </div>
      )}

      {newVaultKept && route !== "#/new" && (
        <NewVaultReminder hold={newVaultHold} onReturn={() => navigate("#/new")} />
      )}

      <main tabIndex={-1} className="outline-none">
        {vaultPending && (
          <VaultLoading
            error={loadError}
            isMock={adapter.modeName === "mock"}
            inspector={isInspectorRoute}
            onRetry={() => void (switchingTo ? handleSelectVault(switchingTo) : refresh())}
          />
        )}

        {snapshot && !vaultPending && route === "#/" && (
          <div inert={actionsPaused}>
            <VaultScreen
              key={snapshot.vaultAddress}
              adapter={adapter}
              snapshot={snapshot}
              logs={logs}
              nowSec={nowSec}
              sessionSheetCode={sessionSheetCode}
              onRefresh={refresh}
              onSheetCodeChange={setSessionSheetCode}
              busy={actionBusy}
              actionLock={actionLock}
              notice={notices[snapshot.vaultAddress] ?? null}
              onNotice={showNotice}
              onNavigate={navigate}
            />
          </div>
        )}

        {(route === "#/new" || newVaultKept) && (
          <div hidden={route !== "#/new"}>
            <NewVaultScreen
              adapter={adapter}
              actionBusy={actionBusy}
              actionLock={actionLock}
              onDeployed={async (sheetCode) => {
                setSessionSheetCode(sheetCode);
                await refresh();
              }}
              onHoldChange={setNewVaultHold}
              onNavigate={navigate}
            />
          </div>
        )}

        {snapshot && route === "#/recover" && (
          <div inert={actionsPaused}>
            <RecoverScreen
              adapter={adapter}
              snapshot={snapshot}
              nowSec={nowSec}
              sessionSheetCode={sessionSheetCode}
              busy={actionBusy}
              actionLock={actionLock}
              onNotice={showNotice}
              onLoadVault={loadVault}
              onRefresh={refresh}
              onNavigate={navigate}
            />
          </div>
        )}

        {snapshot && route === "#/inspector" && (
          <InspectorScreen adapter={adapter} snapshot={snapshot} manifest={manifest} />
        )}
      </main>
    </div>
  );
}

function NewVaultReminder({ hold, onReturn }: { hold: NewVaultHold; onReturn: () => void }) {
  const text =
    hold === "deploying"
      ? "Your new vault is still being created. Keep this tab open. Actions here resume when it is ready."
      : hold === "unsaved_key"
        ? "Save your new vault's lifeboat key before you close this tab. It cannot be shown again."
        : hold === "unsaved_sheet"
          ? "Save your new vault's recovery sheet before you close this tab. It cannot be shown again."
          : "Your new vault has a result to review.";
  return (
    <div
      role="status"
      className="no-print px-4 py-2.5 text-[13px] sm:px-6 lg:px-8"
      style={{ backgroundColor: "var(--seal)", color: "var(--ink)" }}
    >
      <div className="mx-auto flex max-w-[1200px] flex-wrap items-center justify-between gap-3">
        <span>{text}</span>
        <button type="button" onClick={onReturn} className="font-semibold underline underline-offset-2">
          Return to the new vault
        </button>
      </div>
    </div>
  );
}

interface VaultLoadingProps {
  error: string | null;
  isMock: boolean;
  inspector: boolean;
  onRetry: () => void;
}

function VaultLoading({ error, isMock, inspector, onRetry }: VaultLoadingProps) {
  const [slow, setSlow] = useState(false);

  useEffect(() => {
    if (error) return;
    setSlow(false);
    const id = setTimeout(() => setSlow(true), SLOW_RPC_NOTICE_MS);
    return () => clearTimeout(id);
  }, [error]);

  const ink = inspector ? "var(--engine-ink)" : "var(--ink)";
  const muted = inspector ? "var(--engine-ink-2)" : "var(--ink-2)";
  const refused = inspector ? "var(--engine-refused)" : "var(--refused)";

  return (
    <div className="mx-auto max-w-[640px] px-4 py-16 text-center sm:px-6" style={{ color: muted }}>
      <h1 className="font-ledger-serif text-[22px] leading-snug" style={{ color: ink }}>
        {PRODUCT_TAGLINE}
      </h1>
      <p role="status" className="mt-6 text-[14px]" style={{ color: error ? refused : muted }}>
        {error
          ? `Could not load Testnet vault state: ${error}`
          : slow
            ? "Stellar Testnet is responding slowly. Still trying."
            : isMock
              ? "Opening the simulated preview..."
              : "Reading the vault from Stellar Testnet..."}
      </p>
      {(slow || error) && (
        <div className="mt-4 flex flex-wrap items-center justify-center gap-3 text-[13px]">
          <button
            type="button"
            onClick={onRetry}
            className="px-3.5 py-1.5 font-medium"
            style={{
              backgroundColor: inspector ? "var(--engine-ink)" : "var(--navy)",
              color: inspector ? "var(--engine-bg)" : "var(--navy-ink)",
              borderRadius: "var(--r-control)",
            }}
          >
            Retry
          </button>
          <a href="?preview=mock#/" className="underline underline-offset-2" style={{ color: ink }}>
            Open offline preview
          </a>
        </div>
      )}
    </div>
  );
}

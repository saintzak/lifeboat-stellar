import { CaretDown } from "@phosphor-icons/react";
import { HullMark } from "./Marks.tsx";

export type AppRoute = "#/" | "#/new" | "#/recover" | "#/inspector";

interface TopNavBarProps {
  route: AppRoute;
  latestLedger: number | null;
  vaultOptions: Array<{ id: string; label: string; badge?: string }>;
  activeVaultId: string;
  isMock: boolean;
  vaultSelectDisabled: boolean;
  onSelectVault: (id: string) => void;
  onNavigate: (route: AppRoute) => void;
}

export function TopNavBar({
  route,
  latestLedger,
  vaultOptions,
  activeVaultId,
  isMock,
  vaultSelectDisabled,
  onSelectVault,
  onNavigate,
}: TopNavBarProps) {
  const isInspector = route === "#/inspector";

  return (
    <header
      className={`no-print border-b ${isInspector ? "surface-inspector" : ""}`}
      style={{
        backgroundColor: isInspector ? "var(--engine-bg)" : "var(--paper)",
        borderColor: isInspector ? "var(--engine-rule)" : "var(--rule)",
        color: isInspector ? "var(--engine-ink)" : "var(--ink)",
      }}
    >
      <div className="mx-auto flex max-w-[1200px] flex-wrap items-center justify-between gap-3 px-4 py-3.5 sm:px-6 lg:px-8">
        <div className="flex min-w-0 flex-wrap items-center gap-3">
          <a
            href="#/"
            onClick={(e) => {
              e.preventDefault();
              onNavigate("#/");
            }}
            className="inline-flex items-center gap-2 font-ledger-serif text-[18px] font-semibold tracking-tight"
          >
            <HullMark className="h-5 w-5 shrink-0" inspector={isInspector} />
            <span>Lifeboat</span>
          </a>

          {!isInspector && vaultOptions.length > 0 && (
            <div className="relative inline-flex items-center">
              <span aria-hidden="true" className="mr-2 hidden text-[var(--rule-strong)] sm:inline">
                /
              </span>
              <select
                aria-label="Active vault"
                value={activeVaultId}
                disabled={vaultSelectDisabled}
                onChange={(e) => onSelectVault(e.target.value)}
                className="max-w-[230px] appearance-none truncate py-1 pl-2.5 pr-7 text-[13px] font-medium disabled:cursor-wait disabled:opacity-60"
                style={{
                  backgroundColor: "var(--paper-raised)",
                  border: "1px solid var(--rule-strong)",
                  borderRadius: "var(--r-control)",
                  color: "var(--ink)",
                }}
              >
                {vaultOptions.map((opt) => (
                  <option key={opt.id} value={opt.id}>
                    {opt.label}
                  </option>
                ))}
              </select>
              <CaretDown
                size={12}
                className="pointer-events-none absolute right-2"
                style={{ color: "var(--ink-2)" }}
              />
            </div>
          )}

          {isInspector && (
            <span className="text-[13px] font-medium" style={{ color: "var(--engine-ink-2)" }}>
              / Protocol inspector
            </span>
          )}
        </div>

        <nav className="flex flex-wrap items-center gap-3 sm:gap-5 text-[13px]">
          <span
            className="inline-flex items-center gap-1.5 tnum"
            style={{ color: isInspector ? "var(--engine-ink-2)" : "var(--ink-2)" }}
          >
            <span
              aria-hidden="true"
              className="inline-block h-1.5 w-1.5 rounded-full"
              style={{
                backgroundColor: isMock
                  ? isInspector
                    ? "var(--engine-ink-3)"
                    : "var(--ink-3)"
                  : isInspector
                    ? "var(--engine-posted)"
                    : "var(--posted)",
              }}
            />
            <span>
              {isMock ? "Simulated preview" : "Testnet"}
              {!isMock && latestLedger ? (
                <span className="hidden sm:inline">
                  {` · #${new Intl.NumberFormat("en-US").format(latestLedger)}`}
                </span>
              ) : null}
            </span>
          </span>

          {isInspector ? (
            <a
              href="#/"
              onClick={(e) => {
                e.preventDefault();
                onNavigate("#/");
              }}
              className="px-3 py-1 font-medium transition hover:opacity-90"
              style={{
                backgroundColor: "var(--engine-surface-2)",
                border: "1px solid var(--engine-rule)",
                borderRadius: "var(--r-control)",
                color: "var(--engine-ink)",
              }}
            >
              Return to vault
            </a>
          ) : (
            <>
              <a
                href="#/new"
                onClick={(e) => {
                  e.preventDefault();
                  onNavigate("#/new");
                }}
                className="font-medium transition hover:underline"
                style={{
                  color: route === "#/new" ? "var(--ink)" : "var(--ink-2)",
                  textDecoration: route === "#/new" ? "underline" : undefined,
                  textUnderlineOffset: "4px",
                }}
              >
                New vault
              </a>
              <a
                href="#/recover"
                onClick={(e) => {
                  e.preventDefault();
                  onNavigate("#/recover");
                }}
                className="font-medium transition hover:underline"
                style={{
                  color: route === "#/recover" ? "var(--ink)" : "var(--ink-2)",
                  textDecoration: route === "#/recover" ? "underline" : undefined,
                  textUnderlineOffset: "4px",
                }}
              >
                Recover
              </a>
              <a
                href="#/inspector"
                onClick={(e) => {
                  e.preventDefault();
                  onNavigate("#/inspector");
                }}
                className="font-medium transition hover:underline"
                style={{
                  color: "var(--ink-2)",
                  textUnderlineOffset: "4px",
                }}
              >
                Inspector
              </a>
            </>
          )}
        </nav>
      </div>
    </header>
  );
}

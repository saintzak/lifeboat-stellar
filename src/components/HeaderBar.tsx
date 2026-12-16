import { ArrowSquareOut, Broadcast, Key, PlusCircle, ShieldCheck } from "@phosphor-icons/react";

interface HeaderBarProps {
  latestLedger: number | null;
  feePayerPublicKey: string | null;
  feePayerBalanceXlm: string | null;
  activeMode: "showcase" | "interactive";
  hasInteractiveVault: boolean;
  onSelectMode: (mode: "showcase" | "interactive") => void;
  onOpenWizard: () => void;
}

function shortAddr(addr: string): string {
  return `${addr.slice(0, 6)}...${addr.slice(-4)}`;
}

export function HeaderBar({
  latestLedger,
  feePayerPublicKey,
  feePayerBalanceXlm,
  activeMode,
  hasInteractiveVault,
  onSelectMode,
  onOpenWizard,
}: HeaderBarProps) {
  return (
    <header className="sticky top-0 z-30 border-b border-zinc-800 bg-zinc-950/90 backdrop-blur-md">
      <div className="mx-auto flex h-16 max-w-7xl items-center justify-between gap-2 px-4 sm:gap-4 sm:px-6">
        <div className="flex min-w-0 items-center gap-2.5 sm:gap-3">
          <div className="flex h-9 w-9 shrink-0 items-center justify-center rounded-md border border-emerald-500/30 bg-emerald-500/10 text-emerald-400">
            <ShieldCheck size={20} weight="bold" />
          </div>
          <div className="min-w-0">
            <div className="flex items-center gap-2">
              <span className="text-sm font-semibold tracking-tight text-zinc-100">LIFEBOAT</span>
              <span className="hidden rounded border border-zinc-800 bg-zinc-900 px-2 py-0.5 font-mono text-xs text-zinc-300 sm:inline-block">
                Protocol 30 · ML-DSA-65
              </span>
              <span
                className="inline-flex items-center gap-1 rounded border border-zinc-800 bg-zinc-900 px-1.5 py-0.5 text-xs text-zinc-300 md:hidden"
                title="Stellar Testnet"
              >
                <span className="h-1.5 w-1.5 rounded-full bg-emerald-400" />
                <span>Testnet</span>
              </span>
            </div>
            <p className="hidden truncate text-xs text-zinc-400 lg:block">
              Hybrid Passkey + Post-Quantum Recovery Vault
            </p>
          </div>
        </div>

        <div className="flex shrink-0 items-center gap-2">
          <div className="hidden items-center gap-2 rounded-md border border-zinc-800 bg-zinc-900 px-2.5 py-1.5 text-xs md:flex">
            <Broadcast size={14} className="text-emerald-400" weight="fill" />
            <span className="text-zinc-400">Testnet</span>
            <span className="font-mono text-zinc-200">
              {latestLedger ? `#${new Intl.NumberFormat("en-US").format(latestLedger)}` : "Syncing..."}
            </span>
          </div>

          {feePayerPublicKey && (
            <a
              href={`https://stellar.expert/explorer/testnet/account/${feePayerPublicKey}`}
              target="_blank"
              rel="noreferrer"
              className="hidden items-center gap-1.5 rounded-md border border-zinc-800 bg-zinc-900 px-2.5 py-1.5 text-xs text-zinc-300 transition hover:border-zinc-700 hover:text-zinc-100 xl:flex"
              title="Browser-funded Friendbot fee-payer account"
            >
              <Key size={13} className="text-zinc-400" />
              <span className="text-zinc-400">Fee payer</span>
              <span className="font-mono">{shortAddr(feePayerPublicKey)}</span>
              {feePayerBalanceXlm && (
                <span className="font-mono text-emerald-400">{feePayerBalanceXlm} XLM</span>
              )}
              <ArrowSquareOut size={12} className="text-zinc-400" />
            </a>
          )}

          {hasInteractiveVault ? (
            <div className="flex items-center rounded-md border border-zinc-800 bg-zinc-900 p-0.5 text-xs">
              <button
                type="button"
                onClick={() => onSelectMode("showcase")}
                className={`rounded px-2 py-1 font-medium transition sm:px-2.5 ${
                  activeMode === "showcase"
                    ? "bg-zinc-800 text-zinc-100"
                    : "text-zinc-400 hover:text-zinc-200"
                }`}
              >
                Demo
              </button>
              <button
                type="button"
                onClick={() => onSelectMode("interactive")}
                className={`rounded px-2 py-1 font-medium transition sm:px-2.5 ${
                  activeMode === "interactive"
                    ? "bg-emerald-500/15 text-emerald-300"
                    : "text-zinc-400 hover:text-zinc-200"
                }`}
              >
                Mine
              </button>
            </div>
          ) : (
            <span className="hidden rounded-md border border-zinc-800 bg-zinc-900 px-2.5 py-1 text-xs text-zinc-300 sm:inline-block">
              Demo vault
            </span>
          )}

          <button
            type="button"
            onClick={onOpenWizard}
            aria-label="Create test vault"
            className="inline-flex items-center gap-1.5 rounded-md border border-emerald-500/40 bg-emerald-500/10 px-2.5 py-1.5 text-xs font-semibold text-emerald-300 transition hover:bg-emerald-500/20 active:scale-[0.98] sm:px-3"
          >
            <PlusCircle size={15} weight="bold" />
            <span className="hidden sm:inline">Create test vault</span>
          </button>
        </div>
      </div>
    </header>
  );
}

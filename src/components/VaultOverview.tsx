import { ArrowClockwise, Shield } from "@phosphor-icons/react";
import { formatXlm, type AccountStatusView } from "../lib/soroban/scval.ts";
import { IdChip } from "./IdChip.tsx";

interface VaultOverviewProps {
  vaultAddress: string;
  isShowcase: boolean;
  balanceStroops: bigint | null;
  status: AccountStatusView | null;
  loading: boolean;
  error: string | null;
  nowSec: number;
  onRefresh: () => void;
}

export function VaultOverview({
  vaultAddress,
  isShowcase,
  balanceStroops,
  status,
  loading,
  error,
  nowSec,
  onRefresh,
}: VaultOverviewProps) {
  const dailyLimit = status?.dailyLimitStroops ?? 100_0000000n;
  const spentToday = status?.spentInWindowStroops ?? 0n;
  const remaining = status?.remainingAllowanceStroops ?? dailyLimit;
  const pct =
    dailyLimit > 0n ? Math.min(100, Number((spentToday * 100n) / dailyLimit)) : 0;

  const isRecoveryPending =
    status?.pendingRecovery !== null && status?.pendingRecovery !== undefined;
  const cooldownLeft = Math.max(0, (status?.recoveryCooldownUntil ?? 0) - nowSec);
  const inCooldown = cooldownLeft > 0;

  const delaySecs = status?.recoveryDelaySecs ?? 90;
  const cooldownSecs = status?.guardianCooldownSecs ?? 300;
  const limitDisplay = formatXlm(dailyLimit, 0);

  return (
    <section className="space-y-4">
      <div className="flex flex-wrap items-center justify-between gap-3 rounded-lg border border-zinc-800 bg-zinc-900 px-4 py-3">
        <div className="flex min-w-0 flex-wrap items-center gap-2.5">
          <span className="text-xs font-medium text-zinc-300">
            {isShowcase ? "Demo vault (deployed by e2e script)" : "Active test vault"}
          </span>
          <IdChip
            value={vaultAddress}
            prefixLen={6}
            suffixLen={8}
            href={`https://stellar.expert/explorer/testnet/contract/${vaultAddress}`}
          />
          {loading && (
            <span className="inline-flex items-center gap-1.5 text-xs text-zinc-400">
              <ArrowClockwise size={13} className="animate-spin text-emerald-400" />
              <span>Updating...</span>
            </span>
          )}
        </div>

        <div className="flex flex-wrap items-center gap-2">
          <button
            type="button"
            onClick={onRefresh}
            disabled={loading}
            className="inline-flex items-center gap-1.5 rounded-md border border-zinc-800 bg-zinc-950 px-2.5 py-1.5 text-xs text-zinc-300 transition hover:border-zinc-700 hover:text-zinc-100 disabled:opacity-50"
          >
            <ArrowClockwise size={14} className={loading ? "animate-spin" : ""} />
            <span>Refresh</span>
          </button>
        </div>
      </div>

      {error && (
        <div className="rounded-lg border border-rose-500/30 bg-rose-500/10 px-4 py-3 text-[13px] text-rose-200">
          Failed to read on-chain vault state: {error}
        </div>
      )}

      <div className="grid grid-cols-1 gap-4 sm:grid-cols-2 lg:grid-cols-3">
        <div className="rounded-lg border border-zinc-800 bg-zinc-900 p-5">
          <div className="text-xs font-medium text-zinc-400">On-Chain Balance</div>
          <div className={`mt-2 flex items-baseline gap-2 whitespace-nowrap transition-opacity ${loading ? "opacity-60" : ""}`}>
            {balanceStroops === null ? (
              <div className="h-9 w-28 animate-pulse rounded bg-zinc-800" />
            ) : (
              <>
                <span className="font-mono text-2xl font-semibold text-zinc-100 sm:text-3xl">
                  {formatXlm(balanceStroops)}
                </span>
                <span className="text-xs font-medium text-zinc-400">XLM</span>
              </>
            )}
          </div>
          <p className="mt-2.5 text-[13px] leading-relaxed text-zinc-400">
            Funds sit in a Soroban smart account. Every spend is checked by its policy.
          </p>
        </div>

        <div className="rounded-lg border border-zinc-800 bg-zinc-900 p-5">
          <div className="flex flex-wrap items-center justify-between gap-1 text-xs font-medium text-zinc-400">
            <span>24h Passkey Allowance</span>
            <span className="font-mono text-emerald-400">
              {status ? `${formatXlm(remaining)} XLM left` : "..."}
            </span>
          </div>
          <div className={`mt-2 flex items-baseline gap-2 whitespace-nowrap transition-opacity ${loading ? "opacity-60" : ""}`}>
            {!status ? (
              <div className="h-9 w-32 animate-pulse rounded bg-zinc-800" />
            ) : (
              <>
                <span className="font-mono text-2xl font-semibold text-zinc-100 sm:text-3xl">
                  {formatXlm(spentToday)} / {limitDisplay}
                </span>
                <span className="text-xs font-medium text-zinc-400">XLM</span>
              </>
            )}
          </div>
          <div className="mt-3.5 h-2 w-full overflow-hidden rounded-full bg-zinc-800">
            <div
              className="h-full rounded-full bg-emerald-500 transition-all"
              style={{ width: `${pct}%` }}
            />
          </div>
        </div>

        <div className="rounded-lg border border-zinc-800 bg-zinc-900 p-5 sm:col-span-2 lg:col-span-1">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <span className="text-xs font-medium text-zinc-400">Vault Policy</span>
            <span
              className={`inline-flex shrink-0 items-center gap-1 whitespace-nowrap rounded border px-2 py-0.5 font-mono text-xs font-medium ${
                isRecoveryPending
                  ? "border-orange-500/40 bg-orange-500/15 text-orange-300"
                  : inCooldown
                    ? "border-emerald-500/40 bg-emerald-500/15 text-emerald-300"
                    : "border-emerald-500/30 bg-emerald-500/10 text-emerald-300"
              }`}
            >
              <Shield size={12} weight="fill" />
              {isRecoveryPending
                ? "RECOVERY PENDING"
                : inCooldown
                  ? `COOLDOWN ${cooldownLeft}s`
                  : `ML-DSA-${status?.pqTier ?? 65} ACTIVE`}
            </span>
          </div>

          <ul className="mt-2.5 space-y-1.5 text-xs text-zinc-300">
            <li>
              <span className="text-emerald-400">Up to {limitDisplay} XLM / 24h</span> → passkey
            </li>
            <li>
              <span className="text-orange-300">Above cap, or approve()</span> → passkey + ML-DSA-65
            </li>
            <li className="text-zinc-400">
              Recovery → ML-DSA-65 after {delaySecs}s · passkey cancels ({cooldownSecs}s lock)
            </li>
          </ul>

          <div className="mt-2.5 truncate font-mono text-xs text-zinc-400">
            {status ? `Key SHA-256: ${status.pqPubkeySha256Hex.slice(0, 14)}...` : "Checking key..."}
          </div>
        </div>
      </div>
    </section>
  );
}

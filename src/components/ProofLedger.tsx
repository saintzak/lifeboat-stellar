import { ArrowSquareOut, CheckCircle, ShieldSlash } from "@phosphor-icons/react";
import { useState } from "react";
import { formatByteSize } from "../lib/soroban/scval.ts";
import type { PreVerifiedProofItem, SessionReceipt } from "../types/vault.ts";
import { IdChip, middleTruncate } from "./IdChip.tsx";

interface ProofLedgerProps {
  sessionReceipts: SessionReceipt[];
  preVerifiedProofs: PreVerifiedProofItem[];
  primaryVaultAddress: string;
  recoveryVaultAddress: string;
  contracts: {
    mldsaVerifier: { contractId: string; wasmHash: string; wasmBytes: number };
    lifeboatFactory: { contractId: string; wasmHash: string; wasmBytes: number };
    lifeboatAccountWasm: { wasmHash: string; wasmBytes: number };
  };
}

function ProofRow({ item }: { item: PreVerifiedProofItem }) {
  const isBlock = item.category === "POLICY_BLOCK";
  return (
    <div className="flex flex-col items-start gap-2 py-3 text-xs sm:flex-row sm:items-center sm:justify-between">
      <div className="flex w-full min-w-0 items-start gap-2.5 sm:w-auto sm:flex-1">
        <span className="mt-0.5 w-6 shrink-0 font-mono text-zinc-400">
          #{String(item.step).padStart(2, "0")}
        </span>
        <div className="min-w-0 flex-1">
          <div className="font-medium text-zinc-100">{item.label}</div>
          <div className="mt-0.5 [overflow-wrap:anywhere] text-zinc-400">{item.summary}</div>
        </div>
      </div>

      {item.txHash && item.explorerUrl && (
        <a
          href={item.explorerUrl}
          target="_blank"
          rel="noreferrer"
          className={`ml-8 inline-flex shrink-0 items-center gap-1.5 rounded border px-2.5 py-1 font-mono text-xs transition sm:ml-0 ${
            isBlock
              ? "border-rose-500/40 bg-rose-500/10 text-rose-200 hover:border-rose-400"
              : "border-zinc-800 bg-zinc-950 text-emerald-300 hover:border-emerald-500/40"
          }`}
        >
          <span>
            {isBlock
              ? `Failed on-chain · #${item.errorCode} ${item.errorName}`
              : `Ledger ${new Intl.NumberFormat("en-US").format(item.ledger ?? 0)} · ${item.txHash.slice(0, 8)}...`}
          </span>
          <ArrowSquareOut size={12} />
        </a>
      )}
    </div>
  );
}

export function ProofLedger({
  sessionReceipts,
  preVerifiedProofs,
  primaryVaultAddress,
  recoveryVaultAddress,
  contracts,
}: ProofLedgerProps) {
  const [filter, setFilter] = useState<"ALL" | "ON_CHAIN_TX" | "POLICY_BLOCK">("ALL");
  const [showAllMobile, setShowAllMobile] = useState(false);

  const txCount = preVerifiedProofs.filter((p) => p.category === "ON_CHAIN_TX").length;
  const blockCount = preVerifiedProofs.filter((p) => p.category === "POLICY_BLOCK").length;

  const filtered = preVerifiedProofs.filter((p) =>
    filter === "ALL" ? true : p.category === filter,
  );

  const verifierRows = filtered.filter((p) => p.vaultGroup === "verifier");
  const primaryRows = filtered.filter((p) => p.vaultGroup === "primary" || !p.vaultGroup);
  const recoveryRows = filtered.filter((p) => p.vaultGroup === "recovery");

  return (
    <section className="space-y-4">
      {sessionReceipts.length > 0 && (
        <div className="rounded-lg border border-emerald-500/30 bg-zinc-900 p-5">
          <h2 className="text-sm font-semibold text-zinc-100">Current Browser Session Receipts</h2>
          <div className="mt-3 divide-y divide-zinc-800">
            {sessionReceipts.map((r) => (
              <div
                key={r.id}
                className="flex flex-col items-start gap-2 py-3 text-xs sm:flex-row sm:items-center sm:justify-between"
              >
                <div className="flex w-full min-w-0 items-start gap-2.5 sm:w-auto sm:flex-1">
                  {r.status === "SUCCESS" ? (
                    <CheckCircle size={16} className="mt-0.5 shrink-0 text-emerald-400" weight="fill" />
                  ) : (
                    <ShieldSlash size={16} className="mt-0.5 shrink-0 text-rose-400" weight="fill" />
                  )}
                  <div className="min-w-0 flex-1">
                    <div className="font-medium text-zinc-100">{r.title}</div>
                    <div className="mt-0.5 [overflow-wrap:anywhere] font-mono text-xs text-zinc-400">
                      {r.sigBytesLabel} · {r.detail}
                    </div>
                  </div>
                </div>

                {r.explorerUrl ? (
                  <a
                    href={r.explorerUrl}
                    target="_blank"
                    rel="noreferrer"
                    className="ml-8 inline-flex shrink-0 items-center gap-1 rounded border border-zinc-800 bg-zinc-950 px-2.5 py-1 font-mono text-xs text-emerald-300 hover:border-emerald-500/40 sm:ml-0"
                  >
                    <span>
                      Ledger {new Intl.NumberFormat("en-US").format(r.ledger ?? 0)} ·{" "}
                      {r.txHash?.slice(0, 8)}...
                    </span>
                    <ArrowSquareOut size={12} />
                  </a>
                ) : (
                  <span className="ml-8 shrink-0 rounded border border-rose-500/30 bg-rose-500/10 px-2 py-0.5 font-mono text-xs text-rose-300 sm:ml-0">
                    SIMULATION BLOCKED
                  </span>
                )}
              </div>
            ))}
          </div>
        </div>
      )}

      <div
        id="proof-ledger-card"
        className="rounded-lg border border-zinc-800 bg-zinc-900 p-5"
      >
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div className="min-w-0">
            <h2 className="text-sm font-semibold text-zinc-100">
              Verified Stellar Testnet Proof Ledger
            </h2>
            <p className="mt-0.5 text-xs text-zinc-400">
              Protocol 30 transactions and on-chain policy rejections recorded by{" "}
              <code className="text-zinc-300">npm run e2e:testnet</code> (re-verify blocks locally via{" "}
              <code className="text-zinc-300">npm run verify:blocks</code>).
            </p>
          </div>

          <div className="flex items-center rounded-md border border-zinc-800 bg-zinc-950 p-0.5 text-xs">
            {(["ALL", "ON_CHAIN_TX", "POLICY_BLOCK"] as const).map((tab) => (
              <button
                key={tab}
                type="button"
                onClick={() => setFilter(tab)}
                className={`rounded px-2.5 py-1 font-medium transition ${
                  filter === tab ? "bg-zinc-800 text-zinc-100" : "text-zinc-400 hover:text-zinc-200"
                }`}
              >
                {tab === "ALL"
                  ? `All (${preVerifiedProofs.length})`
                  : tab === "ON_CHAIN_TX"
                    ? `On-Chain TX (${txCount})`
                    : `Policy Blocks (${blockCount})`}
              </button>
            ))}
          </div>
        </div>

        <div className="mt-4 grid grid-cols-1 gap-3 lg:grid-cols-3">
          <div className="min-w-0 rounded-md border border-zinc-800 bg-zinc-950 p-3 text-xs">
            <div className="text-zinc-400">
              mldsa-verifier ({formatByteSize(contracts.mldsaVerifier.wasmBytes)})
            </div>
            <div className="mt-1.5">
              <IdChip
                value={contracts.mldsaVerifier.contractId}
                prefixLen={6}
                suffixLen={8}
                href={`https://stellar.expert/explorer/testnet/contract/${contracts.mldsaVerifier.contractId}`}
              />
            </div>
          </div>
          <div className="min-w-0 rounded-md border border-zinc-800 bg-zinc-950 p-3 text-xs">
            <div className="text-zinc-400">
              lifeboat-factory ({formatByteSize(contracts.lifeboatFactory.wasmBytes)})
            </div>
            <div className="mt-1.5">
              <IdChip
                value={contracts.lifeboatFactory.contractId}
                prefixLen={6}
                suffixLen={8}
                href={`https://stellar.expert/explorer/testnet/contract/${contracts.lifeboatFactory.contractId}`}
              />
            </div>
          </div>
          <div className="min-w-0 rounded-md border border-zinc-800 bg-zinc-950 p-3 text-xs">
            <div className="text-zinc-400">
              lifeboat-account WASM ({formatByteSize(contracts.lifeboatAccountWasm.wasmBytes)})
            </div>
            <div className="mt-1.5">
              <IdChip value={contracts.lifeboatAccountWasm.wasmHash} prefixLen={8} suffixLen={8} />
            </div>
          </div>
        </div>

        <div className="mt-5 space-y-5">
          {verifierRows.length > 0 && (
            <div>
              <h3 className="text-xs font-semibold uppercase tracking-wider text-zinc-400">
                Standalone Verifier Contract
              </h3>
              <div className="mt-2 divide-y divide-zinc-800">
                {verifierRows.map((item) => (
                  <ProofRow key={item.step} item={item} />
                ))}
              </div>
            </div>
          )}

          {primaryRows.length > 0 && (
            <div>
              <div className="flex flex-wrap items-center gap-2 text-xs font-semibold uppercase tracking-wider text-zinc-400">
                <span>Main Vault</span>
                <code className="font-mono text-zinc-300">
                  {middleTruncate(primaryVaultAddress, 5, 6)}
                </code>
                <span className="font-normal normal-case text-zinc-400">
                  · 90s delay · 300s cooldown
                </span>
              </div>
              <div className="mt-2 divide-y divide-zinc-800">
                {(showAllMobile ? primaryRows : primaryRows.slice(0, 4)).map((item) => (
                  <ProofRow key={item.step} item={item} />
                ))}
                <div className={showAllMobile ? "hidden" : "hidden lg:block divide-y divide-zinc-800"}>
                  {primaryRows.slice(4).map((item) => (
                    <ProofRow key={item.step} item={item} />
                  ))}
                </div>
              </div>
            </div>
          )}

          {recoveryRows.length > 0 && (
            <div className={showAllMobile ? "block" : "hidden lg:block"}>
              <div className="flex flex-wrap items-center gap-2 text-xs font-semibold uppercase tracking-wider text-zinc-400">
                <span>Recovery Vault</span>
                <code className="font-mono text-zinc-300">
                  {middleTruncate(recoveryVaultAddress, 5, 6)}
                </code>
                <span className="font-normal normal-case text-zinc-400">
                  · 15s delay (shortened for demo)
                </span>
              </div>
              <div className="mt-2 divide-y divide-zinc-800">
                {recoveryRows.map((item) => (
                  <ProofRow key={item.step} item={item} />
                ))}
              </div>
            </div>
          )}

          {!showAllMobile && filtered.length > 5 && (
            <div className="lg:hidden">
              <button
                type="button"
                onClick={() => setShowAllMobile(true)}
                className="w-full rounded-md border border-zinc-800 bg-zinc-950 py-2 text-xs font-medium text-zinc-300 hover:border-zinc-700"
              >
                Show all {filtered.length} proofs
              </button>
            </div>
          )}
        </div>
      </div>
    </section>
  );
}

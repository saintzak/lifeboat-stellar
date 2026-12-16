import {
  ArrowSquareOut,
  CheckCircle,
  PaperPlaneTilt,
  PencilSimple,
  ShieldWarning,
  WarningCircle,
} from "@phosphor-icons/react";
import { Address, Keypair, xdr } from "@stellar/stellar-sdk";
import { useEffect, useState } from "react";
import {
  createRpcServer,
  ensureFundedTestnetKeypair,
  invokeWithLifeboatAuth,
  nativeXlmSacId,
  SorobanPolicyError,
} from "../lib/soroban/lifeboatClient.ts";
import {
  encodeI128,
  formatXlm,
  xlmToStroops,
  type AccountStatusView,
} from "../lib/soroban/scval.ts";
import type { InteractiveVaultSession, SessionReceipt } from "../types/vault.ts";
import { middleTruncate } from "./IdChip.tsx";

interface TransferConsoleProps {
  session: InteractiveVaultSession | null;
  status: AccountStatusView | null;
  feePayer: Keypair;
  defaultRecipient: string;
  presetSignal?: { kind: "transfer" | "approve"; amount: string; nonce: number } | null;
  onReceipt: (receipt: SessionReceipt) => void;
  onRefresh: () => Promise<void>;
  onCreateVault: () => void;
}

interface LastSentReceipt {
  headline: string;
  tierLabel: string;
  sigBytesLabel: string;
  ledger: number;
  txHash: string;
  explorerUrl: string;
}

export function TransferConsole({
  session,
  status,
  feePayer,
  defaultRecipient,
  presetSignal,
  onReceipt,
  onRefresh,
  onCreateVault,
}: TransferConsoleProps) {
  const [actionKind, setActionKind] = useState<"transfer" | "approve">("transfer");
  const [recipient, setRecipient] = useState(defaultRecipient);
  const [editingRecipient, setEditingRecipient] = useState(false);
  const [amountXlm, setAmountXlm] = useState("35");
  const [submitting, setSubmitting] = useState(false);
  const [banner, setBanner] = useState<{ kind: "ok" | "err"; text: string } | null>(null);
  const [lastSent, setLastSent] = useState<LastSentReceipt | null>(null);

  useEffect(() => {
    setLastSent(null);
    setBanner(null);
  }, [session?.vaultAddress]);

  useEffect(() => {
    if (!presetSignal) return;
    setActionKind(presetSignal.kind);
    setAmountXlm(presetSignal.amount);
    setBanner(null);
    setLastSent(null);
  }, [presetSignal]);

  let parsedStroops = 0n;
  let validAmount = false;
  try {
    parsedStroops = xlmToStroops(amountXlm);
    validAmount = parsedStroops > 0n;
  } catch {
    validAmount = false;
  }

  const remainingStroops = status?.remainingAllowanceStroops ?? 100_0000000n;
  const requiresQuantum = actionKind === "approve" || parsedStroops > remainingStroops;
  const isDefaultPayee = recipient.trim() === defaultRecipient;
  const payeeLabel = isDefaultPayee
    ? "Demo payee"
    : middleTruncate(recipient.trim(), 6, 4);

  const isSmallPreset = actionKind === "transfer" && amountXlm.trim() === "35";
  const isLargePreset = actionKind === "transfer" && amountXlm.trim() === "250";
  const isApprovePreset = actionKind === "approve";

  const executeCall = async (overridePasskeyOnly: boolean) => {
    if (!session) return;
    setBanner(null);
    setSubmitting(true);

    try {
      Address.fromString(recipient.trim());
    } catch {
      setBanner({ kind: "err", text: "Invalid Stellar recipient address (G... or C...)." });
      setSubmitting(false);
      return;
    }

    const server = createRpcServer();
    try {
      await ensureFundedTestnetKeypair(feePayer, server);
      const latest = await server.getLatestLedger();
      const mode = overridePasskeyOnly
        ? "passkey_only"
        : requiresQuantum
          ? "hybrid_both"
          : "passkey_only";

      const args =
        actionKind === "transfer"
          ? [
              Address.fromString(session.vaultAddress).toScVal(),
              Address.fromString(recipient.trim()).toScVal(),
              encodeI128(parsedStroops),
            ]
          : [
              Address.fromString(session.vaultAddress).toScVal(),
              Address.fromString(recipient.trim()).toScVal(),
              encodeI128(parsedStroops),
              xdr.ScVal.scvU32(latest.sequence + 10_000),
            ];

      const receipt = await invokeWithLifeboatAuth({
        server,
        feePayer,
        contractId: nativeXlmSacId(),
        method: actionKind,
        args,
        authConfig: {
          vaultAddress: session.vaultAddress,
          mode,
          passkey: session.passkey,
          pqSecretKeyHex: mode === "hybrid_both" ? session.pq.secretKeyHex : undefined,
          pqTier: 65,
        },
      });

      const txRec: SessionReceipt = {
        id: receipt.hash,
        timestamp: new Date().toISOString(),
        title:
          actionKind === "transfer"
            ? `${mode === "hybrid_both" ? "Tier-2" : "Tier-1"} ${formatXlm(parsedStroops)} XLM Wire`
            : "Tier-2 Token Approve",
        actionKind: mode === "hybrid_both" ? "tier2_transfer" : "tier1_transfer",
        status: "SUCCESS",
        tierLabel: mode === "hybrid_both" ? "Tier 2 · Hybrid" : "Tier 1 · Passkey",
        sigBytesLabel:
          mode === "hybrid_both"
            ? "secp256r1 (64 B) + ML-DSA-65 (3,309 B)"
            : "secp256r1 (64 B)",
        txHash: receipt.hash,
        ledger: receipt.ledger,
        explorerUrl: receipt.explorerUrl,
        detail: `Confirmed to ${middleTruncate(recipient.trim(), 6, 4)}`,
      };
      onReceipt(txRec);

      // Refresh on-chain balance & allowance BEFORE revealing the Confirmed state and unlocking UI
      await onRefresh();
      setLastSent({
        headline:
          actionKind === "transfer"
            ? `Sent ${formatXlm(parsedStroops)} XLM to ${payeeLabel}`
            : `Approved ${formatXlm(parsedStroops)} XLM cap for ${payeeLabel}`,
        tierLabel: txRec.tierLabel,
        sigBytesLabel: txRec.sigBytesLabel,
        ledger: receipt.ledger,
        txHash: receipt.hash,
        explorerUrl: receipt.explorerUrl,
      });
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      const isPolicy = err instanceof SorobanPolicyError;
      onReceipt({
        id: `blocked-${Date.now()}`,
        timestamp: new Date().toISOString(),
        title:
          actionKind === "transfer"
            ? `Rejected ${amountXlm} XLM Passkey-Only Attempt`
            : "Blocked Token Approve Bypass",
        actionKind: "policy_block",
        status: "BLOCKED",
        tierLabel: "Policy Guard",
        sigBytesLabel: "secp256r1 (64 B) rejected",
        detail: msg,
      });
      setBanner({
        kind: "err",
        text: isPolicy ? `On-chain Policy Guard rejected transaction: ${msg}` : msg,
      });
    } finally {
      setSubmitting(false);
    }
  };

  const decisionHeadline =
    actionKind === "approve"
      ? `Approve ${validAmount ? formatXlm(parsedStroops) : amountXlm} XLM spender allowance`
      : `Send ${validAmount ? formatXlm(parsedStroops) : amountXlm} XLM to ${payeeLabel}`;

  const decisionReason =
    actionKind === "approve"
      ? "Token approvals let a third-party spender drain funds later without asking __check_auth again."
      : requiresQuantum
        ? `${validAmount ? formatXlm(parsedStroops) : amountXlm} XLM is more than the ${formatXlm(remainingStroops)} XLM you have left today.`
        : `Within your ${formatXlm(remainingStroops)} XLM remaining daily passkey allowance.`;

  return (
    <div id="transfer-console" className="flex flex-col rounded-lg border border-zinc-800 bg-zinc-900 p-5">
      <div className="flex flex-wrap items-start justify-between gap-2">
        <div>
          <h2 className="text-sm font-semibold text-zinc-100">Transfer &amp; Policy Guard</h2>
          <p className="mt-0.5 text-xs text-zinc-400">
            Policy inspects every invocation in <code className="text-zinc-300">__check_auth</code> before funds move.
          </p>
        </div>
      </div>

      <div className="mt-3 flex flex-wrap gap-2">
        <button
          type="button"
          onClick={() => {
            setActionKind("transfer");
            setAmountXlm("35");
            setLastSent(null);
            setBanner(null);
          }}
          className={`rounded-md border px-2.5 py-1.5 text-xs font-medium transition ${
            isSmallPreset
              ? "border-emerald-500/60 bg-emerald-500/15 text-emerald-200"
              : "border-zinc-800 bg-zinc-950 text-zinc-300 hover:border-zinc-700"
          }`}
        >
          Small · 35 XLM
        </button>
        <button
          type="button"
          onClick={() => {
            setActionKind("transfer");
            setAmountXlm("250");
            setLastSent(null);
            setBanner(null);
          }}
          className={`rounded-md border px-2.5 py-1.5 text-xs font-medium transition ${
            isLargePreset
              ? "border-orange-500/60 bg-orange-500/15 text-orange-200"
              : "border-zinc-800 bg-zinc-950 text-zinc-300 hover:border-zinc-700"
          }`}
        >
          Large · 250 XLM
        </button>
        <button
          type="button"
          onClick={() => {
            setActionKind("approve");
            setAmountXlm("1");
            setLastSent(null);
            setBanner(null);
          }}
          className={`rounded-md border px-2.5 py-1.5 text-xs font-medium transition ${
            isApprovePreset
              ? "border-rose-500/60 bg-rose-500/15 text-rose-200"
              : "border-zinc-800 bg-zinc-950 text-zinc-300 hover:border-zinc-700"
          }`}
        >
          Token approve() · should block
        </button>
      </div>

      <div className="mt-4 grid grid-cols-1 gap-3 sm:grid-cols-3">
        <div className="sm:col-span-2">
          <div className="flex items-center justify-between">
            <label className="text-xs font-medium text-zinc-300">Recipient</label>
            <button
              type="button"
              onClick={() => setEditingRecipient((v) => !v)}
              disabled={!session || submitting}
              className="inline-flex items-center gap-1 text-xs text-zinc-400 transition hover:text-zinc-200 disabled:opacity-50"
            >
              <PencilSimple size={12} />
              <span>{editingRecipient ? "Done" : "Edit"}</span>
            </button>
          </div>
          {editingRecipient ? (
            <input
              type="text"
              value={recipient}
              onChange={(e) => {
                setRecipient(e.target.value);
                setLastSent(null);
              }}
              disabled={!session || submitting}
              className="mt-1.5 w-full rounded-md border border-zinc-800 bg-zinc-950 px-3 py-2 font-mono text-xs text-zinc-100 outline-none focus:border-emerald-500 disabled:opacity-60"
            />
          ) : (
            <div
              className="mt-1.5 flex h-[34px] items-center justify-between rounded-md border border-zinc-800 bg-zinc-950 px-3 text-xs"
              title={recipient}
            >
              <span className="font-medium text-zinc-200">
                {isDefaultPayee ? "Demo payee" : "Custom recipient"}
              </span>
              <code className="font-mono text-zinc-400">
                {middleTruncate(recipient.trim(), 6, 4)}
              </code>
            </div>
          )}
        </div>
        <div>
          <label className="block text-xs font-medium text-zinc-300">
            {actionKind === "approve" ? "Approve Cap (XLM)" : "Amount (XLM)"}
          </label>
          <input
            type="text"
            value={amountXlm}
            onChange={(e) => {
              setAmountXlm(e.target.value);
              setLastSent(null);
            }}
            disabled={!session || submitting}
            className="mt-1.5 h-[34px] w-full rounded-md border border-zinc-800 bg-zinc-950 px-3 font-mono text-xs text-zinc-100 outline-none focus:border-emerald-500 disabled:opacity-60"
          />
        </div>
      </div>

      {lastSent ? (
        <div className="mt-4 flex-1 rounded-md border border-emerald-500/40 bg-emerald-500/10 p-4">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="text-base font-semibold text-zinc-100">{lastSent.headline}</div>
            <span className="inline-flex items-center gap-1.5 rounded border border-emerald-500/50 bg-emerald-500/20 px-2.5 py-0.5 text-xs font-semibold text-emerald-200">
              <CheckCircle size={14} weight="fill" />
              <span>Confirmed</span>
            </span>
          </div>
          <p className="mt-1.5 text-[13px] leading-relaxed text-zinc-200">
            Authorized via {lastSent.tierLabel} ({lastSent.sigBytesLabel}).
          </p>
          <div className="mt-2.5">
            <a
              href={lastSent.explorerUrl}
              target="_blank"
              rel="noreferrer"
              className="inline-flex items-center gap-1.5 rounded border border-emerald-500/40 bg-zinc-950/70 px-2.5 py-1 font-mono text-xs text-emerald-300 transition hover:border-emerald-400"
            >
              <span>
                Ledger {new Intl.NumberFormat("en-US").format(lastSent.ledger)} ·{" "}
                {lastSent.txHash.slice(0, 8)}...
              </span>
              <ArrowSquareOut size={12} />
            </a>
          </div>
        </div>
      ) : (
        <div
          className={`mt-4 flex-1 rounded-md border p-4 ${
            requiresQuantum
              ? "border-orange-500/40 bg-orange-500/10"
              : "border-emerald-500/35 bg-emerald-500/10"
          }`}
        >
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="text-base font-semibold text-zinc-100">{decisionHeadline}</div>
            <span
              className={`inline-flex items-center gap-1.5 rounded border px-2.5 py-0.5 text-xs font-semibold ${
                requiresQuantum
                  ? "border-orange-500/50 bg-orange-500/20 text-orange-200"
                  : "border-emerald-500/50 bg-emerald-500/20 text-emerald-200"
              }`}
            >
              {requiresQuantum ? (
                <ShieldWarning size={14} weight="fill" />
              ) : (
                <CheckCircle size={14} weight="fill" />
              )}
              <span>{requiresQuantum ? "Needs passkey + quantum key" : "Passkey only"}</span>
            </span>
          </div>
          <p className="mt-1.5 text-[13px] leading-relaxed text-zinc-200">{decisionReason}</p>
          <div className="mt-2 font-mono text-xs text-zinc-400">
            {requiresQuantum
              ? "Checked on-chain: secp256r1 64 B + ML-DSA-65 3,309 B"
              : "Checked on-chain: secp256r1 64 B"}
          </div>
        </div>
      )}

      {banner && (
        <div
          className={`mt-3 flex items-start gap-2 rounded-md border px-3 py-2.5 text-xs ${
            banner.kind === "ok"
              ? "border-emerald-500/40 bg-emerald-500/10 text-emerald-200"
              : "border-rose-500/40 bg-rose-500/10 text-rose-200"
          }`}
        >
          {banner.kind === "ok" ? (
            <CheckCircle size={15} className="mt-0.5 shrink-0" weight="fill" />
          ) : (
            <WarningCircle size={15} className="mt-0.5 shrink-0" />
          )}
          <span>{banner.text}</span>
        </div>
      )}

      <div className="mt-4 flex flex-col gap-2.5 sm:flex-row sm:flex-wrap sm:items-center">
        {!session ? (
          <button
            type="button"
            onClick={onCreateVault}
            className="inline-flex h-10 w-full items-center justify-center rounded-md bg-emerald-500 px-4 text-sm font-semibold text-zinc-950 transition hover:bg-emerald-400 sm:w-auto"
          >
            Create test vault to send
          </button>
        ) : lastSent ? (
          <button
            type="button"
            onClick={() => setLastSent(null)}
            className="inline-flex h-10 w-full items-center justify-center rounded-md border border-zinc-700 bg-zinc-950 px-4 text-sm font-medium text-zinc-200 transition hover:border-zinc-600 hover:text-zinc-100 sm:w-auto"
          >
            Send another
          </button>
        ) : (
          <>
            <button
              type="button"
              onClick={() => void executeCall(false)}
              disabled={!validAmount || submitting}
              className={`inline-flex h-10 w-full items-center justify-center gap-1.5 rounded-md px-4 text-sm font-semibold transition active:scale-[0.98] disabled:opacity-50 sm:w-auto ${
                requiresQuantum
                  ? "bg-orange-500 text-zinc-950 hover:bg-orange-400"
                  : "bg-emerald-500 text-zinc-950 hover:bg-emerald-400"
              }`}
            >
              <PaperPlaneTilt size={15} weight="bold" />
              <span>
                {submitting
                  ? "Signing & Verifying..."
                  : requiresQuantum
                    ? "Approve with Passkey + Quantum Key"
                    : "Send with Passkey"}
              </span>
            </button>

            {requiresQuantum && (
              <button
                type="button"
                onClick={() => void executeCall(true)}
                disabled={!validAmount || submitting}
                className="inline-flex h-10 w-full items-center justify-center rounded-md border border-rose-500/40 bg-rose-500/10 px-3.5 text-xs font-medium text-rose-200 transition hover:bg-rose-500/20 disabled:opacity-50 sm:w-auto"
              >
                Try passkey only (should be blocked)
              </button>
            )}
          </>
        )}
      </div>
    </div>
  );
}

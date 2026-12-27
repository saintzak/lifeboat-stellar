import { ArrowSquareOut, CheckCircle, Play, WarningCircle } from "@phosphor-icons/react";
import { useRef, useState } from "react";
import type { VaultAdapter } from "../adapters/VaultAdapter.ts";
import { formatByteSize } from "../domain/format.ts";
import { POLICY_MATRIX_ROWS } from "../domain/policy.ts";
import type { ProbeResult, ProofManifestV2, VaultSnapshot } from "../domain/types.ts";
import { AddressChip } from "../ui/AddressChip.tsx";

interface InspectorScreenProps {
  adapter: VaultAdapter;
  snapshot: VaultSnapshot;
  manifest: ProofManifestV2;
}

export function InspectorScreen({ adapter, snapshot, manifest }: InspectorScreenProps) {
  const isMock = adapter.modeName === "mock";

  const [probes, setProbes] = useState<ProbeResult[] | null>(null);
  const [runningProbes, setRunningProbes] = useState(false);
  const [probeError, setProbeError] = useState<string | null>(null);
  const [proofFilter, setProofFilter] = useState<"ALL" | "ON_CHAIN_TX" | "POLICY_BLOCK">("ALL");

  const [saltPreview, setSaltPreview] = useState("00112233445566778899aabbccddeeff");
  const [predictedAddr, setPredictedAddr] = useState<string | null>(null);
  const [predictError, setPredictError] = useState<string | null>(null);
  const latestPredict = useRef(0);

  const handleRunProbes = async () => {
    setRunningProbes(true);
    setProbeError(null);
    try {
      const results = await adapter.runInspectorProbes();
      setProbes(results);
    } catch (err) {
      setProbeError(err instanceof Error ? err.message : String(err));
    } finally {
      setRunningProbes(false);
    }
  };

  const handlePredict = async (nextSalt: string) => {
    const predictId = ++latestPredict.current;
    setSaltPreview(nextSalt);
    setPredictError(null);
    try {
      const addr = await adapter.predictFactoryAddress({
        saltHex: nextSalt || "00",
        passkeyPubkeyHex: snapshot.status.passkey.pubkeyHex,
        pqTier: snapshot.status.offlineKey.tier,
        pqPubkeyHex: snapshot.status.offlineKey.pubkeySha256Hex,
        dailyLimitStroops: snapshot.status.policy.dailyLimitStroops,
        windowSecs: snapshot.status.policy.windowSecs,
        lifeboatAddress: snapshot.status.lifeboat.address,
      });
      if (predictId === latestPredict.current) setPredictedAddr(addr);
    } catch (err) {
      if (predictId !== latestPredict.current) return;
      setPredictedAddr(null);
      setPredictError(err instanceof Error ? err.message : String(err));
    }
  };

  const filteredProofs = manifest.proofs.filter((p) =>
    proofFilter === "ALL" ? true : p.category === proofFilter,
  );

  return (
    <div
      className="surface-inspector min-h-[calc(100dvh-57px)]"
      style={{
        backgroundColor: "var(--engine-bg)",
        color: "var(--engine-ink)",
      }}
    >
      <div className="mx-auto max-w-[1200px] space-y-10 px-4 py-8 sm:px-6 lg:px-8">
        {/* Header aligned with TopNavBar */}
        <section className="flex flex-wrap items-end justify-between gap-4 border-b border-[var(--engine-rule)] pb-5">
          <div>
            <h1 className="font-ledger-serif text-[28px] font-semibold">
              Protocol inspector
            </h1>
            <p className="mt-1 text-[14px]" style={{ color: "var(--engine-ink-2)" }}>
              Protocol 30 Soroban contracts, bound-salt derivation, policy matrix invariants, policy probes, and recorded Testnet proofs.
            </p>
          </div>
          <button
            type="button"
            disabled={runningProbes}
            onClick={() => void handleRunProbes()}
            className="inline-flex items-center gap-2 px-4 py-2 text-[13px] font-semibold transition hover:opacity-95 disabled:opacity-50"
            style={{
              backgroundColor: "var(--engine-ink)",
              color: "var(--engine-bg)",
              borderRadius: "var(--r-control)",
            }}
          >
            <Play size={14} weight="fill" />
            <span>
              {runningProbes
                ? "Running probes..."
                : isMock
                  ? "Run simulated probes"
                  : "Run live policy probes"}
            </span>
          </button>
        </section>

        {/* Probe Error */}
        {probeError && (
          <section
            role="alert"
            className="flex flex-wrap items-center justify-between gap-3 p-4 text-[13px]"
            style={{
              backgroundColor: "var(--engine-surface)",
              border: "1px solid var(--engine-refused)",
              color: "var(--engine-refused)",
            }}
          >
            <span>Live probe check failed: {probeError}</span>
            <a
              href="?preview=mock#/inspector"
              className="font-medium underline underline-offset-2"
              style={{ color: "var(--engine-ink)" }}
            >
              Try simulated probes offline
            </a>
          </section>
        )}

        {/* Probe Output */}
        {probes && (
          <section
            className="p-5"
            style={{
              backgroundColor: "var(--engine-surface)",
              border: "1px solid var(--engine-rule)",
            }}
          >
            <h2 className="font-ledger-serif text-[18px] font-semibold">
              {isMock ? "Simulated probe output" : "Live RPC probe verification"}
            </h2>
            <div className="mt-3 divide-y divide-[var(--engine-rule)]">
              {probes.map((p) => (
                <div key={p.id} className="flex flex-wrap items-center justify-between gap-3 py-2.5 text-[13px]">
                  <div className="flex items-start gap-2">
                    {p.passed ? (
                      <CheckCircle size={16} weight="fill" className="mt-0.5 shrink-0" style={{ color: "var(--engine-posted)" }} />
                    ) : (
                      <WarningCircle size={16} weight="fill" className="mt-0.5 shrink-0" style={{ color: "var(--engine-refused)" }} />
                    )}
                    <div>
                      <div className="font-medium">{p.label}</div>
                      <div style={{ color: "var(--engine-ink-2)" }}>{p.detail}</div>
                    </div>
                  </div>
                  <div className="flex items-center gap-3 font-ledger-mono text-[12px] tnum">
                    {p.cpuInstructions && (
                      <span style={{ color: "var(--engine-ink-3)" }}>
                        {(p.cpuInstructions / 1_000_000).toFixed(2)}M CPU
                      </span>
                    )}
                    <span style={{ color: p.passed ? "var(--engine-posted)" : "var(--engine-refused)" }}>
                      {p.actualOutcome}
                    </span>
                  </div>
                </div>
              ))}
            </div>
          </section>
        )}

        {/* Deployed Contracts */}
        <section className="grid grid-cols-1 gap-4 lg:grid-cols-3">
          <div
            className="p-4"
            style={{ backgroundColor: "var(--engine-surface)", border: "1px solid var(--engine-rule)" }}
          >
            <div className="flex items-center justify-between gap-2 text-[12px]" style={{ color: "var(--engine-ink-2)" }}>
              <span>mldsa-verifier ({formatByteSize(manifest.contracts.mldsaVerifier.wasmBytes)})</span>
              <span>v2 live</span>
            </div>
            <div className="mt-2">
              <AddressChip
                surface="inspector"
                value={manifest.contracts.mldsaVerifier.contractId}
                head={6}
                tail={8}
                explorerUrl={`https://stellar.expert/explorer/testnet/contract/${manifest.contracts.mldsaVerifier.contractId}`}
              />
            </div>
          </div>

          <div
            className="p-4"
            style={{ backgroundColor: "var(--engine-surface)", border: "1px solid var(--engine-rule)" }}
          >
            <div className="flex items-center justify-between gap-2 text-[12px]" style={{ color: "var(--engine-ink-2)" }}>
              <span>lifeboat-factory ({formatByteSize(manifest.contracts.lifeboatFactory.wasmBytes)})</span>
              <span>v2 live</span>
            </div>
            <div className="mt-2">
              <AddressChip
                surface="inspector"
                value={manifest.contracts.lifeboatFactory.contractId}
                head={6}
                tail={8}
                explorerUrl={`https://stellar.expert/explorer/testnet/contract/${manifest.contracts.lifeboatFactory.contractId}`}
              />
            </div>
          </div>

          <div
            className="p-4"
            style={{ backgroundColor: "var(--engine-surface)", border: "1px solid var(--engine-rule)" }}
          >
            <div className="flex items-center justify-between gap-2 text-[12px]" style={{ color: "var(--engine-ink-2)" }}>
              <span>lifeboat-account WASM ({formatByteSize(manifest.contracts.lifeboatAccountWasm.wasmBytes)})</span>
              <span>v2 live</span>
            </div>
            <div className="mt-2">
              <AddressChip
                surface="inspector"
                value={manifest.contracts.lifeboatAccountWasm.wasmHash}
                head={8}
                tail={8}
              />
            </div>
          </div>
        </section>

        {/* Factory Bound-Salt Predictor */}
        <section
          className="p-5"
          style={{ backgroundColor: "var(--engine-surface)", border: "1px solid var(--engine-rule)" }}
        >
          <h2 className="font-ledger-serif text-[18px] font-semibold">
            Anti-squatting address binding (predict_address)
          </h2>
          <p className="mt-1 text-[13px]" style={{ color: "var(--engine-ink-2)" }}>
            The factory hashes your salt, passkey, offline key, policy and lifeboat address together before deployment so an attacker cannot pre-deploy your target address with different keys. This form fills in a placeholder offline key and credential ID, so the result is an example and not the address of the vault you have open.
          </p>
          <div className="mt-3 flex flex-wrap items-center gap-3">
            <input
              type="text"
              value={saltPreview}
              onChange={(e) => void handlePredict(e.target.value)}
              aria-label="User salt hex"
              className="w-64 px-3 py-1.5 font-ledger-mono text-[12px]"
              style={{
                backgroundColor: "var(--engine-bg)",
                border: "1px solid var(--engine-rule)",
                color: "var(--engine-ink)",
                borderRadius: "var(--r-control)",
              }}
            />
            <button
              type="button"
              onClick={() => void handlePredict(saltPreview)}
              className="px-3 py-1.5 text-[12px] font-medium"
              style={{
                backgroundColor: "var(--engine-surface-2)",
                border: "1px solid var(--engine-rule)",
                borderRadius: "var(--r-control)",
              }}
            >
              Predict vault address
            </button>
            {predictedAddr && (
              <div className="flex items-center gap-2">
                <AddressChip surface="inspector" value={predictedAddr} head={7} tail={7} />
                {isMock && (
                  <span className="text-[12px]" style={{ color: "var(--engine-ink-3)" }}>
                    (simulated)
                  </span>
                )}
              </div>
            )}
          </div>
          {predictError && (
            <p role="alert" className="mt-2 text-[12px]" style={{ color: "var(--engine-refused)" }}>
              Address prediction failed: {predictError}
            </p>
          )}
        </section>

        {/* Single-Source Policy Matrix */}
        <section>
          <h2 className="font-ledger-serif text-[20px] font-semibold">
            Authorization policy matrix (policy-matrix.json)
          </h2>
          <div
            tabIndex={0}
            role="region"
            aria-label="Authorization policy matrix"
            className="mt-3 overflow-x-auto border border-[var(--engine-rule)]"
          >
            <table className="w-full min-w-[700px] border-collapse text-left text-[13px]">
              <thead>
                <tr
                  className="border-b border-[var(--engine-rule)]"
                  style={{ backgroundColor: "var(--engine-surface)" }}
                >
                  <th className="px-3.5 py-2.5 font-medium">Action / Context</th>
                  <th className="px-3 py-2.5 font-medium">No key</th>
                  <th className="px-3 py-2.5 font-medium">Passkey only</th>
                  <th className="px-3 py-2.5 font-medium">Offline ML-DSA</th>
                  <th className="px-3 py-2.5 font-medium">Both keys</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-[var(--engine-rule)]">
                {POLICY_MATRIX_ROWS.map((row) => (
                  <tr key={row.id} style={{ backgroundColor: "var(--engine-bg)" }}>
                    <td className="px-3.5 py-2 font-medium">
                      <div>{row.action}</div>
                      <div className="text-[12px]" style={{ color: "var(--engine-ink-3)" }}>
                        {row.notes}
                      </div>
                    </td>
                    {[row.none, row.passkey_only, row.offline_only, row.both_keys].map((cell, idx) => (
                      <td
                        key={idx}
                        className="px-3 py-2 font-ledger-mono text-[12px]"
                        style={{
                          color: cell === "OK" ? "var(--engine-posted)" : "var(--engine-ink-2)",
                        }}
                      >
                        {cell}
                      </td>
                    ))}
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </section>

        {/* Testnet Proof Ledger */}
        <section>
          <div className="flex flex-wrap items-center justify-between gap-3">
            <h2 className="font-ledger-serif text-[20px] font-semibold">
              Recorded Testnet proof ledger ({manifest.proofs.length})
            </h2>
            <div
              className="flex border border-[var(--engine-rule)] p-0.5 text-[12px]"
              style={{ backgroundColor: "var(--engine-surface)" }}
            >
              {(["ALL", "ON_CHAIN_TX", "POLICY_BLOCK"] as const).map((tab) => (
                <button
                  key={tab}
                  type="button"
                  aria-pressed={proofFilter === tab}
                  onClick={() => setProofFilter(tab)}
                  className="px-2.5 py-1 font-medium"
                  style={{
                    backgroundColor:
                      proofFilter === tab ? "var(--engine-surface-2)" : "transparent",
                    color:
                      proofFilter === tab ? "var(--engine-ink)" : "var(--engine-ink-2)",
                  }}
                >
                  {tab === "ALL" ? "All" : tab === "ON_CHAIN_TX" ? "On-chain tx" : "Refused tx"}
                </button>
              ))}
            </div>
          </div>

          <div className="mt-3 divide-y divide-[var(--engine-rule)] border-y border-[var(--engine-rule)]">
            {filteredProofs.map((item) => (
              <div
                key={item.step}
                className="flex flex-col items-start justify-between gap-2 py-3 text-[13px] sm:flex-row sm:items-center"
              >
                <div className="flex min-w-0 items-start gap-3">
                  <span className="font-ledger-mono tnum" style={{ color: "var(--engine-ink-3)" }}>
                    #{String(item.step).padStart(2, "0")}
                  </span>
                  <div>
                    <div className="font-medium">{item.label}</div>
                    <div style={{ color: "var(--engine-ink-2)" }}>{item.summary}</div>
                  </div>
                </div>

                <a
                  href={item.explorerUrl}
                  target="_blank"
                  rel="noreferrer"
                  className="inline-flex shrink-0 items-center gap-1.5 px-2.5 py-1 font-ledger-mono text-[12px]"
                  style={{
                    backgroundColor: "var(--engine-surface)",
                    border: `1px solid ${
                      item.category === "POLICY_BLOCK"
                        ? "var(--engine-refused)"
                        : "var(--engine-rule)"
                    }`,
                    color:
                      item.category === "POLICY_BLOCK"
                        ? "var(--engine-refused)"
                        : "var(--engine-posted)",
                    borderRadius: "var(--r-control)",
                  }}
                >
                  <span>
                    {item.category === "POLICY_BLOCK"
                      ? `Failed #${item.errorCode} ${item.errorName}`
                      : `Ledger ${new Intl.NumberFormat("en-US").format(item.ledger)}`}
                  </span>
                  <ArrowSquareOut size={12} />
                </a>
              </div>
            ))}
          </div>
        </section>

        {/* Raw get_status JSON */}
        <section>
          <h2 className="font-ledger-serif text-[18px] font-semibold">
            Raw get_status() snapshot
          </h2>
          <pre
            tabIndex={0}
            role="region"
            aria-label="Raw get_status() snapshot"
            className="mt-2 overflow-x-auto p-4 font-ledger-mono text-[12px] leading-relaxed"
            style={{
              backgroundColor: "var(--engine-surface)",
              border: "1px solid var(--engine-rule)",
              color: "var(--engine-ink-2)",
            }}
          >
            {JSON.stringify(
              snapshot.status,
              (_k, v) => (typeof v === "bigint" ? v.toString() : v),
              2,
            )}
          </pre>
        </section>
      </div>
    </div>
  );
}

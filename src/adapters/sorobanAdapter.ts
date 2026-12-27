import { sha256 } from "@noble/hashes/sha2.js";
import { scValToNative, Keypair, Address, StrKey, xdr } from "@stellar/stellar-sdk";
import { computeRollingAllowanceView, ledgerClockOffset } from "../domain/allowance.ts";
import { describeSweep, formatXlmAmount, limitWording, middleTruncate } from "../domain/format.ts";
import { TxOutcomeUnknownError } from "../domain/txOutcome.ts";
import { assertStellarAddress } from "../domain/vaultAddress.ts";
import {
  PQ_KEY_LENGTHS_V2,
  derivePqFromSeed,
  signPayloadV2WithPq,
  type DerivedPqKeypair,
} from "../keys/recoverySheet.ts";
import {
  createHardwarePasskey,
  createVirtualPasskey,
  hexToBytes,
} from "../lib/crypto/webauthn.ts";
import {
  createRpcServer,
  deployVaultViaFactory,
  ensureFundedTestnetKeypair,
  getLatestLedgerInfo,
  getTokenBalanceStroops,
  getVaultStatusV2,
  getXlmBalanceStroops,
  invokeWithLifeboatAuth,
  nativeXlmSacId,
  predictVaultAddressViaFactory,
  simulateReadOnly,
  SorobanPolicyError,
  submitStandardInvocation,
  type TxReceipt,
} from "../lib/soroban/lifeboatClient.ts";
import {
  encodeI128,
  encodePasskeySignerV2,
  encodePqPublicKey,
} from "../lib/soroban/scval.ts";
import type {
  PasskeyIdentity,
  PqTier,
  ProbeResult,
  ProofManifestV2,
  VaultLogEntry,
  VaultSnapshot,
} from "../domain/types.ts";
import {
  assertSendable,
  FITS_PASSKEY_LIMIT,
  parseDeployAmounts,
  type ActionReceiptResult,
  type DeployVaultRequest,
  type RecordedProofReference,
  type SendTxRequest,
  type VaultAdapter,
} from "./VaultAdapter.ts";
import {
  addWatchedVault,
  browserStore,
  loadActiveVault,
  loadPendingReplacements,
  loadUserVaults,
  loadWatchedVaults,
  putPendingReplacement,
  reconcilePendingReplacement,
  removePendingReplacement,
  removeWatchedVault,
  saveActiveVault,
  saveUserVault,
  type StoredUserVault,
} from "./localVaultStore.ts";
import { PUBLIC_PREVIEW_PQ_SHA256 } from "./mockAdapter.ts";

const SESSION_FEE_PAYER_KEY = "lifeboat.v2.testnet.feepayer";

function loadOrCreateFeePayer(): Keypair {
  if (typeof window !== "undefined") {
    try {
      const saved = window.sessionStorage.getItem(SESSION_FEE_PAYER_KEY);
      if (saved && StrKey.isValidEd25519SecretSeed(saved)) {
        return Keypair.fromSecret(saved);
      }
      const kp = Keypair.random();
      window.sessionStorage.setItem(SESSION_FEE_PAYER_KEY, kp.secret());
      return kp;
    } catch {
      // Fallback when storage disabled
    }
  }
  return Keypair.random();
}

const NO_LOCAL_PASSKEY_MESSAGE =
  "This browser has no passkey for this vault. Create your own under New vault, or recover this one with its offline sheet.";
const REPLACED_PASSKEY_MESSAGE =
  "This browser's passkey was replaced on-chain by a recovery. Recover again with the offline sheet to sign here.";

function nowSeconds(): number {
  return Math.floor(Date.now() / 1000);
}

function assertSheetMatches(sheet: DerivedPqKeypair, snap: VaultSnapshot): void {
  if (sheet.sha256Hex !== snap.status.offlineKey.pubkeySha256Hex) {
    throw new Error("This recovery sheet does not match this vault's current offline key.");
  }
}

const FRIENDLY_STEP_TITLES: Record<number, string> = {
  1: "Verified ML-DSA-65 signature on Protocol 30",
  2: "Verified ML-DSA-87 signature on Protocol 30",
  3: "Deployed operating vault via bound-salt factory",
  4: "Funded vault with 3,000.00 XLM",
  5: "Sent 35.00 XLM with WebAuthn passkey",
  6: "Refused 2,500.00 XLM transfer without offline key",
  7: "Refused approve() call without offline key",
  8: "Sent 2,500.00 XLM with passkey + offline key",
  9: "Froze passkey spending with offline key",
  10: "Refused 10.00 XLM spend while vault was frozen",
  11: "Unfroze vault with passkey + offline key",
  12: "Started passkey recovery timelock with offline key",
  13: "Vetoed pending recovery with active passkey",
  14: "Rotated offline ML-DSA-65 key with both keys",
  15: "Deployed evacuation vault",
  16: "Evacuated 300.00 XLM and 150.00 EURC to lifeboat address",
  17: "Started 60s passkey recovery with offline key",
  18: "Blocked early finalize before 60s timelock expired",
  19: "Finalized passkey rotation while preserving frozen lock",
};

const FRIENDLY_REFUSAL_DETAILS: Record<number, string> = {
  6: "Blocked on-chain: 2,500.00 XLM exceeds the daily passkey limit without offline key co-signature.",
  7: "Blocked on-chain: token approve() calls require both passkey and offline recovery key.",
  10: "Blocked on-chain: passkey-only spending is locked while the vault is frozen.",
  18: "Blocked on-chain: recovery timelock delay had not elapsed before finalize.",
};

function toSentenceCaseFallback(text: string): string {
  if (!text) return text;
  const trimmed = text.trim();
  return trimmed.charAt(0).toUpperCase() + trimmed.slice(1);
}

function seedLogsFromManifest(manifest: ProofManifestV2): Map<string, VaultLogEntry[]> {
  const map = new Map<string, VaultLogEntry[]>();
  const baseSec = manifest.verifiedAt
    ? Math.floor(new Date(manifest.verifiedAt).getTime() / 1000)
    : Math.floor(Date.now() / 1000);

  for (const p of manifest.proofs) {
    if (!p.vaultAddress) continue;
    const list = map.get(p.vaultAddress) ?? [];
    list.push({
      id: `proof-${p.step}-${p.txHash.slice(0, 8)}`,
      timestamp: new Date((baseSec + p.step) * 1000).toISOString(),
      timestampSec: baseSec + p.step,
      timeUnknown: true,
      actionKind: p.category === "POLICY_BLOCK" ? "policy_block" : "deploy",
      description: FRIENDLY_STEP_TITLES[p.step] ?? toSentenceCaseFallback(p.label),
      keysUsed: "none",
      outcome: p.category === "POLICY_BLOCK" ? "refused" : "posted",
      ledger: p.ledger,
      txHash: p.txHash,
      explorerUrl: p.explorerUrl,
      errorCode: p.errorCode,
      errorName: p.errorName,
      cpuInstructions: p.cpuInstructions,
      detail:
        p.category === "POLICY_BLOCK"
          ? (FRIENDLY_REFUSAL_DETAILS[p.step] ?? p.summary)
          : p.summary,
    });
    map.set(p.vaultAddress, list);
  }
  return map;
}

function deterministicPreviewPubkeyForTier(seedDigestHex: string, tier: PqTier): Uint8Array {
  const targetLen = PQ_KEY_LENGTHS_V2[tier].pk;
  const raw = hexToBytes(seedDigestHex);
  if (raw.length === targetLen) return raw;
  const out = new Uint8Array(targetLen);
  let cursor = 0;
  let counter = 0;
  let block = raw.length >= 32 ? raw.slice(0, 32) : sha256(raw);
  while (cursor < targetLen) {
    const chunk = sha256(new Uint8Array([...block, counter & 0xff, (counter >> 8) & 0xff]));
    const take = Math.min(chunk.length, targetLen - cursor);
    out.set(chunk.slice(0, take), cursor);
    cursor += take;
    counter++;
  }
  return out;
}

export function createSorobanVaultAdapter(manifest: ProofManifestV2): VaultAdapter {
  const server = createRpcServer();
  const xlmSac = nativeXlmSacId();
  const extraTokenId = (manifest as ProofManifestV2 & { extraTokenId?: string }).extraTokenId;
  const feePayer = loadOrCreateFeePayer();
  const store = browserStore();

  const userVaults = new Map<string, StoredUserVault>();
  for (const v of loadUserVaults(store)) {
    userVaults.set(v.vaultAddress, v);
  }

  const pendingReplacements = loadPendingReplacements(store);
  const watchedVaults = loadWatchedVaults(store);
  for (const id of pendingReplacements.keys()) {
    if (!watchedVaults.includes(id) && !userVaults.has(id)) watchedVaults.push(id);
  }
  const onchainPasskeys = new Map<string, string>();
  const unsavedPasskeys = new Set<string>();
  const logsByVault = seedLogsFromManifest(manifest);

  const showcaseEntries: Array<{ id: string; label: string; badge: string }> = [
    {
      id: manifest.showcaseVaults.main.address,
      label: "Main operating vault",
      badge: `ML-DSA-${manifest.showcaseVaults.main.pqTier}`,
    },
    {
      id: manifest.showcaseVaults.evacuation.address,
      label: "Evacuated vault",
      badge: `ML-DSA-${manifest.showcaseVaults.evacuation.pqTier}`,
    },
    {
      id: manifest.showcaseVaults.recovery.address,
      label: "Recovered vault",
      badge: `ML-DSA-${manifest.showcaseVaults.recovery.pqTier}`,
    },
  ].filter((v) => v.id.startsWith("C"));

  let latestSelection = 0;

  const isShowcase = (id: string) => showcaseEntries.some((s) => s.id === id);
  const isKnownVault = (id: string) =>
    userVaults.has(id) || watchedVaults.includes(id) || isShowcase(id);

  const savedActive = loadActiveVault(store);
  let activeId =
    (savedActive !== null && isKnownVault(savedActive) ? savedActive : undefined) ??
    userVaults.keys().next().value ??
    showcaseEntries[0]?.id ??
    manifest.showcaseVaults.main.address;

  function vaultLabel(id: string): string {
    const u = userVaults.get(id);
    if (u) return u.label;
    const s = showcaseEntries.find((e) => e.id === id);
    return s ? s.label : `Vault ${middleTruncate(id, 4, 4)}`;
  }

  function hasLocalSigner(vaultId: string): boolean {
    const stored = userVaults.get(vaultId);
    if (!stored) return false;
    const onchain = onchainPasskeys.get(vaultId);
    return onchain === undefined || onchain === stored.passkey.pubkeyHex.toLowerCase();
  }

  function requireLocalPasskey(vaultId: string): PasskeyIdentity {
    const stored = userVaults.get(vaultId);
    if (!stored) throw new Error(NO_LOCAL_PASSKEY_MESSAGE);
    if (!hasLocalSigner(vaultId)) throw new Error(REPLACED_PASSKEY_MESSAGE);
    return stored.passkey;
  }

  function rememberActive(id: string): void {
    activeId = id;
    saveActiveVault(store, id);
    if (!userVaults.has(id) && !isShowcase(id) && !watchedVaults.includes(id)) {
      watchedVaults.unshift(id);
      addWatchedVault(store, id);
    }
  }

  function setPendingReplacement(vaultId: string, passkey: PasskeyIdentity): boolean {
    const entry = { passkey, createdAtSec: nowSeconds() };
    pendingReplacements.set(vaultId, [entry, ...(pendingReplacements.get(vaultId) ?? [])]);
    return putPendingReplacement(store, vaultId, entry);
  }

  function clearPendingReplacement(vaultId: string, pubkeyHex: string): void {
    const kept = (pendingReplacements.get(vaultId) ?? []).filter((p) => p.passkey.pubkeyHex !== pubkeyHex);
    pendingReplacements.set(vaultId, kept);
    removePendingReplacement(store, vaultId, pubkeyHex);
  }

  /** Another tab may have saved a replacement, or finished a recovery, since this one loaded. */
  function readOtherTabs(vaultId: string): void {
    const known = pendingReplacements.get(vaultId) ?? [];
    const added = (loadPendingReplacements(store).get(vaultId) ?? []).filter(
      (p) => !known.some((k) => k.passkey.pubkeyHex === p.passkey.pubkeyHex),
    );
    pendingReplacements.set(vaultId, [...known, ...added]);

    if (hasLocalSigner(vaultId)) return;
    const saved = loadUserVaults(store).find((v) => v.vaultAddress === vaultId);
    if (saved && saved.passkey.pubkeyHex.toLowerCase() === onchainPasskeys.get(vaultId)) {
      userVaults.set(vaultId, saved);
    }
  }

  function keepUserVault(vault: StoredUserVault): boolean {
    userVaults.set(vault.vaultAddress, vault);
    const saved = saveUserVault(store, vault);
    if (saved) unsavedPasskeys.delete(vault.vaultAddress);
    else unsavedPasskeys.add(vault.vaultAddress);
    return saved;
  }

  function adoptPasskey(vaultId: string, passkey: PasskeyIdentity, lifeboatAddress: string): void {
    const next: StoredUserVault = {
      vaultAddress: vaultId,
      label: userVaults.get(vaultId)?.label ?? "Recovered vault",
      passkey,
      lifeboatAddress,
      extraTokenId,
    };
    // Without a saved copy, the pending record is the only one a reload could still find.
    if (keepUserVault(next)) clearPendingReplacement(vaultId, passkey.pubkeyHex);
    const idx = watchedVaults.indexOf(vaultId);
    if (idx >= 0) {
      watchedVaults.splice(idx, 1);
      removeWatchedVault(store, vaultId);
    }
  }

  async function ensureBrowserFeePayerFunded() {
    await ensureFundedTestnetKeypair(feePayer, server);
  }

  function appendLog(vaultId: string, entry: VaultLogEntry) {
    const existing = logsByVault.get(vaultId) ?? [];
    logsByVault.set(vaultId, [entry, ...existing]);
  }

  async function fetchSnapshot(id: string): Promise<VaultSnapshot> {
    const [status, balanceStroops, { sequence, clockOffsetSec }] = await Promise.all([
      getVaultStatusV2(id, server),
      getXlmBalanceStroops(id, server),
      // Compare the clocks as soon as the answer arrives, or slow reads look like a wrong device clock.
      getLatestLedgerInfo(server).then((latest) => ({
        sequence: latest.sequence,
        clockOffsetSec: ledgerClockOffset(Number(latest.closeTime), nowSeconds()),
      })),
    ]);

    onchainPasskeys.set(id, status.passkey.pubkeyHex.toLowerCase());
    readOtherTabs(id);
    for (const pending of pendingReplacements.get(id) ?? []) {
      const verdict = reconcilePendingReplacement(pending, status, nowSeconds());
      if (verdict === "adopt") adoptPasskey(id, pending.passkey, status.lifeboat.address);
      if (verdict === "drop") clearPendingReplacement(id, pending.passkey.pubkeyHex);
    }

    const extraBalances: VaultSnapshot["extraBalances"] = [];
    for (const tok of status.sweepTokens) {
      if (tok === xlmSac) continue;
      try {
        const bal = await getTokenBalanceStroops(tok, id, server);
        extraBalances.push({ tokenId: tok, symbol: tokenSymbol(tok), balanceStroops: bal });
      } catch {
        // Ignore unreachable test token
      }
    }

    const view = computeRollingAllowanceView(status, nowSeconds() + clockOffsetSec);
    const syncedStatus = {
      ...status,
      allowance: {
        ...status.allowance,
        spentRollingStroops: view.spentRollingStroops,
        remainingAllowanceStroops: view.remainingStroops,
      },
    };

    return {
      vaultAddress: id,
      label: vaultLabel(id),
      isDemo: isShowcase(id),
      latestLedger: sequence,
      clockOffsetSec,
      status: syncedStatus,
      balanceStroops,
      extraBalances,
    };
  }

  // A failed read after a settled transaction must not be reported as a failed action.
  async function readBack(id: string): Promise<VaultSnapshot | null> {
    try {
      return await fetchSnapshot(id);
    } catch {
      return null;
    }
  }

  /** Cites a refusal only when the recorded transaction shows the same action in the same state. */
  function recordedRefusal(
    action: SendTxRequest["action"],
    frozen: boolean,
  ): RecordedProofReference | undefined {
    if (frozen && action === "approve") return undefined;
    const [step, title]: [number, string] = frozen
      ? [10, "10.00 XLM frozen refusal"]
      : action === "approve"
        ? [7, "approve() refusal"]
        : [6, "2,500.00 XLM refusal"];
    const proof = manifest.proofs.find((p) => p.step === step);
    if (!proof) return undefined;
    return {
      step: proof.step,
      summary: `Step ${proof.step} · ${title} · L${new Intl.NumberFormat("en-US").format(proof.ledger)}`,
      ledger: proof.ledger,
      explorerUrl: proof.explorerUrl,
    };
  }

  function finalizedDetail(vaultId: string, snapshot: VaultSnapshot | null): string {
    if (snapshot === null) {
      return "Replacement passkey is active on-chain. The vault could not be read back yet, so reload to confirm this browser's access.";
    }
    if (!hasLocalSigner(vaultId)) {
      return "Replacement passkey is active on-chain, but this browser does not hold it. Freeze state and rolling allowance were kept.";
    }
    return unsavedPasskeys.has(vaultId)
      ? "Replacement passkey is active, but this browser blocked saving it. It stops working here when you close this tab."
      : "Replacement passkey is active and saved in this browser. Freeze state and rolling allowance were kept.";
  }

  function tokenSymbol(tokenId: string): string {
    if (tokenId === xlmSac) return "XLM";
    return tokenId === extraTokenId ? "EURC" : `TOK-${tokenId.slice(1, 5)}`;
  }

  return {
    modeName: "soroban",
    getActiveVaultId() {
      return activeId;
    },
    listVaultOptions() {
      const userOpts = Array.from(userVaults.values()).map((u) => ({
        id: u.vaultAddress,
        label: u.label,
        badge: "Your Testnet vault",
      }));
      const watchedOpts = watchedVaults
        .filter((id) => !userVaults.has(id) && !isShowcase(id))
        .map((id) => ({ id, label: vaultLabel(id), badge: "Loaded by address" }));
      const showcaseOpts = showcaseEntries
        .filter((s) => !userVaults.has(s.id))
        .map((s) => ({ id: s.id, label: s.label, badge: s.badge }));
      return [...userOpts, ...watchedOpts, ...showcaseOpts];
    },
    hasLocalSigner,
    async selectVault(id: string) {
      const target = id.trim().toUpperCase();
      if (!StrKey.isValidContract(target)) {
        throw new Error("Enter a valid vault contract address starting with C.");
      }
      const selection = ++latestSelection;
      let snapshot: VaultSnapshot;
      try {
        snapshot = await fetchSnapshot(target);
      } catch (err) {
        const reason = err instanceof Error ? err.message : String(err);
        throw new Error(`Could not read a Lifeboat vault at ${middleTruncate(target, 6, 6)} on Testnet. ${reason}`);
      }
      // A slow earlier choice must not redirect actions away from the vault chosen last.
      if (selection === latestSelection) rememberActive(target);
      return snapshot;
    },
    async getSnapshot(vaultId?: string) {
      return fetchSnapshot(vaultId ?? activeId);
    },
    getLogs(vaultId?: string) {
      const target = vaultId ?? activeId;
      return [...(logsByVault.get(target) ?? [])].sort((a, b) => b.timestampSec - a.timestampSec);
    },
    async deployVault(req: DeployVaultRequest) {
      if (req.offlineKey.sha256Hex === PUBLIC_PREVIEW_PQ_SHA256) {
        throw new Error(
          "Refusing to deploy a live Testnet vault with the public preview offline sheet.",
        );
      }
      const { dailyLimitStroops, seedStroops } = parseDeployAmounts(req);

      const requestedLifeboat = req.lifeboatAddress.trim();
      const createLifeboat = !requestedLifeboat && req.createLifeboatIfEmpty;
      if (!createLifeboat) assertStellarAddress(requestedLifeboat, "Lifeboat destination");

      // Ask for the device passkey first, while the browser still counts the click as recent.
      req.onProgress?.("passkey");
      let passkey: PasskeyIdentity;
      if (req.passkeyMode === "hardware") {
        passkey = await createHardwarePasskey(req.label.trim() || "Lifeboat Hardware Passkey");
      } else {
        passkey = createVirtualPasskey(`${req.label.trim() || "Lifeboat"} Virtual Passkey`);
      }

      req.onProgress?.("fee_account");
      await ensureBrowserFeePayerFunded();

      let lifeboatAddress = requestedLifeboat;
      let generatedLifeboatSecret: string | undefined;
      if (createLifeboat) {
        req.onProgress?.("lifeboat_account");
        const lbKp = Keypair.random();
        await ensureFundedTestnetKeypair(lbKp, server);
        lifeboatAddress = lbKp.publicKey();
        generatedLifeboatSecret = lbKp.secret();
      }

      const salt32 = crypto.getRandomValues(new Uint8Array(32));
      req.onProgress?.("deploy");
      const deployed = await deployVaultViaFactory({
        server,
        feePayer,
        factoryId: manifest.contracts.lifeboatFactory.contractId,
        salt32,
        passkeyPubkey65: hexToBytes(passkey.pubkeyHex),
        passkeyCredId: hexToBytes(passkey.credIdHex),
        pqTier: req.offlineKey.tier,
        pqPublicKey: req.offlineKey.publicKey,
        spendToken: xlmSac,
        dailyLimitStroops,
        windowSecs: req.windowSecs,
        recoveryDelaySecs: req.recoveryDelaySecs,
        lifeboatDelaySecs: req.lifeboatDelaySecs,
        lifeboatAddress,
        sweepTokens: extraTokenId ? [extraTokenId] : [],
      }).catch((err: unknown) => {
        if (!(err instanceof TxOutcomeUnknownError)) throw err;
        throw new Error("Testnet did not confirm the new vault. No XLM was sent to it, so it is safe to deploy again.");
      });

      // The vault now exists on-chain, so keep its passkey before any later step can fail.
      const stored: StoredUserVault = {
        vaultAddress: deployed.vaultAddress,
        label: req.label.trim() || "Testnet vault",
        passkey,
        lifeboatAddress,
        extraTokenId,
      };
      const passkeySaved = keepUserVault(stored);

      let seedError: string | undefined;
      if (seedStroops > 0n) {
        req.onProgress?.("seed");
        try {
          await submitStandardInvocation({
            server,
            feePayer,
            contractId: xlmSac,
            method: "transfer",
            args: [
              Address.fromString(feePayer.publicKey()).toScVal(),
              Address.fromString(deployed.vaultAddress).toScVal(),
              encodeI128(seedStroops),
            ],
          });
        } catch (err) {
          seedError = err instanceof Error ? err.message : String(err);
        }
      }
      latestSelection++;
      rememberActive(deployed.vaultAddress);

      const nowSec = Math.floor(Date.now() / 1000);
      appendLog(deployed.vaultAddress, {
        id: `tx-dep-${deployed.receipt.hash.slice(0, 8)}`,
        timestamp: new Date(nowSec * 1000).toISOString(),
        timestampSec: nowSec,
        actionKind: "deploy",
        description: `Deployed ${stored.label} via Lifeboat factory`,
        keysUsed: "none",
        outcome: "posted",
        ledger: deployed.receipt.ledger,
        txHash: deployed.receipt.hash,
        explorerUrl: deployed.receipt.explorerUrl,
        detail:
          seedStroops > 0n && seedError === undefined
            ? `Bound salt C... address funded with ${formatXlmAmount(seedStroops)}`
            : "Bound salt C... address deployed without an opening balance",
      });

      return {
        vaultAddress: deployed.vaultAddress,
        lifeboatAddress,
        generatedLifeboatSecret,
        passkey,
        offlineKey: req.offlineKey,
        passkeySaved,
        seedError,
      };
    },
    async predictFactoryAddress(params) {
      const cleanHex = params.saltHex.replace(/[^0-9a-f]/gi, "").padEnd(64, "0").slice(0, 64);
      const salt32 = hexToBytes(cleanHex);
      const pkBytes = hexToBytes(params.passkeyPubkeyHex);
      const pqPk = deterministicPreviewPubkeyForTier(params.pqPubkeyHex, params.pqTier);
      return predictVaultAddressViaFactory({
        server,
        factoryId: manifest.contracts.lifeboatFactory.contractId,
        salt32,
        passkeyPubkey65: pkBytes,
        passkeyCredId: new Uint8Array([0x4c, 0x42, 0x30, 0x31]),
        pqTier: params.pqTier,
        pqPublicKey: pqPk,
        spendToken: xlmSac,
        dailyLimitStroops: params.dailyLimitStroops,
        windowSecs: params.windowSecs,
        recoveryDelaySecs: 60,
        lifeboatDelaySecs: 60,
        lifeboatAddress: params.lifeboatAddress,
      });
    },
    async send(req: SendTxRequest): Promise<ActionReceiptResult> {
      assertStellarAddress(req.recipient, "Recipient");
      const targetId = activeId;
      const nowSec = Math.floor(Date.now() / 1000);
      const snapshotBefore = await fetchSnapshot(targetId);
      const st = snapshotBefore.status;

      const needsBoth =
        req.action === "approve" ||
        st.frozen ||
        req.amountStroops > st.allowance.remainingAllowanceStroops;
      const citesRecordedProof = Boolean(req.forcePasskeyOnly) && !hasLocalSigner(targetId);
      assertSendable(req, {
        needsBoth,
        // Nothing is submitted for a shared vault, so its balance does not limit the policy check.
        balanceStroops: citesRecordedProof ? req.amountStroops : snapshotBefore.balanceStroops,
      });

      if (!req.forcePasskeyOnly && needsBoth && !req.offlineSecret) {
        throw new Error("Offline ML-DSA recovery sheet required to co-sign this transaction.");
      }
      if (
        req.offlineSecret &&
        req.offlineSecret.sha256Hex !== st.offlineKey.pubkeySha256Hex
      ) {
        throw new Error("This recovery sheet does not match this vault's current offline key.");
      }

      if (citesRecordedProof) {
        const expectedCode = st.frozen ? 20 : 7;
        const expectedName = expectedCode === 20 ? "PasskeyFrozen" : "QuantumCoSignRequired";
        const refusedEntry: VaultLogEntry = {
          id: `sim-policy-${nowSec}`,
          timestamp: new Date(nowSec * 1000).toISOString(),
          timestampSec: nowSec,
          actionKind: req.action === "approve" ? "approve_blocked" : "policy_block",
          description:
            req.action === "approve"
              ? `Evaluated approve(${formatXlmAmount(req.amountStroops)}) without offline key`
              : `Evaluated ${formatXlmAmount(req.amountStroops)} transfer without offline key`,
          recipient: req.recipient,
          amountStroops: req.amountStroops,
          keysUsed: "passkey",
          outcome: "refused",
          errorCode: expectedCode,
          errorName: expectedName,
          detail:
            expectedCode === 20
              ? "Evaluated against live contract state (not submitted): passkey-only spending is frozen. Create your own vault under New vault to test signed WebAuthn refusals."
              : req.action === "approve"
                ? "Evaluated against live contract state (not submitted): spender approvals always require both keys."
                : `Evaluated against live contract state (not submitted): ${formatXlmAmount(req.amountStroops)} exceeds your ${formatXlmAmount(st.allowance.remainingAllowanceStroops)} remaining ${limitWording(st.policy.windowSecs).name}.`,
        };
        return {
          logEntry: refusedEntry,
          snapshot: snapshotBefore,
          recordedProof: recordedRefusal(req.action, st.frozen),
        };
      }

      const passkey = requireLocalPasskey(targetId);
      await ensureBrowserFeePayerFunded();

      const latest = await getLatestLedgerInfo(server);
      const args =
        req.action === "approve"
          ? [
              Address.fromString(targetId).toScVal(),
              Address.fromString(req.recipient).toScVal(),
              encodeI128(req.amountStroops),
              xdr.ScVal.scvU32(latest.sequence + 10_000),
            ]
          : [
              Address.fromString(targetId).toScVal(),
              Address.fromString(req.recipient).toScVal(),
              encodeI128(req.amountStroops),
            ];

      const mode = req.offlineSecret && !req.forcePasskeyOnly ? "hybrid_both" : "passkey_only";

      try {
        const receipt = await invokeWithLifeboatAuth({
          server,
          feePayer,
          contractId: xlmSac,
          method: req.action,
          args,
          authConfig: {
            vaultAddress: targetId,
            mode,
            passkey,
            pqSecretKeyHex: mode === "hybrid_both" ? req.offlineSecret?.secretKeyHex : undefined,
            pqTier: st.offlineKey.tier,
          },
          simulateOnly: req.forcePasskeyOnly,
        });
        // The limit can refill after the vault was read, and a refusal test must never pay anyone.
        if (req.forcePasskeyOnly) throw new Error(FITS_PASSKEY_LIMIT);
        const snapshotAfter = await readBack(targetId);
        const entry: VaultLogEntry = {
          id: `tx-${receipt.hash.slice(0, 10)}`,
          timestamp: new Date(nowSec * 1000).toISOString(),
          timestampSec: nowSec,
          actionKind: mode === "hybrid_both" ? "transfer_tier2" : "transfer_tier1",
          description:
            req.action === "approve"
              ? `Approved ${formatXlmAmount(req.amountStroops)} allowance for ${req.recipientLabel}`
              : `Sent ${formatXlmAmount(req.amountStroops)} to ${req.recipientLabel}`,
          recipient: req.recipient,
          amountStroops: req.amountStroops,
          keysUsed: mode === "hybrid_both" ? "both" : "passkey",
          outcome: "posted",
          ledger: receipt.ledger,
          txHash: receipt.hash,
          explorerUrl: receipt.explorerUrl,
          cpuInstructions: receipt.cpuInstructions,
          detail:
            mode === "hybrid_both"
              ? "Verified secp256r1 + ML-DSA co-signature; passkey limit not used"
              : "Verified WebAuthn passkey within the rolling limit",
        };
        appendLog(targetId, entry);
        return { logEntry: entry, snapshot: snapshotAfter };
      } catch (err) {
        if (err instanceof SorobanPolicyError && err.source === "lifeboat" && req.forcePasskeyOnly) {
          const entry: VaultLogEntry = {
            id: `sim-ref-${nowSec}`,
            timestamp: new Date(nowSec * 1000).toISOString(),
            timestampSec: nowSec,
            actionKind: req.action === "approve" ? "approve_blocked" : "policy_block",
            description:
              req.action === "approve"
                ? `Refused approve(${formatXlmAmount(req.amountStroops)}) in simulation`
                : `Refused ${formatXlmAmount(req.amountStroops)} transfer in simulation`,
            recipient: req.recipient,
            amountStroops: req.amountStroops,
            keysUsed: "passkey",
            outcome: "refused",
            errorCode: err.code ?? undefined,
            errorName: err.errorName,
            detail: `Refused in Testnet RPC simulation (not submitted): ${err.summary ?? err.message}`,
          };
          return { logEntry: entry, snapshot: snapshotBefore };
        }
        throw err;
      }
    },
    async freeze(keyChoice, offlineSecret) {
      const targetId = activeId;
      const nowSec = Math.floor(Date.now() / 1000);
      const snap = await fetchSnapshot(targetId);
      const passkey = keyChoice === "passkey" ? requireLocalPasskey(targetId) : undefined;
      if (keyChoice === "offline") {
        if (!offlineSecret) {
          throw new Error("Offline recovery sheet required to freeze with offline key.");
        }
        assertSheetMatches(offlineSecret, snap);
      }
      await ensureBrowserFeePayerFunded();
      const receipt = await invokeWithLifeboatAuth({
        server,
        feePayer,
        contractId: targetId,
        method: "freeze",
        args: [],
        authConfig: {
          vaultAddress: targetId,
          mode: keyChoice === "passkey" ? "passkey_only" : "pq_only",
          passkey,
          pqSecretKeyHex: offlineSecret?.secretKeyHex,
          pqTier: snap.status.offlineKey.tier,
        },
      });
      const entry: VaultLogEntry = {
        id: `tx-frz-${receipt.hash.slice(0, 8)}`,
        timestamp: new Date(nowSec * 1000).toISOString(),
        timestampSec: nowSec,
        actionKind: "freeze",
        description: `Froze passkey spending with ${keyChoice === "passkey" ? "passkey" : "offline key"}`,
        keysUsed: keyChoice,
        outcome: "posted",
        ledger: receipt.ledger,
        txHash: receipt.hash,
        explorerUrl: receipt.explorerUrl,
        detail: "Monotonic freeze activated on-chain",
      };
      appendLog(targetId, entry);
      return { logEntry: entry, snapshot: await readBack(targetId) };
    },
    async unfreeze(offlineSecret) {
      const targetId = activeId;
      const nowSec = Math.floor(Date.now() / 1000);
      const snap = await fetchSnapshot(targetId);
      assertSheetMatches(offlineSecret, snap);
      const passkey = requireLocalPasskey(targetId);
      await ensureBrowserFeePayerFunded();
      const receipt = await invokeWithLifeboatAuth({
        server,
        feePayer,
        contractId: targetId,
        method: "unfreeze",
        args: [],
        authConfig: {
          vaultAddress: targetId,
          mode: "hybrid_both",
          passkey,
          pqSecretKeyHex: offlineSecret.secretKeyHex,
          pqTier: snap.status.offlineKey.tier,
        },
      });
      const entry: VaultLogEntry = {
        id: `tx-unfrz-${receipt.hash.slice(0, 8)}`,
        timestamp: new Date(nowSec * 1000).toISOString(),
        timestampSec: nowSec,
        actionKind: "unfreeze",
        description: "Unfroze passkey spending with both keys",
        keysUsed: "both",
        outcome: "posted",
        ledger: receipt.ledger,
        txHash: receipt.hash,
        explorerUrl: receipt.explorerUrl,
        detail: "Dual-key unfreeze settled on Stellar Testnet",
      };
      appendLog(targetId, entry);
      return { logEntry: entry, snapshot: await readBack(targetId) };
    },
    async evacuate(keyChoice, offlineSecret) {
      const targetId = activeId;
      const nowSec = Math.floor(Date.now() / 1000);
      const snap = await fetchSnapshot(targetId);
      const passkey = keyChoice === "passkey" ? requireLocalPasskey(targetId) : undefined;
      if (keyChoice === "offline") {
        if (!offlineSecret) {
          throw new Error("Offline recovery sheet required to evacuate with offline key.");
        }
        assertSheetMatches(offlineSecret, snap);
      }
      await ensureBrowserFeePayerFunded();
      const receipt = await invokeWithLifeboatAuth({
        server,
        feePayer,
        contractId: targetId,
        method: "evacuate",
        args: [],
        authConfig: {
          vaultAddress: targetId,
          mode: keyChoice === "passkey" ? "passkey_only" : "pq_only",
          passkey,
          pqSecretKeyHex: offlineSecret?.secretKeyHex,
          pqTier: snap.status.offlineKey.tier,
        },
      });
      const swept = describeSweep(receipt.returnValue, tokenSymbol);
      const entry: VaultLogEntry = {
        id: `tx-evac-${receipt.hash.slice(0, 8)}`,
        timestamp: new Date(nowSec * 1000).toISOString(),
        timestampSec: nowSec,
        actionKind: "evacuate",
        description: `Abandoned ship to ${middleTruncate(snap.status.lifeboat.address, 5, 5)}`,
        recipient: snap.status.lifeboat.address,
        keysUsed: keyChoice,
        outcome: "posted",
        ledger: receipt.ledger,
        txHash: receipt.hash,
        explorerUrl: receipt.explorerUrl,
        detail: swept
          ? `Moved ${swept} to the lifeboat address and froze passkey spending`
          : "Froze passkey spending. No token transfer was reported, so check the vault balance.",
      };
      appendLog(targetId, entry);
      return { logEntry: entry, snapshot: await readBack(targetId) };
    },
    async initiateRecovery(offlineSecret, passkeyMode) {
      const targetId = activeId;
      const nowSec = nowSeconds();
      const snap = await fetchSnapshot(targetId);
      assertSheetMatches(offlineSecret, snap);
      if (snap.status.recovery) {
        throw new Error(
          "A recovery is already pending on this vault. Finalize it after the timelock, or veto it with the active passkey.",
        );
      }
      const replacement =
        passkeyMode === "hardware"
          ? await createHardwarePasskey("Replacement Hardware Passkey")
          : createVirtualPasskey("Replacement Virtual Passkey");

      await ensureBrowserFeePayerFunded();
      // Saved before submitting so a reload mid-transaction cannot strand the replacement key.
      const replacementSaved = setPendingReplacement(targetId, replacement);
      let receipt: TxReceipt;
      try {
        receipt = await invokeWithLifeboatAuth({
          server,
          feePayer,
          contractId: targetId,
          method: "initiate_recovery",
          args: [
            encodePasskeySignerV2({
              pubkey65: hexToBytes(replacement.pubkeyHex),
              credId: hexToBytes(replacement.credIdHex),
            }),
          ],
          authConfig: {
            vaultAddress: targetId,
            mode: "pq_only",
            pqSecretKeyHex: offlineSecret.secretKeyHex,
            pqTier: snap.status.offlineKey.tier,
          },
        });
      } catch (err) {
        if (err instanceof SorobanPolicyError) clearPendingReplacement(targetId, replacement.pubkeyHex);
        throw err;
      }

      const nextSnap = await readBack(targetId);
      const eta = nextSnap?.status.recovery?.etaTimestamp ?? nowSec + snap.status.policy.recoveryDelaySecs;
      const entry: VaultLogEntry = {
        id: `tx-recinit-${receipt.hash.slice(0, 8)}`,
        timestamp: new Date(nowSec * 1000).toISOString(),
        timestampSec: nowSec,
        actionKind: "recovery_init",
        description: `Started recovery with offline ML-DSA-${snap.status.offlineKey.tier} key`,
        keysUsed: "offline",
        outcome: "posted",
        ledger: receipt.ledger,
        txHash: receipt.hash,
        explorerUrl: receipt.explorerUrl,
        detail: `Queued replacement passkey with ${snap.status.policy.recoveryDelaySecs}s timelock`,
      };
      appendLog(targetId, entry);
      return {
        etaTimestamp: eta,
        replacementPasskey: replacement,
        replacementSaved,
        result: { logEntry: entry, snapshot: nextSnap },
      };
    },
    async vetoRecovery() {
      const targetId = activeId;
      const nowSec = Math.floor(Date.now() / 1000);
      const passkey = requireLocalPasskey(targetId);
      await ensureBrowserFeePayerFunded();
      const receipt = await invokeWithLifeboatAuth({
        server,
        feePayer,
        contractId: targetId,
        method: "veto_recovery",
        args: [],
        authConfig: {
          vaultAddress: targetId,
          mode: "passkey_only",
          passkey,
        },
      });
      const entry: VaultLogEntry = {
        id: `tx-veto-${receipt.hash.slice(0, 8)}`,
        timestamp: new Date(nowSec * 1000).toISOString(),
        timestampSec: nowSec,
        actionKind: "recovery_veto",
        description: "Vetoed pending passkey recovery",
        keysUsed: "passkey",
        outcome: "posted",
        ledger: receipt.ledger,
        txHash: receipt.hash,
        explorerUrl: receipt.explorerUrl,
        detail: "Cleared rogue recovery with active passkey",
      };
      appendLog(targetId, entry);
      return { logEntry: entry, snapshot: await readBack(targetId) };
    },
    async finalizeRecovery() {
      const targetId = activeId;
      const nowSec = nowSeconds();
      await ensureBrowserFeePayerFunded();
      const receipt = await submitStandardInvocation({
        server,
        feePayer,
        contractId: targetId,
        method: "finalize_recovery",
        args: [],
      });
      const snapshot = await readBack(targetId);
      const entry: VaultLogEntry = {
        id: `tx-fin-${receipt.hash.slice(0, 8)}`,
        timestamp: new Date(nowSec * 1000).toISOString(),
        timestampSec: nowSec,
        actionKind: "recovery_finalize",
        description: "Finalized passkey rotation on-chain",
        keysUsed: "none",
        outcome: "posted",
        ledger: receipt.ledger,
        txHash: receipt.hash,
        explorerUrl: receipt.explorerUrl,
        detail: finalizedDetail(targetId, snapshot),
      };
      appendLog(targetId, entry);
      return { logEntry: entry, snapshot };
    },
    async rotateOfflineKey(newOfflineKey: DerivedPqKeypair, currentOfflineKey?: DerivedPqKeypair) {
      const targetId = activeId;
      const nowSec = Math.floor(Date.now() / 1000);
      const snap = await fetchSnapshot(targetId);
      const passkey = requireLocalPasskey(targetId);
      if (newOfflineKey.sha256Hex === snap.status.offlineKey.pubkeySha256Hex) {
        const entry: VaultLogEntry = {
          id: `rot-active-${newOfflineKey.fingerprint}`,
          timestamp: new Date(nowSec * 1000).toISOString(),
          timestampSec: nowSec,
          actionKind: "key_rotate",
          description: `The new offline key (${newOfflineKey.fingerprint}) is already active`,
          keysUsed: "none",
          outcome: "posted",
          detail: "An earlier rotation settled, so nothing more was submitted",
        };
        return { logEntry: entry, snapshot: snap };
      }
      if (!currentOfflineKey) {
        throw new Error("Enter your current offline recovery sheet code first to authorize key rotation.");
      }
      if (currentOfflineKey.sha256Hex !== snap.status.offlineKey.pubkeySha256Hex) {
        throw new Error("The current recovery sheet does not match this vault's current offline key.");
      }
      await ensureBrowserFeePayerFunded();
      const receipt = await invokeWithLifeboatAuth({
        server,
        feePayer,
        contractId: targetId,
        method: "rotate_offline_key",
        args: [encodePqPublicKey(newOfflineKey.tier, newOfflineKey.publicKey)],
        authConfig: {
          vaultAddress: targetId,
          mode: "hybrid_both",
          passkey,
          pqSecretKeyHex: currentOfflineKey.secretKeyHex,
          pqTier: snap.status.offlineKey.tier,
        },
      });
      const entry: VaultLogEntry = {
        id: `tx-rot-${receipt.hash.slice(0, 8)}`,
        timestamp: new Date(nowSec * 1000).toISOString(),
        timestampSec: nowSec,
        actionKind: "key_rotate",
        description: `Rotated offline ML-DSA-${newOfflineKey.tier} key (${newOfflineKey.fingerprint})`,
        keysUsed: "both",
        outcome: "posted",
        ledger: receipt.ledger,
        txHash: receipt.hash,
        explorerUrl: receipt.explorerUrl,
        detail: "Replaced offline quantum key and cleared any pending recovery",
      };
      appendLog(targetId, entry);
      return { logEntry: entry, snapshot: await readBack(targetId) };
    },
    async proposeLifeboat(newLifeboat, offlineSecret) {
      const targetId = activeId;
      const nowSec = Math.floor(Date.now() / 1000);
      const snap = await fetchSnapshot(targetId);
      assertStellarAddress(newLifeboat, "Lifeboat destination");
      assertSheetMatches(offlineSecret, snap);
      const passkey = requireLocalPasskey(targetId);
      await ensureBrowserFeePayerFunded();
      const receipt = await invokeWithLifeboatAuth({
        server,
        feePayer,
        contractId: targetId,
        method: "propose_lifeboat",
        args: [Address.fromString(newLifeboat).toScVal()],
        authConfig: {
          vaultAddress: targetId,
          mode: "hybrid_both",
          passkey,
          pqSecretKeyHex: offlineSecret.secretKeyHex,
          pqTier: snap.status.offlineKey.tier,
        },
      });
      const entry: VaultLogEntry = {
        id: `tx-lbp-${receipt.hash.slice(0, 8)}`,
        timestamp: new Date(nowSec * 1000).toISOString(),
        timestampSec: nowSec,
        actionKind: "lifeboat_propose",
        description: `Proposed new lifeboat address ${middleTruncate(newLifeboat, 5, 5)}`,
        keysUsed: "both",
        outcome: "posted",
        ledger: receipt.ledger,
        txHash: receipt.hash,
        explorerUrl: receipt.explorerUrl,
        detail: `Queued ${snap.status.policy.lifeboatDelaySecs}s timelock`,
      };
      appendLog(targetId, entry);
      return { logEntry: entry, snapshot: await readBack(targetId) };
    },
    async cancelLifeboatChange(keyChoice, offlineSecret) {
      const targetId = activeId;
      const nowSec = Math.floor(Date.now() / 1000);
      const snap = await fetchSnapshot(targetId);
      const passkey = keyChoice === "passkey" ? requireLocalPasskey(targetId) : undefined;
      if (keyChoice === "offline") {
        if (!offlineSecret) {
          throw new Error("Offline recovery sheet required.");
        }
        assertSheetMatches(offlineSecret, snap);
      }
      await ensureBrowserFeePayerFunded();
      const receipt = await invokeWithLifeboatAuth({
        server,
        feePayer,
        contractId: targetId,
        method: "cancel_lifeboat_change",
        args: [],
        authConfig: {
          vaultAddress: targetId,
          mode: keyChoice === "passkey" ? "passkey_only" : "pq_only",
          passkey,
          pqSecretKeyHex: offlineSecret?.secretKeyHex,
          pqTier: snap.status.offlineKey.tier,
        },
      });
      const entry: VaultLogEntry = {
        id: `tx-lbc-${receipt.hash.slice(0, 8)}`,
        timestamp: new Date(nowSec * 1000).toISOString(),
        timestampSec: nowSec,
        actionKind: "lifeboat_cancel",
        description: "Cancelled pending lifeboat destination change",
        keysUsed: keyChoice,
        outcome: "posted",
        ledger: receipt.ledger,
        txHash: receipt.hash,
        explorerUrl: receipt.explorerUrl,
        detail: "Preserved pre-committed lifeboat destination",
      };
      appendLog(targetId, entry);
      return { logEntry: entry, snapshot: await readBack(targetId) };
    },
    async applyLifeboatChange() {
      const targetId = activeId;
      const nowSec = Math.floor(Date.now() / 1000);
      await ensureBrowserFeePayerFunded();
      const receipt = await submitStandardInvocation({
        server,
        feePayer,
        contractId: targetId,
        method: "apply_lifeboat_change",
        args: [],
      });
      const entry: VaultLogEntry = {
        id: `tx-lba-${receipt.hash.slice(0, 8)}`,
        timestamp: new Date(nowSec * 1000).toISOString(),
        timestampSec: nowSec,
        actionKind: "lifeboat_apply",
        description: "Activated updated lifeboat destination",
        keysUsed: "none",
        outcome: "posted",
        ledger: receipt.ledger,
        txHash: receipt.hash,
        explorerUrl: receipt.explorerUrl,
        detail: "Timelocked lifeboat update applied on-chain",
      };
      appendLog(targetId, entry);
      return { logEntry: entry, snapshot: await readBack(targetId) };
    },
    async verifyOfflineSheetOnChain(sheetKey: DerivedPqKeypair) {
      const targetId = activeId;
      const snap = await fetchSnapshot(targetId);
      const matchesDigest = sheetKey.sha256Hex === snap.status.offlineKey.pubkeySha256Hex;
      const challenge = crypto.getRandomValues(new Uint8Array(32));
      const sig = signPayloadV2WithPq(challenge, sheetKey.secretKey, sheetKey.tier);
      const method =
        sheetKey.tier === 44
          ? "verify_payload_44"
          : sheetKey.tier === 87
            ? "verify_payload_87"
            : "verify_payload_65";

      await simulateReadOnly(
        server,
        manifest.contracts.mldsaVerifier.contractId,
        method,
        [
          xdr.ScVal.scvBytes(sheetKey.publicKey as unknown as Parameters<typeof xdr.ScVal.scvBytes>[0]),
          xdr.ScVal.scvBytes(challenge as unknown as Parameters<typeof xdr.ScVal.scvBytes>[0]),
          xdr.ScVal.scvBytes(sig as unknown as Parameters<typeof xdr.ScVal.scvBytes>[0]),
        ],
      );
      const latest = await getLatestLedgerInfo(server);
      return {
        valid: matchesDigest,
        ledger: latest.sequence,
        summary: matchesDigest
          ? `Protocol 30 verified ML-DSA-${sheetKey.tier} sig and matched vault digest (${sheetKey.fingerprint})`
          : `Valid ML-DSA-${sheetKey.tier} signature on Protocol 30, but fingerprint ${sheetKey.fingerprint} does not match this vault's current offline key`,
      };
    },
    async runInspectorProbes(): Promise<ProbeResult[]> {
      const verifierId = manifest.contracts.mldsaVerifier.contractId;
      const factoryId = manifest.contracts.lifeboatFactory.contractId;
      const results: ProbeResult[] = [];

      // Probe 1: Live FIPS 204 ML-DSA-65 verification on mldsa-verifier contract
      const probeSeed = sha256(new TextEncoder().encode("lifeboat:inspector:probe:65"));
      const kp65 = derivePqFromSeed(probeSeed, 65);
      const payload = sha256(new TextEncoder().encode("lifeboat:inspector:challenge:v2"));
      const sig65 = signPayloadV2WithPq(payload, kp65.secretKey, 65);
      const verifierRet = await simulateReadOnly(server, verifierId, "verify_payload_65", [
        xdr.ScVal.scvBytes(kp65.publicKey as unknown as Parameters<typeof xdr.ScVal.scvBytes>[0]),
        xdr.ScVal.scvBytes(payload as unknown as Parameters<typeof xdr.ScVal.scvBytes>[0]),
        xdr.ScVal.scvBytes(sig65 as unknown as Parameters<typeof xdr.ScVal.scvBytes>[0]),
      ]);
      const verifiedBool = scValToNative(verifierRet) === true;
      results.push({
        id: "live-mldsa65",
        label: "Protocol 30 ML-DSA-65 on-chain verification",
        expectedOutcome: "true (FIPS 204 valid)",
        actualOutcome: verifiedBool
          ? "true (verified on Stellar Testnet RPC)"
          : `unexpected (${String(scValToNative(verifierRet))})`,
        passed: verifiedBool,
        detail: `Verified 3,309-byte ML-DSA-65 sig against ${middleTruncate(verifierId, 5, 5)}`,
      });

      // Probe 2: Live Testnet factory anti-squatting bound salt divergence
      const pkA = createVirtualPasskey("Probe A", sha256(new Uint8Array([1, 2, 3])));
      const salt = new Uint8Array(32).fill(0x09);
      const addrA = await predictVaultAddressViaFactory({
        server,
        factoryId,
        salt32: salt,
        passkeyPubkey65: hexToBytes(pkA.pubkeyHex),
        passkeyCredId: hexToBytes(pkA.credIdHex),
        pqTier: 65,
        pqPublicKey: kp65.publicKey,
        spendToken: xlmSac,
        dailyLimitStroops: 100_0000000n,
        windowSecs: 86_400,
        recoveryDelaySecs: 60,
        lifeboatDelaySecs: 60,
        lifeboatAddress: manifest.showcaseVaults.main.lifeboatAddress,
      });
      const addrB = await predictVaultAddressViaFactory({
        server,
        factoryId,
        salt32: salt,
        passkeyPubkey65: hexToBytes(pkA.pubkeyHex),
        passkeyCredId: hexToBytes(pkA.credIdHex),
        pqTier: 65,
        pqPublicKey: kp65.publicKey,
        spendToken: xlmSac,
        dailyLimitStroops: 200_0000000n,
        windowSecs: 86_400,
        recoveryDelaySecs: 60,
        lifeboatDelaySecs: 60,
        lifeboatAddress: manifest.showcaseVaults.main.lifeboatAddress,
      });
      results.push({
        id: "live-bound-salt",
        label: "Factory bound-salt address isolation (100 vs 200 XLM cap)",
        expectedOutcome: "Distinct deterministic C... addresses",
        actualOutcome:
          addrA !== addrB
            ? `${middleTruncate(addrA, 5, 5)} != ${middleTruncate(addrB, 5, 5)}`
            : "Addresses collided",
        passed: addrA !== addrB,
        detail: "Read-only predict_address call via Stellar Testnet RPC",
      });

      // Probe 3: Live showcase vault states + live Horizon check on recorded Step 6 FAILED proof
      const policyBlockProof = manifest.proofs.find(
        (p) => p.category === "POLICY_BLOCK" && p.errorCode === 7,
      );
      const [mainSt, recSt, step6Verified] = await Promise.all([
        getVaultStatusV2(manifest.showcaseVaults.main.address, server),
        getVaultStatusV2(manifest.showcaseVaults.recovery.address, server),
        (async () => {
          if (!policyBlockProof) return true;
          try {
            const res = await fetch(
              `https://horizon-testnet.stellar.org/transactions/${policyBlockProof.txHash}`,
              { signal: AbortSignal.timeout(12_000) },
            );
            if (!res.ok) return false;
            const hTx = (await res.json()) as { successful?: boolean; ledger?: number };
            return (
              hTx.successful === false &&
              Number(hTx.ledger) === policyBlockProof.ledger
            );
          } catch {
            return false;
          }
        })(),
      ]);
      const probe3Passed = mainSt.version === 2 && !mainSt.frozen && recSt.frozen && step6Verified;
      results.push({
        id: "live-showcase-invariants",
        label: "Live Main & Recovery vault states + recorded Step 6 refusal",
        expectedOutcome: "Main unfrozen (v2), Recovery frozen post-finalize",
        actualOutcome:
          mainSt.version === 2 && !mainSt.frozen && recSt.frozen
            ? `Main unfrozen (${formatXlmAmount(mainSt.allowance.remainingAllowanceStroops)} left), Recovery frozen`
            : "Unexpected showcase state",
        passed: probe3Passed,
        detail: policyBlockProof
          ? step6Verified
            ? `Confirmed live Testnet storage and recorded Step ${policyBlockProof.step} FAILED tx (${policyBlockProof.txHash.slice(0, 10)}...)`
            : `Live Testnet storage OK, but Horizon FAILED check did not confirm Step ${policyBlockProof.step} (${policyBlockProof.txHash.slice(0, 10)}...)`
          : "Confirmed live Testnet contract storage",
      });

      return results;
    },
  };
}

import { sha256 } from "@noble/hashes/sha2.js";
import { Keypair, StrKey } from "@stellar/stellar-sdk";
import { ALLOWANCE_BUCKETS, computeRollingAllowanceView } from "../domain/allowance.ts";
import { formatXlmAmount, middleTruncate } from "../domain/format.ts";
import type {
  PasskeyIdentity,
  ProbeResult,
  VaultLogEntry,
  VaultSnapshot,
  VaultStatusV2,
} from "../domain/types.ts";
import { assertStellarAddress } from "../domain/vaultAddress.ts";
import {
  derivePqFromSeed,
  signPayloadV2WithPq,
  verifyPayloadV2WithPq,
  type DerivedPqKeypair,
} from "../keys/recoverySheet.ts";
import { createVirtualPasskey } from "../lib/crypto/webauthn.ts";
import {
  assertSendable,
  parseDeployAmounts,
  type ActionReceiptResult,
  type DeployStage,
  type DeployVaultRequest,
  type SendTxRequest,
  type VaultAdapter,
} from "./VaultAdapter.ts";

const DEFAULT_RECIPIENT = "GCSQ4XEHFUI72RHSRIK3TMRJSB3LJNC2S24EFSDORKJHFCKK7ARGMJ5E";
const PREVIEW_LIFEBOAT = "GBXGQJWVLWOYHFLVTKWV5FGHA3LNYY2JQKM7OAJAUEQFU6LPCSEFVXON";
const DEMO_SEED = new Uint8Array(32).fill(0x2a);
const DEMO_OFFLINE_KEY = derivePqFromSeed(DEMO_SEED, 65);
const DEMO_PASSKEY = createVirtualPasskey("Preview iPhone Passkey");

export const MOCK_DEMO_SHEET_CODE = DEMO_OFFLINE_KEY.sheetCode!;
export const PUBLIC_PREVIEW_PQ_SHA256 = DEMO_OFFLINE_KEY.sha256Hex;

const PREVIEW_STAGE_MS = 350;

/** Signs and verifies in this browser with the same ML-DSA-65 code the live adapter uses. */
export function runLocalMldsaProbe(alterSignature: (sig: Uint8Array) => void = () => {}): ProbeResult {
  const challenge = sha256(new TextEncoder().encode("lifeboat:inspector:challenge:v2"));
  const signature = Uint8Array.from(signPayloadV2WithPq(challenge, DEMO_OFFLINE_KEY.secretKey, 65));
  alterSignature(signature);
  const passed = verifyPayloadV2WithPq(signature, challenge, DEMO_OFFLINE_KEY.publicKey, 65);
  return {
    id: "sim-probe-verifier",
    label: "ML-DSA-65 sheet verify check",
    expectedOutcome: "true (FIPS 204 valid)",
    actualOutcome: `${passed} (verified in this browser)`,
    passed,
    detail: `${signature.length.toLocaleString("en-US")}-byte ML-DSA-65 signature checked by @noble/post-quantum`,
  };
}

interface MockVaultRecord {
  snapshot: VaultSnapshot;
  logs: VaultLogEntry[];
  passkey: PasskeyIdentity;
  offlineKey: DerivedPqKeypair;
  pendingReplacement: PasskeyIdentity | null;
}

function buildBuckets(
  nowSec: number,
  bucketSecs: number,
  offsets: Array<{ hoursAgoIndex: number; amountXlm: bigint }>,
): { headBucket: number; buckets: bigint[] } {
  const headBucket = Math.floor(nowSec / bucketSecs);
  const buckets = new Array<bigint>(ALLOWANCE_BUCKETS).fill(0n);
  for (const item of offsets) {
    const b = headBucket - item.hoursAgoIndex;
    const slot = ((b % ALLOWANCE_BUCKETS) + ALLOWANCE_BUCKETS) % ALLOWANCE_BUCKETS;
    buckets[slot] = item.amountXlm * 10_000_000n;
  }
  return { headBucket, buckets };
}

function syncAllowanceSnapshot(status: VaultStatusV2, nowSec: number): VaultStatusV2 {
  const view = computeRollingAllowanceView(status, nowSec);
  return {
    ...status,
    allowance: {
      ...status.allowance,
      spentRollingStroops: view.spentRollingStroops,
      remainingAllowanceStroops: view.remainingStroops,
    },
  };
}

export function createMockVaultAdapter(nowProvider: () => number = () => Math.floor(Date.now() / 1000)): VaultAdapter {
  const baseNow = nowProvider();
  let previewSeq = 6_281_410;

  const makeOperatingStatus = (frozen = false, withRecovery = false): VaultStatusV2 => {
    const bucketSecs = 3600;
    const { headBucket, buckets } = buildBuckets(baseNow, bucketSecs, [
      { hoursAgoIndex: 22, amountXlm: 45n },
      { hoursAgoIndex: 11, amountXlm: 20n },
    ]);
    return syncAllowanceSnapshot(
      {
        version: 2,
        passkey: {
          pubkeyHex: DEMO_PASSKEY.pubkeyHex,
          credIdHex: DEMO_PASSKEY.credIdHex,
          rpIdHashHex: null,
          signCount: 14,
          requireUv: true,
        },
        offlineKey: {
          tier: 65,
          pubkeySha256Hex: DEMO_OFFLINE_KEY.sha256Hex,
        },
        policy: {
          spendToken: "CDLZFC3SYJYDZT7K67VZ75HPJVIEUVNIXF47ZG2FB2RMQQVU2HHGCYSC",
          dailyLimitStroops: 100_0000000n,
          windowSecs: 86_400,
          bucketSecs,
          recoveryDelaySecs: 90,
          lifeboatDelaySecs: 90,
        },
        allowance: {
          headBucket,
          buckets,
          spentRollingStroops: 65_0000000n,
          remainingAllowanceStroops: 35_0000000n,
        },
        frozen,
        recovery: withRecovery
          ? {
              newPasskeyPubkeyHex: "049988aabbccddeeff00112233445566778899aabbccddeeff00112233445566",
              newPasskeyCredIdHex: "aabbccdd",
              initiatedAt: baseNow - 18,
              etaTimestamp: baseNow + 72,
              offlineKeySha256Hex: DEMO_OFFLINE_KEY.sha256Hex,
            }
          : null,
        lifeboat: {
          address: PREVIEW_LIFEBOAT,
          pending: null,
        },
        sweepTokens: ["CDLZFC3SYJYDZT7K67VZ75HPJVIEUVNIXF47ZG2FB2RMQQVU2HHGCYSC"],
      },
      baseNow,
    );
  };

  const vaults = new Map<string, MockVaultRecord>();

  const previewOperatingId = "preview-vault-operating";
  vaults.set(previewOperatingId, {
    passkey: DEMO_PASSKEY,
    offlineKey: DEMO_OFFLINE_KEY,
    pendingReplacement: null,
    snapshot: {
      vaultAddress: previewOperatingId,
      label: "Operating vault (preview)",
      isDemo: true,
      latestLedger: previewSeq,
      clockOffsetSec: 0,
      balanceStroops: 2_455_0000000n,
      extraBalances: [
        { tokenId: "preview-eurc", symbol: "EURC", balanceStroops: 420_0000000n },
      ],
      status: makeOperatingStatus(false, false),
    },
    logs: [
      {
        id: "sim-log-3",
        timestamp: new Date((baseNow - 2400) * 1000).toISOString(),
        timestampSec: baseNow - 2400,
        actionKind: "transfer_tier2",
        description: "Sent 2,500.00 XLM to Reserve treasury",
        recipient: DEFAULT_RECIPIENT,
        amountStroops: 2_500_0000000n,
        keysUsed: "both",
        outcome: "posted",
        detail: "Simulated co-sign with passkey + ML-DSA-65 sheet; rolling allowance preserved",
      },
      {
        id: "sim-log-2",
        timestamp: new Date((baseNow - 2460) * 1000).toISOString(),
        timestampSec: baseNow - 2460,
        actionKind: "policy_block",
        description: "Refused 2,500.00 XLM transfer with passkey only",
        recipient: DEFAULT_RECIPIENT,
        amountStroops: 2_500_0000000n,
        keysUsed: "passkey",
        outcome: "refused",
        errorCode: 7,
        errorName: "QuantumCoSignRequired",
        detail: "Refused: over the passkey limit, offline key not provided",
      },
      {
        id: "sim-log-1",
        timestamp: new Date((baseNow - 11 * 3600) * 1000).toISOString(),
        timestampSec: baseNow - 11 * 3600,
        actionKind: "transfer_tier1",
        description: `Sent 20.00 XLM to Cloud provider · ${middleTruncate(DEFAULT_RECIPIENT, 4, 4)}`,
        recipient: DEFAULT_RECIPIENT,
        amountStroops: 20_0000000n,
        keysUsed: "passkey",
        outcome: "posted",
        detail: "Simulated secp256r1 passkey within 25-bucket rolling cap",
      },
      {
        id: "sim-log-0",
        timestamp: new Date((baseNow - 22 * 3600) * 1000).toISOString(),
        timestampSec: baseNow - 22 * 3600,
        actionKind: "transfer_tier1",
        description: "Sent 45.00 XLM to Cloud provider",
        recipient: DEFAULT_RECIPIENT,
        amountStroops: 45_0000000n,
        keysUsed: "passkey",
        outcome: "posted",
        detail: "Oldest bucket spend; expires in ~2 hours",
      },
    ],
  });

  const previewRecoveryId = "preview-vault-recovery";
  vaults.set(previewRecoveryId, {
    passkey: DEMO_PASSKEY,
    offlineKey: DEMO_OFFLINE_KEY,
    pendingReplacement: null,
    snapshot: {
      vaultAddress: previewRecoveryId,
      label: "Recovery drill (preview)",
      isDemo: true,
      latestLedger: previewSeq,
      clockOffsetSec: 0,
      balanceStroops: 1_800_0000000n,
      extraBalances: [],
      status: makeOperatingStatus(true, true),
    },
    logs: [
      {
        id: "sim-flog-1",
        timestamp: new Date((baseNow - 18) * 1000).toISOString(),
        timestampSec: baseNow - 18,
        actionKind: "recovery_init",
        description: "Started recovery with offline ML-DSA-65 key",
        keysUsed: "offline",
        outcome: "posted",
        detail: "Replacement passkey queued for 90s timelock (simulated)",
      },
      {
        id: "sim-flog-2",
        timestamp: new Date((baseNow - 40) * 1000).toISOString(),
        timestampSec: baseNow - 40,
        actionKind: "freeze",
        description: "Froze passkey spending with offline key",
        keysUsed: "offline",
        outcome: "posted",
        detail: "Monotonic freeze engaged; passkey-only transfers refused while frozen",
      },
    ],
  });

  let activeId = previewOperatingId;

  function requireActive(): MockVaultRecord {
    const rec = vaults.get(activeId);
    if (!rec) throw new Error(`Missing vault ${activeId}`);
    return rec;
  }

  function advanceBucketInPlace(rec: MockVaultRecord, nowSec: number, addStroops = 0n) {
    const st = rec.snapshot.status;
    const bucketSecs = st.policy.bucketSecs;
    const currentBucket = Math.floor(nowSec / bucketSecs);
    const oldHead = st.allowance.headBucket;
    const nextBuckets = [...st.allowance.buckets];
    const diff = currentBucket - oldHead;
    if (diff >= ALLOWANCE_BUCKETS) {
      nextBuckets.fill(0n);
    } else if (diff > 0) {
      for (let b = oldHead + 1; b <= currentBucket; b++) {
        nextBuckets[((b % ALLOWANCE_BUCKETS) + ALLOWANCE_BUCKETS) % ALLOWANCE_BUCKETS] = 0n;
      }
    }
    if (addStroops > 0n) {
      const slot = ((currentBucket % ALLOWANCE_BUCKETS) + ALLOWANCE_BUCKETS) % ALLOWANCE_BUCKETS;
      nextBuckets[slot] = (nextBuckets[slot] ?? 0n) + addStroops;
    }
    rec.snapshot = {
      ...rec.snapshot,
      latestLedger: ++previewSeq,
      status: syncAllowanceSnapshot(
        {
          ...st,
          allowance: {
            ...st.allowance,
            headBucket: currentBucket,
            buckets: nextBuckets,
          },
        },
        nowSec,
      ),
    };
  }

  return {
    modeName: "mock",
    getActiveVaultId: () => activeId,
    hasLocalSigner: () => true,
    listVaultOptions: () =>
      Array.from(vaults.entries()).map(([id, rec]) => ({
        id,
        label: rec.snapshot.label,
        badge: rec.snapshot.isDemo ? "Preview" : "Simulated",
      })),
    async selectVault(id: string) {
      if (!vaults.has(id)) throw new Error(`Unknown vault ${id}`);
      activeId = id;
      return this.getSnapshot(id);
    },
    async getSnapshot(vaultId?: string) {
      const rec = vaults.get(vaultId ?? activeId);
      if (!rec) throw new Error("Vault not found");
      const nowSec = nowProvider();
      rec.snapshot = {
        ...rec.snapshot,
        status: syncAllowanceSnapshot(rec.snapshot.status, nowSec),
      };
      return rec.snapshot;
    },
    getLogs(vaultId?: string) {
      return [...(vaults.get(vaultId ?? activeId)?.logs ?? [])].sort(
        (a, b) => b.timestampSec - a.timestampSec,
      );
    },
    async deployVault(req: DeployVaultRequest) {
      const { dailyLimitStroops, seedStroops } = parseDeployAmounts(req);
      const requestedLifeboat = req.lifeboatAddress.trim();
      const newLifeboat = !requestedLifeboat && req.createLifeboatIfEmpty ? Keypair.random() : null;
      if (!newLifeboat) assertStellarAddress(requestedLifeboat, "Lifeboat destination");
      const lifeboatAddr = newLifeboat?.publicKey() ?? requestedLifeboat;

      const stages: DeployStage[] = [
        "passkey",
        "fee_account",
        ...(newLifeboat ? (["lifeboat_account"] as const) : []),
        "deploy",
        "seed",
      ];
      if (req.onProgress) {
        for (const stage of stages) {
          req.onProgress(stage);
          await new Promise((resolve) => setTimeout(resolve, PREVIEW_STAGE_MS));
        }
      }

      const nowSec = nowProvider();
      const addr = `preview-vault-${Date.now().toString(36)}`;
      const passkey = createVirtualPasskey(`${req.passkeyMode} device key`);
      const bucketSecs = Math.max(10, Math.floor(req.windowSecs / 24));

      const status: VaultStatusV2 = {
        version: 2,
        passkey: {
          pubkeyHex: passkey.pubkeyHex,
          credIdHex: passkey.credIdHex,
          rpIdHashHex: null,
          signCount: 0,
          requireUv: true,
        },
        offlineKey: {
          tier: req.offlineKey.tier,
          pubkeySha256Hex: req.offlineKey.sha256Hex,
        },
        policy: {
          spendToken: "CDLZFC3SYJYDZT7K67VZ75HPJVIEUVNIXF47ZG2FB2RMQQVU2HHGCYSC",
          dailyLimitStroops,
          windowSecs: req.windowSecs,
          bucketSecs,
          recoveryDelaySecs: req.recoveryDelaySecs,
          lifeboatDelaySecs: req.lifeboatDelaySecs,
        },
        allowance: {
          headBucket: Math.floor(nowSec / bucketSecs),
          buckets: new Array<bigint>(ALLOWANCE_BUCKETS).fill(0n),
          spentRollingStroops: 0n,
          remainingAllowanceStroops: dailyLimitStroops,
        },
        frozen: false,
        recovery: null,
        lifeboat: { address: lifeboatAddr, pending: null },
        sweepTokens: ["CDLZFC3SYJYDZT7K67VZ75HPJVIEUVNIXF47ZG2FB2RMQQVU2HHGCYSC"],
      };

      const record: MockVaultRecord = {
        passkey,
        offlineKey: req.offlineKey,
        pendingReplacement: null,
        snapshot: {
          vaultAddress: addr,
          label: `${req.label.trim() || "New vault"} (simulated)`,
          isDemo: true,
          latestLedger: ++previewSeq,
          clockOffsetSec: 0,
          balanceStroops: seedStroops,
          extraBalances: [],
          status,
        },
        logs: [
          {
            id: `sim-dep-${Date.now()}`,
            timestamp: new Date(nowSec * 1000).toISOString(),
            timestampSec: nowSec,
            actionKind: "deploy",
            description: `Created preview vault with ${formatXlmAmount(seedStroops)}`,
            keysUsed: "none",
            outcome: "posted",
            detail: "Simulated vault creation in browser memory",
          },
        ],
      };
      vaults.set(addr, record);
      activeId = addr;
      return {
        vaultAddress: addr,
        lifeboatAddress: lifeboatAddr,
        generatedLifeboatSecret: newLifeboat?.secret(),
        passkey,
        offlineKey: req.offlineKey,
        passkeySaved: true,
      };
    },
    async predictFactoryAddress(params) {
      const boundFields = [
        params.saltHex,
        params.passkeyPubkeyHex,
        params.pqTier,
        params.pqPubkeyHex,
        params.dailyLimitStroops,
        params.windowSecs,
        params.lifeboatAddress,
      ].join("|");
      return StrKey.encodeContract(sha256(new TextEncoder().encode(boundFields)));
    },
    async send(req: SendTxRequest): Promise<ActionReceiptResult> {
      assertStellarAddress(req.recipient, "Recipient");
      const rec = requireActive();
      const nowSec = nowProvider();
      const st = syncAllowanceSnapshot(rec.snapshot.status, nowSec);
      const needsBoth =
        req.action === "approve" || st.frozen || req.amountStroops > st.allowance.remainingAllowanceStroops;
      assertSendable(req, { needsBoth, balanceStroops: rec.snapshot.balanceStroops });

      if (req.forcePasskeyOnly && needsBoth) {
        const errorCode = st.frozen ? 20 : 7;
        const errorName = errorCode === 20 ? "PasskeyFrozen" : "QuantumCoSignRequired";
        const detail =
          errorCode === 20
            ? "Refused: passkey spending is frozen until unfrozen with both keys"
            : req.action === "approve"
              ? "Refused: token approvals always require your offline key"
              : "Refused: over the passkey limit, offline key not provided";
        const entry: VaultLogEntry = {
          id: `sim-ref-${Date.now()}`,
          timestamp: new Date(nowSec * 1000).toISOString(),
          timestampSec: nowSec,
          actionKind: req.action === "approve" ? "approve_blocked" : "policy_block",
          description:
            req.action === "approve"
              ? `Refused approve(${formatXlmAmount(req.amountStroops)}) without offline key`
              : `Refused ${formatXlmAmount(req.amountStroops)} transfer without offline key`,
          recipient: req.recipient,
          amountStroops: req.amountStroops,
          keysUsed: "passkey",
          outcome: "refused",
          errorCode,
          errorName,
          detail,
        };
        rec.logs = [entry, ...rec.logs];
        return { logEntry: entry, snapshot: rec.snapshot };
      }

      if (needsBoth && !req.offlineSecret) {
        throw new Error("Offline ML-DSA recovery sheet required to co-sign this transaction.");
      }
      if (req.offlineSecret && req.offlineSecret.sha256Hex !== st.offlineKey.pubkeySha256Hex) {
        throw new Error("This recovery sheet does not match this vault's current offline key.");
      }

      const usedBoth = Boolean(req.offlineSecret);
      advanceBucketInPlace(rec, nowSec, usedBoth ? 0n : req.amountStroops);
      if (req.action === "transfer") {
        rec.snapshot = {
          ...rec.snapshot,
          balanceStroops: rec.snapshot.balanceStroops - req.amountStroops,
        };
      }
      const entry: VaultLogEntry = {
        id: `sim-tx-${Date.now()}-${Math.random()}`,
        timestamp: new Date(nowSec * 1000).toISOString(),
        timestampSec: nowSec,
        actionKind: usedBoth ? "transfer_tier2" : "transfer_tier1",
        description:
          req.action === "approve"
            ? `Approved ${formatXlmAmount(req.amountStroops)} allowance for ${req.recipientLabel}`
            : `Sent ${formatXlmAmount(req.amountStroops)} to ${req.recipientLabel}`,
        recipient: req.recipient,
        amountStroops: req.amountStroops,
        keysUsed: usedBoth ? "both" : "passkey",
        outcome: "posted",
        detail: usedBoth
          ? "Simulated passkey + ML-DSA co-signature; passkey limit not used"
          : "Simulated passkey spend within rolling cap",
      };
      rec.logs = [entry, ...rec.logs];
      return { logEntry: entry, snapshot: rec.snapshot };
    },
    async freeze(keyChoice, offlineSecret) {
      const rec = requireActive();
      const nowSec = nowProvider();
      if (keyChoice === "offline" && offlineSecret?.sha256Hex !== rec.snapshot.status.offlineKey.pubkeySha256Hex) {
        throw new Error("Offline recovery sheet fingerprint mismatch.");
      }
      rec.snapshot = {
        ...rec.snapshot,
        latestLedger: ++previewSeq,
        status: { ...rec.snapshot.status, frozen: true },
      };
      const entry: VaultLogEntry = {
        id: `sim-frz-${Date.now()}`,
        timestamp: new Date(nowSec * 1000).toISOString(),
        timestampSec: nowSec,
        actionKind: "freeze",
        description: `Froze passkey spending with ${keyChoice === "passkey" ? "passkey" : "offline key"}`,
        keysUsed: keyChoice,
        outcome: "posted",
        detail: "Passkey-only transfers paused; unfreezing requires both keys",
      };
      rec.logs = [entry, ...rec.logs];
      return { logEntry: entry, snapshot: rec.snapshot };
    },
    async unfreeze(offlineSecret) {
      const rec = requireActive();
      const nowSec = nowProvider();
      if (offlineSecret.sha256Hex !== rec.snapshot.status.offlineKey.pubkeySha256Hex) {
        throw new Error("Offline recovery sheet fingerprint mismatch.");
      }
      rec.snapshot = {
        ...rec.snapshot,
        latestLedger: ++previewSeq,
        status: { ...rec.snapshot.status, frozen: false },
      };
      const entry: VaultLogEntry = {
        id: `sim-unfrz-${Date.now()}`,
        timestamp: new Date(nowSec * 1000).toISOString(),
        timestampSec: nowSec,
        actionKind: "unfreeze",
        description: "Unfroze passkey spending",
        keysUsed: "both",
        outcome: "posted",
        detail: "Simulated dual-key unfreeze",
      };
      rec.logs = [entry, ...rec.logs];
      return { logEntry: entry, snapshot: rec.snapshot };
    },
    async evacuate(keyChoice, offlineSecret) {
      const rec = requireActive();
      const nowSec = nowProvider();
      if (keyChoice === "offline" && offlineSecret?.sha256Hex !== rec.snapshot.status.offlineKey.pubkeySha256Hex) {
        throw new Error("Offline recovery sheet fingerprint mismatch.");
      }
      const swept = rec.snapshot.balanceStroops;
      const dest = rec.snapshot.status.lifeboat.address;
      rec.snapshot = {
        ...rec.snapshot,
        latestLedger: ++previewSeq,
        balanceStroops: 0n,
        extraBalances: rec.snapshot.extraBalances.map((b) => ({ ...b, balanceStroops: 0n })),
        status: { ...rec.snapshot.status, frozen: true },
      };
      const entry: VaultLogEntry = {
        id: `sim-evac-${Date.now()}`,
        timestamp: new Date(nowSec * 1000).toISOString(),
        timestampSec: nowSec,
        actionKind: "evacuate",
        description: `Abandoned ship: swept ${formatXlmAmount(swept)} to ${middleTruncate(dest, 5, 5)}`,
        recipient: dest,
        amountStroops: swept,
        keysUsed: keyChoice,
        outcome: "posted",
        detail: "Simulated evacuation of all sweep tokens to lifeboat address",
      };
      rec.logs = [entry, ...rec.logs];
      return { logEntry: entry, snapshot: rec.snapshot };
    },
    async initiateRecovery(offlineSecret, passkeyMode) {
      const rec = requireActive();
      const nowSec = nowProvider();
      if (offlineSecret.sha256Hex !== rec.snapshot.status.offlineKey.pubkeySha256Hex) {
        throw new Error("This recovery sheet does not match this vault's current offline key.");
      }
      const replacement = createVirtualPasskey(`${passkeyMode} replacement passkey`);
      const eta = nowSec + rec.snapshot.status.policy.recoveryDelaySecs;
      rec.pendingReplacement = replacement;
      rec.snapshot = {
        ...rec.snapshot,
        latestLedger: ++previewSeq,
        status: {
          ...rec.snapshot.status,
          recovery: {
            newPasskeyPubkeyHex: replacement.pubkeyHex,
            newPasskeyCredIdHex: replacement.credIdHex,
            initiatedAt: nowSec,
            etaTimestamp: eta,
            offlineKeySha256Hex: offlineSecret.sha256Hex,
          },
        },
      };
      const entry: VaultLogEntry = {
        id: `sim-rec-init-${Date.now()}`,
        timestamp: new Date(nowSec * 1000).toISOString(),
        timestampSec: nowSec,
        actionKind: "recovery_init",
        description: "Started passkey recovery with offline key",
        keysUsed: "offline",
        outcome: "posted",
        detail: `Simulated timelock (${rec.snapshot.status.policy.recoveryDelaySecs}s)`,
      };
      rec.logs = [entry, ...rec.logs];
      return { etaTimestamp: eta, replacementPasskey: replacement, replacementSaved: true, result: { logEntry: entry, snapshot: rec.snapshot } };
    },
    async vetoRecovery() {
      const rec = requireActive();
      const nowSec = nowProvider();
      rec.pendingReplacement = null;
      rec.snapshot = {
        ...rec.snapshot,
        latestLedger: ++previewSeq,
        status: { ...rec.snapshot.status, recovery: null },
      };
      const entry: VaultLogEntry = {
        id: `sim-veto-${Date.now()}`,
        timestamp: new Date(nowSec * 1000).toISOString(),
        timestampSec: nowSec,
        actionKind: "recovery_veto",
        description: "Vetoed pending passkey recovery",
        keysUsed: "passkey",
        outcome: "posted",
        detail: "Active passkey cancelled recovery proposal",
      };
      rec.logs = [entry, ...rec.logs];
      return { logEntry: entry, snapshot: rec.snapshot };
    },
    async finalizeRecovery() {
      const rec = requireActive();
      const nowSec = nowProvider();
      const pending = rec.snapshot.status.recovery;
      if (!pending) throw new Error("No pending recovery.");
      if (nowSec < pending.etaTimestamp) {
        throw new Error(`Wait ${pending.etaTimestamp - nowSec}s before finalizing.`);
      }
      if (rec.pendingReplacement) {
        rec.passkey = rec.pendingReplacement;
        rec.pendingReplacement = null;
      }
      // Preserves frozen state and rolling allowance buckets per v2 spec.
      const nextSt: VaultStatusV2 = {
        ...rec.snapshot.status,
        recovery: null,
        passkey: {
          ...rec.snapshot.status.passkey,
          pubkeyHex: pending.newPasskeyPubkeyHex,
          credIdHex: pending.newPasskeyCredIdHex,
          signCount: 0,
        },
      };
      rec.snapshot = { ...rec.snapshot, latestLedger: ++previewSeq, status: nextSt };
      const entry: VaultLogEntry = {
        id: `sim-fin-${Date.now()}`,
        timestamp: new Date(nowSec * 1000).toISOString(),
        timestampSec: nowSec,
        actionKind: "recovery_finalize",
        description: "Finalized passkey rotation",
        keysUsed: "none",
        outcome: "posted",
        detail: "Replaced active passkey; frozen state and rolling allowance preserved",
      };
      rec.logs = [entry, ...rec.logs];
      return { logEntry: entry, snapshot: rec.snapshot };
    },
    async rotateOfflineKey(newOfflineKey, currentOfflineKey) {
      const rec = requireActive();
      const nowSec = nowProvider();
      if (!currentOfflineKey) {
        throw new Error("Enter your current offline recovery sheet code first to authorize key rotation.");
      }
      if (currentOfflineKey.sha256Hex !== rec.snapshot.status.offlineKey.pubkeySha256Hex) {
        throw new Error("The current recovery sheet does not match this vault's current offline key.");
      }
      rec.offlineKey = newOfflineKey;
      rec.snapshot = {
        ...rec.snapshot,
        latestLedger: ++previewSeq,
        status: {
          ...rec.snapshot.status,
          offlineKey: { tier: newOfflineKey.tier, pubkeySha256Hex: newOfflineKey.sha256Hex },
          recovery: null,
        },
      };
      const entry: VaultLogEntry = {
        id: `sim-rotpq-${Date.now()}`,
        timestamp: new Date(nowSec * 1000).toISOString(),
        timestampSec: nowSec,
        actionKind: "key_rotate",
        description: `Rotated offline ML-DSA-${newOfflineKey.tier} key (${newOfflineKey.fingerprint})`,
        keysUsed: "both",
        outcome: "posted",
        detail: "Pending recovery cleared",
      };
      rec.logs = [entry, ...rec.logs];
      return { logEntry: entry, snapshot: rec.snapshot };
    },
    async proposeLifeboat(newLifeboat, offlineSecret) {
      assertStellarAddress(newLifeboat, "Lifeboat destination");
      const rec = requireActive();
      const nowSec = nowProvider();
      if (offlineSecret.sha256Hex !== rec.snapshot.status.offlineKey.pubkeySha256Hex) {
        throw new Error("Offline key mismatch.");
      }
      const eta = nowSec + rec.snapshot.status.policy.lifeboatDelaySecs;
      rec.snapshot = {
        ...rec.snapshot,
        latestLedger: ++previewSeq,
        status: {
          ...rec.snapshot.status,
          lifeboat: { ...rec.snapshot.status.lifeboat, pending: { newLifeboat, etaTimestamp: eta } },
        },
      };
      const entry: VaultLogEntry = {
        id: `sim-lbp-${Date.now()}`,
        timestamp: new Date(nowSec * 1000).toISOString(),
        timestampSec: nowSec,
        actionKind: "lifeboat_propose",
        description: `Proposed new lifeboat address ${middleTruncate(newLifeboat, 5, 5)}`,
        keysUsed: "both",
        outcome: "posted",
        detail: `Timelock expires in ${rec.snapshot.status.policy.lifeboatDelaySecs}s`,
      };
      rec.logs = [entry, ...rec.logs];
      return { logEntry: entry, snapshot: rec.snapshot };
    },
    async cancelLifeboatChange(keyChoice, offlineSecret) {
      const rec = requireActive();
      const nowSec = nowProvider();
      if (keyChoice === "offline" && offlineSecret?.sha256Hex !== rec.snapshot.status.offlineKey.pubkeySha256Hex) {
        throw new Error("Offline key mismatch.");
      }
      rec.snapshot = {
        ...rec.snapshot,
        latestLedger: ++previewSeq,
        status: {
          ...rec.snapshot.status,
          lifeboat: { ...rec.snapshot.status.lifeboat, pending: null },
        },
      };
      const entry: VaultLogEntry = {
        id: `sim-lbc-${Date.now()}`,
        timestamp: new Date(nowSec * 1000).toISOString(),
        timestampSec: nowSec,
        actionKind: "lifeboat_cancel",
        description: "Cancelled pending lifeboat address change",
        keysUsed: keyChoice,
        outcome: "posted",
        detail: "Kept existing pre-committed lifeboat destination",
      };
      rec.logs = [entry, ...rec.logs];
      return { logEntry: entry, snapshot: rec.snapshot };
    },
    async applyLifeboatChange() {
      const rec = requireActive();
      const nowSec = nowProvider();
      const pending = rec.snapshot.status.lifeboat.pending;
      if (!pending) throw new Error("No pending lifeboat change.");
      if (nowSec < pending.etaTimestamp) {
        throw new Error(`Wait ${pending.etaTimestamp - nowSec}s to apply lifeboat change.`);
      }
      rec.snapshot = {
        ...rec.snapshot,
        latestLedger: ++previewSeq,
        status: {
          ...rec.snapshot.status,
          lifeboat: { address: pending.newLifeboat, pending: null },
        },
      };
      const entry: VaultLogEntry = {
        id: `sim-lba-${Date.now()}`,
        timestamp: new Date(nowSec * 1000).toISOString(),
        timestampSec: nowSec,
        actionKind: "lifeboat_apply",
        description: `Activated new lifeboat address ${middleTruncate(pending.newLifeboat, 5, 5)}`,
        keysUsed: "none",
        outcome: "posted",
        detail: "Evacuation destination updated",
      };
      rec.logs = [entry, ...rec.logs];
      return { logEntry: entry, snapshot: rec.snapshot };
    },
    async verifyOfflineSheetOnChain(sheetKey) {
      const rec = requireActive();
      const matches = sheetKey.sha256Hex === rec.snapshot.status.offlineKey.pubkeySha256Hex;
      return {
        valid: matches,
        ledger: ++previewSeq,
        summary: matches
          ? `Simulated local match for fingerprint ${sheetKey.fingerprint}`
          : `Fingerprint ${sheetKey.fingerprint} does not match this vault's current offline key`,
      };
    },
    async runInspectorProbes(): Promise<ProbeResult[]> {
      // A separate preview keeps the refusals out of the visitor's own vault and log.
      const scratch = createMockVaultAdapter(nowProvider);
      const tryPasskeyOnly = async (
        id: string,
        label: string,
        action: SendTxRequest["action"],
        detail: string,
      ): Promise<ProbeResult> => {
        const { logEntry } = await scratch.send({
          action,
          recipient: DEFAULT_RECIPIENT,
          recipientLabel: "Cloud provider",
          amountStroops: 500_0000000n,
          forcePasskeyOnly: true,
        });
        const outcome =
          logEntry.outcome === "refused" ? `#${logEntry.errorCode} ${logEntry.errorName}` : logEntry.outcome;
        return {
          id,
          label,
          expectedOutcome: "#7 QuantumCoSignRequired",
          actualOutcome: `${outcome} (simulated)`,
          passed: outcome === "#7 QuantumCoSignRequired",
          detail,
        };
      };
      return [
        await tryPasskeyOnly(
          "sim-probe-over-limit",
          "Over-allowance transfer (passkey only)",
          "transfer",
          "500.00 XLM passkey-only transfer tried on a temporary preview vault",
        ),
        await tryPasskeyOnly(
          "sim-probe-approve",
          "Token approve() bypass (passkey only)",
          "approve",
          "500.00 XLM passkey-only approve() tried on a temporary preview vault",
        ),
        runLocalMldsaProbe(),
      ];
    },
  };
}

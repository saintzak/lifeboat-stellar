import { Address, scValToNative, xdr } from "@stellar/stellar-sdk";
import type { PqTier, VaultStatusV2 } from "../../domain/types.ts";
import { bytesToHex, hexToBytes, type WebAuthnAssertion } from "../crypto/webauthn.ts";

type ScvBytesInput = Parameters<typeof xdr.ScVal.scvBytes>[0];

function toBytes(val: Uint8Array): ScvBytesInput {
  return val as unknown as ScvBytesInput;
}

/**
 * Soroban #[contracttype] structs serialize as ScMap sorted lexicographically by key name.
 */
export function scvStruct(fields: Record<string, xdr.ScVal>): xdr.ScVal {
  const entries = Object.keys(fields)
    .sort()
    .map(
      (key) =>
        new xdr.ScMapEntry({
          key: xdr.ScVal.scvSymbol(key),
          val: fields[key],
        }),
    );
  return xdr.ScVal.scvMap(entries);
}

export function encodeOptionalBytes32(bytes32?: Uint8Array | null): xdr.ScVal {
  if (!bytes32) {
    return xdr.ScVal.scvVec([xdr.ScVal.scvSymbol("None")]);
  }
  if (bytes32.length !== 32) {
    throw new Error(`Expected 32-byte OptionalBytes32, got ${bytes32.length}`);
  }
  return xdr.ScVal.scvVec([xdr.ScVal.scvSymbol("Some"), xdr.ScVal.scvBytes(toBytes(bytes32))]);
}

export function encodePasskeySignerV2(params: {
  pubkey65: Uint8Array;
  credId: Uint8Array;
  rpIdHash32?: Uint8Array | null;
  signCount?: number;
  requireUv?: boolean;
}): xdr.ScVal {
  if (params.pubkey65.length !== 65 || params.pubkey65[0] !== 0x04) {
    throw new Error("Passkey public key must be 65-byte uncompressed SEC-1 (0x04...)");
  }
  return scvStruct({
    cred_id: xdr.ScVal.scvBytes(toBytes(params.credId)),
    pubkey: xdr.ScVal.scvBytes(toBytes(params.pubkey65)),
    require_uv: xdr.ScVal.scvBool(params.requireUv ?? true),
    rp_id_hash: encodeOptionalBytes32(params.rpIdHash32),
    sign_count: xdr.ScVal.scvU32(params.signCount ?? 0),
  });
}

/** Backwards-compatible alias forwarding to PasskeySignerV2 layout. */
export function encodePasskeySigner(
  pubkey65: Uint8Array,
  credId: Uint8Array,
  requireUv = true,
): xdr.ScVal {
  return encodePasskeySignerV2({ pubkey65, credId, requireUv });
}

export function encodePolicyConfigV2(params: {
  spendToken: string;
  dailyLimitStroops: bigint;
  windowSecs: number;
  recoveryDelaySecs: number;
  lifeboatDelaySecs: number;
}): xdr.ScVal {
  return scvStruct({
    daily_limit: encodeI128(params.dailyLimitStroops),
    lifeboat_delay_secs: xdr.ScVal.scvU64(xdr.Uint64.fromString(String(params.lifeboatDelaySecs))),
    recovery_delay_secs: xdr.ScVal.scvU64(xdr.Uint64.fromString(String(params.recoveryDelaySecs))),
    spend_token: Address.fromString(params.spendToken).toScVal(),
    window_secs: xdr.ScVal.scvU64(xdr.Uint64.fromString(String(params.windowSecs))),
  });
}

function pqVariantForTier(tier: PqTier): string {
  if (tier === 44) return "Dsa44";
  if (tier === 87) return "Dsa87";
  return "Dsa65";
}

export function encodePqPublicKey(tier: PqTier, publicKey: Uint8Array): xdr.ScVal {
  return xdr.ScVal.scvVec([
    xdr.ScVal.scvSymbol(pqVariantForTier(tier)),
    xdr.ScVal.scvBytes(toBytes(publicKey)),
  ]);
}

export function encodeWebAuthnSig(sig: WebAuthnAssertion): xdr.ScVal {
  return scvStruct({
    authenticator_data: xdr.ScVal.scvBytes(toBytes(sig.authenticatorData)),
    client_data_json: xdr.ScVal.scvBytes(toBytes(sig.clientDataJson)),
    signature: xdr.ScVal.scvBytes(toBytes(sig.signature64)),
  });
}

export function encodeLifeboatSignature(params: {
  passkey?: WebAuthnAssertion;
  pq?: { tier: PqTier; signature: Uint8Array };
}): xdr.ScVal {
  const passkeyVal = params.passkey
    ? xdr.ScVal.scvVec([
        xdr.ScVal.scvSymbol("WebAuthn"),
        encodeWebAuthnSig(params.passkey),
      ])
    : xdr.ScVal.scvVec([xdr.ScVal.scvSymbol("None")]);

  const pqVal = params.pq
    ? xdr.ScVal.scvVec([
        xdr.ScVal.scvSymbol(pqVariantForTier(params.pq.tier)),
        xdr.ScVal.scvBytes(toBytes(params.pq.signature)),
      ])
    : xdr.ScVal.scvVec([xdr.ScVal.scvSymbol("None")]);

  return scvStruct({
    passkey: passkeyVal,
    pq: pqVal,
  });
}

export function encodeI128(value: bigint): xdr.ScVal {
  const mask = (1n << 64n) - 1n;
  const lo = value & mask;
  const hi = BigInt.asIntN(64, value >> 64n);
  return xdr.ScVal.scvI128(
    new xdr.Int128Parts({
      hi: xdr.Int64.fromString(hi.toString()),
      lo: xdr.Uint64.fromString(lo.toString()),
    }),
  );
}

function asUint8Array(v: unknown): Uint8Array {
  if (v instanceof Uint8Array) return v;
  if (typeof v === "string") return hexToBytes(v);
  throw new Error("Expected byte array from scValToNative");
}

function decodeOptionalBytes32(val: unknown): string | null {
  if (Array.isArray(val) && val[0] === "Some" && val[1] !== undefined) {
    return bytesToHex(asUint8Array(val[1]));
  }
  return null;
}

export function decodeAccountStatusV2(scVal: xdr.ScVal): VaultStatusV2 {
  const raw = scValToNative(scVal) as Record<string, unknown>;
  const passkey = raw.passkey as Record<string, unknown>;
  const policy = raw.policy as Record<string, unknown>;
  const recoveryArr = raw.recovery as unknown[];
  const pendingLbArr = raw.pending_lifeboat as unknown[];
  const rawBuckets = (raw.buckets as Array<string | number | bigint>) ?? [];
  const rawSweep = (raw.sweep_tokens as unknown[]) ?? [];

  let recovery: VaultStatusV2["recovery"] = null;
  if (Array.isArray(recoveryArr) && recoveryArr[0] === "Pending" && recoveryArr[1]) {
    const p = recoveryArr[1] as {
      new_passkey: Record<string, unknown>;
      initiated_at: number | bigint;
      eta_timestamp: number | bigint;
      offline_key_sha256: unknown;
    };
    recovery = {
      newPasskeyPubkeyHex: bytesToHex(asUint8Array(p.new_passkey.pubkey)),
      newPasskeyCredIdHex: bytesToHex(asUint8Array(p.new_passkey.cred_id)),
      initiatedAt: Number(p.initiated_at),
      etaTimestamp: Number(p.eta_timestamp),
      offlineKeySha256Hex: bytesToHex(asUint8Array(p.offline_key_sha256)),
    };
  }

  let pendingLifeboat: VaultStatusV2["lifeboat"]["pending"] = null;
  if (Array.isArray(pendingLbArr) && pendingLbArr[0] === "Pending" && pendingLbArr[1]) {
    const p = pendingLbArr[1] as {
      new_lifeboat: unknown;
      eta_timestamp: number | bigint;
    };
    pendingLifeboat = {
      newLifeboat: String(p.new_lifeboat),
      etaTimestamp: Number(p.eta_timestamp),
    };
  }

  const pqTierNum = Number(raw.pq_tier);
  const pqTier: PqTier = pqTierNum === 44 ? 44 : pqTierNum === 87 ? 87 : 65;

  return {
    version: Number(raw.version ?? 2),
    passkey: {
      pubkeyHex: bytesToHex(asUint8Array(passkey.pubkey)),
      credIdHex: bytesToHex(asUint8Array(passkey.cred_id)),
      rpIdHashHex: decodeOptionalBytes32(passkey.rp_id_hash),
      signCount: Number(passkey.sign_count ?? 0),
      requireUv: Boolean(passkey.require_uv ?? true),
    },
    offlineKey: {
      tier: pqTier,
      pubkeySha256Hex: bytesToHex(asUint8Array(raw.pq_pubkey_sha256)),
    },
    policy: {
      spendToken: String(policy.spend_token),
      dailyLimitStroops: BigInt(policy.daily_limit as string | number | bigint),
      windowSecs: Number(policy.window_secs),
      bucketSecs: Number(raw.bucket_secs),
      recoveryDelaySecs: Number(policy.recovery_delay_secs),
      lifeboatDelaySecs: Number(policy.lifeboat_delay_secs),
    },
    allowance: {
      headBucket: Number(raw.head_bucket),
      buckets: rawBuckets.map((b) => BigInt(b)),
      spentRollingStroops: BigInt(raw.spent_rolling as string | number | bigint),
      remainingAllowanceStroops: BigInt(raw.remaining_allowance as string | number | bigint),
    },
    frozen: Boolean(raw.frozen),
    recovery,
    lifeboat: {
      address: String(raw.lifeboat_address),
      pending: pendingLifeboat,
    },
    sweepTokens: rawSweep.map((a) => String(a)),
  };
}

export function stroopsToXlm(stroops: bigint): string {
  const neg = stroops < 0n ? "-" : "";
  const abs = stroops < 0n ? -stroops : stroops;
  const whole = abs / 10_000_000n;
  const frac = (abs % 10_000_000n).toString().padStart(7, "0").replace(/0+$/, "");
  return frac ? `${neg}${whole}.${frac}` : `${neg}${whole}`;
}

export function formatXlm(stroops: bigint, maxFrac = 2): string {
  const whole = stroops / 10_000_000n;
  const fracRaw = (stroops < 0n ? -stroops : stroops) % 10_000_000n;
  const num = Number(whole) + Number(fracRaw) / 10_000_000;
  return new Intl.NumberFormat("en-US", {
    minimumFractionDigits: 0,
    maximumFractionDigits: maxFrac,
  }).format(num);
}

export function formatByteSize(bytes: number): string {
  if (bytes >= 10_240) {
    return `${(bytes / 1024).toFixed(1)} KB`;
  }
  return `${new Intl.NumberFormat("en-US").format(bytes)} B`;
}

export function xlmToStroops(xlm: string | number): bigint {
  const s = String(xlm).trim();
  if (!/^\d+(\.\d{1,7})?$/.test(s)) {
    throw new Error(`Invalid XLM amount: "${s}"`);
  }
  const [w, f = ""] = s.split(".");
  return BigInt(w) * 10_000_000n + BigInt(f.padEnd(7, "0"));
}

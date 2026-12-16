import { scValToNative, xdr } from "@stellar/stellar-sdk";
import type { PqTier } from "../crypto/pq.ts";
import { bytesToHex, hexToBytes, type WebAuthnAssertion } from "../crypto/webauthn.ts";

export interface PendingRecoveryView {
  newPasskeyPubkeyHex: string;
  newPasskeyCredIdHex: string;
  initiatedAt: number;
  etaTimestamp: number;
}

export interface AccountStatusView {
  passkeyPubkeyHex: string;
  passkeyCredIdHex: string;
  pqTier: number;
  pqPubkeySha256Hex: string;
  spendToken: string;
  dailyLimitStroops: bigint;
  windowSecs: number;
  recoveryDelaySecs: number;
  guardianCooldownSecs: number;
  spentInWindowStroops: bigint;
  remainingAllowanceStroops: bigint;
  windowResetsAt: number;
  pendingRecovery: PendingRecoveryView | null;
  recoveryCooldownUntil: number;
}

type ScvBytesInput = Parameters<typeof xdr.ScVal.scvBytes>[0];

function toBytes(val: Uint8Array): ScvBytesInput {
  // stellar-sdk's browser bundle accepts plain Uint8Array at runtime without Node Buffer polyfill.
  return val as unknown as ScvBytesInput;
}

/**
 * Soroban #[contracttype] structs serialize as ScMap with keys sorted lexicographically by ASCII name.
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

export function encodePasskeySigner(pubkey65: Uint8Array, credId: Uint8Array): xdr.ScVal {
  if (pubkey65.length !== 65 || pubkey65[0] !== 0x04) {
    throw new Error("Passkey public key must be 65-byte uncompressed SEC-1 (0x04...)");
  }
  return scvStruct({
    cred_id: xdr.ScVal.scvBytes(toBytes(credId)),
    pubkey: xdr.ScVal.scvBytes(toBytes(pubkey65)),
  });
}

export function encodePqPublicKey(tier: PqTier, publicKey: Uint8Array): xdr.ScVal {
  const variant = tier === 44 ? "Dsa44" : "Dsa65";
  return xdr.ScVal.scvVec([
    xdr.ScVal.scvSymbol(variant),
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
        xdr.ScVal.scvSymbol(params.pq.tier === 44 ? "Dsa44" : "Dsa65"),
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

export function decodeAccountStatus(scVal: xdr.ScVal): AccountStatusView {
  const raw = scValToNative(scVal) as Record<string, unknown>;
  const passkey = raw.passkey as { pubkey: unknown; cred_id: unknown };
  const config = raw.config as Record<string, unknown>;
  const recoveryArr = raw.recovery as unknown[];

  let pendingRecovery: PendingRecoveryView | null = null;
  if (Array.isArray(recoveryArr) && recoveryArr[0] === "Pending" && recoveryArr[1]) {
    const p = recoveryArr[1] as {
      new_passkey: { pubkey: unknown; cred_id: unknown };
      initiated_at: number | bigint;
      eta_timestamp: number | bigint;
    };
    pendingRecovery = {
      newPasskeyPubkeyHex: bytesToHex(asUint8Array(p.new_passkey.pubkey)),
      newPasskeyCredIdHex: bytesToHex(asUint8Array(p.new_passkey.cred_id)),
      initiatedAt: Number(p.initiated_at),
      etaTimestamp: Number(p.eta_timestamp),
    };
  }

  return {
    passkeyPubkeyHex: bytesToHex(asUint8Array(passkey.pubkey)),
    passkeyCredIdHex: bytesToHex(asUint8Array(passkey.cred_id)),
    pqTier: Number(raw.pq_tier),
    pqPubkeySha256Hex: bytesToHex(asUint8Array(raw.pq_pubkey_sha256)),
    spendToken: String(config.spend_token),
    dailyLimitStroops: BigInt(config.daily_limit as string | number | bigint),
    windowSecs: Number(config.window_secs),
    recoveryDelaySecs: Number(config.recovery_delay_secs),
    guardianCooldownSecs: Number(config.guardian_cooldown_secs),
    spentInWindowStroops: BigInt(raw.spent_in_window as string | number | bigint),
    remainingAllowanceStroops: BigInt(raw.remaining_daily_allowance as string | number | bigint),
    windowResetsAt: Number(raw.window_resets_at),
    pendingRecovery,
    recoveryCooldownUntil: Number(raw.recovery_cooldown_until),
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

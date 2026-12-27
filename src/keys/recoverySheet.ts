import { sha256 } from "@noble/hashes/sha2.js";
import { ml_dsa44, ml_dsa65, ml_dsa87 } from "@noble/post-quantum/ml-dsa.js";
import QRCode from "qrcode";
import type { PqTier } from "../domain/types.ts";
import { bytesToHex, hexToBytes } from "../lib/crypto/webauthn.ts";

export const AUTH_CONTEXT_V2 = "lifeboat:auth:v2";
export const AUTH_CONTEXT_V2_BYTES = new TextEncoder().encode(AUTH_CONTEXT_V2);

const CROCKFORD = "0123456789ABCDEFGHJKMNPQRSTVWXYZ";
const TIER_BYTE: Record<PqTier, number> = { 44: 44, 65: 65, 87: 87 };

export const PQ_KEY_LENGTHS_V2: Record<PqTier, { pk: number; sk: number; sig: number }> = {
  44: { pk: 1312, sk: 2560, sig: 2420 },
  65: { pk: 1952, sk: 4032, sig: 3309 },
  87: { pk: 2592, sk: 4896, sig: 4627 },
};

export interface DerivedPqKeypair {
  tier: PqTier;
  seed32Hex?: string;
  publicKey: Uint8Array;
  secretKey: Uint8Array;
  publicKeyHex: string;
  secretKeyHex: string;
  sha256Hex: string;
  fingerprint: string;
  sheetCode?: string;
}

function suiteForTier(tier: PqTier) {
  if (tier === 44) return ml_dsa44;
  if (tier === 87) return ml_dsa87;
  return ml_dsa65;
}

function encodeCrockford35Bytes(payload35: Uint8Array): string {
  if (payload35.length !== 35) {
    throw new Error(`Expected 35-byte recovery payload, got ${payload35.length}`);
  }
  let out = "";
  let buffer = 0;
  let bitsLeft = 0;
  for (const byte of payload35) {
    buffer = (buffer << 8) | byte;
    bitsLeft += 8;
    while (bitsLeft >= 5) {
      bitsLeft -= 5;
      out += CROCKFORD[(buffer >> bitsLeft) & 0x1f];
    }
  }
  // 35 * 8 = 280 bits = 56 exact 5-bit symbols, 0 remainder.
  const groups: string[] = [];
  for (let i = 0; i < 56; i += 7) {
    groups.push(out.slice(i, i + 7));
  }
  return groups.join("-");
}

/** Reads handwritten look-alikes the way the code was printed: O as 0, I and L as 1. */
export function normalizeSheetSymbols(raw: string): string {
  return raw
    .toUpperCase()
    .replace(/[\s-]+/g, "")
    .replace(/[IL]/g, "1")
    .replace(/O/g, "0");
}

function decodeCrockford56Chars(rawInput: string): Uint8Array {
  let code = rawInput.trim();
  if (/^lifeboat:\/\//i.test(code)) {
    code = new URL(code).searchParams.get("k") ?? "";
  }
  const clean = normalizeSheetSymbols(code);

  if (clean.length !== 56) {
    throw new Error(
      `Recovery sheet code must be 8 groups of 7 characters (got ${clean.length} symbols).`,
    );
  }

  const out = new Uint8Array(35);
  let buffer = 0;
  let bitsLeft = 0;
  let byteIdx = 0;

  for (const ch of clean) {
    const val = CROCKFORD.indexOf(ch);
    if (val === -1) {
      throw new Error(`Invalid character "${ch}" in recovery sheet code.`);
    }
    buffer = (buffer << 5) | val;
    bitsLeft += 5;
    if (bitsLeft >= 8) {
      bitsLeft -= 8;
      out[byteIdx++] = (buffer >> bitsLeft) & 0xff;
    }
  }

  return out;
}

export function encodeSeedAsSheetCode(seed32: Uint8Array, tier: PqTier = 65): string {
  if (seed32.length !== 32) {
    throw new Error(`Recovery seed must be 32 bytes, got ${seed32.length}`);
  }
  const body = new Uint8Array(33);
  body[0] = TIER_BYTE[tier];
  body.set(seed32, 1);
  const checksum = sha256(body);

  const payload35 = new Uint8Array(35);
  payload35.set(body, 0);
  payload35[33] = checksum[0];
  payload35[34] = checksum[1];
  return encodeCrockford35Bytes(payload35);
}

export function decodeSheetCode(code: string): { tier: PqTier; seed32: Uint8Array } {
  const payload35 = decodeCrockford56Chars(code);
  const tierByte = payload35[0];
  const tier: PqTier | null =
    tierByte === 44 ? 44 : tierByte === 65 ? 65 : tierByte === 87 ? 87 : null;
  if (!tier) {
    throw new Error(`Unsupported ML-DSA tier byte in recovery sheet (${tierByte}).`);
  }

  const expected = sha256(payload35.slice(0, 33));
  if (payload35[33] !== expected[0] || payload35[34] !== expected[1]) {
    throw new Error("Recovery sheet checksum mismatch: verify every group carefully.");
  }

  return {
    tier,
    seed32: payload35.slice(1, 33),
  };
}

export function derivePqFromSeed(seed32: Uint8Array, tier: PqTier = 65): DerivedPqKeypair {
  if (seed32.length !== 32) {
    throw new Error("Expected 32-byte seed.");
  }
  const suite = suiteForTier(tier);
  const { publicKey, secretKey } = suite.keygen(seed32);
  const sha256Hex = bytesToHex(sha256(publicKey));
  return {
    tier,
    seed32Hex: bytesToHex(seed32),
    publicKey,
    secretKey,
    publicKeyHex: bytesToHex(publicKey),
    secretKeyHex: bytesToHex(secretKey),
    sha256Hex,
    fingerprint: `${sha256Hex.slice(0, 4)}-${sha256Hex.slice(4, 8)}`.toUpperCase(),
    sheetCode: encodeSeedAsSheetCode(seed32, tier),
  };
}

export function generateRecoverySheetKey(tier: PqTier = 65): DerivedPqKeypair {
  const seed32 = new Uint8Array(32);
  crypto.getRandomValues(seed32);
  return derivePqFromSeed(seed32, tier);
}

interface RecoveryJson {
  tier?: number;
  publicKeyHex?: string;
  secretKeyHex?: string;
  seed32Hex?: string;
}

function parseRecoveryJson(text: string): RecoveryJson {
  try {
    return JSON.parse(text) as RecoveryJson;
  } catch {
    throw new Error("This recovery file is incomplete. Paste all of it, or enter the 8-group sheet code.");
  }
}

/** Returns the sheet code only when it belongs to the vault with this offline key, otherwise "". */
export function sheetCodeForVault(sheetCode: string | null | undefined, pubkeySha256Hex: string): string {
  if (!sheetCode) return "";
  try {
    return parseOfflineRecoveryInput(sheetCode).sha256Hex === pubkeySha256Hex ? sheetCode : "";
  } catch {
    return "";
  }
}

export function parseOfflineRecoveryInput(raw: string): DerivedPqKeypair {
  const trimmed = raw.trim();
  if (trimmed.startsWith("{")) {
    const parsed = parseRecoveryJson(trimmed);
    const tier: PqTier | null =
      parsed.tier === 44 ? 44 : parsed.tier === 65 ? 65 : parsed.tier === 87 ? 87 : null;
    if (!tier) {
      throw new Error("Recovery JSON missing valid ML-DSA tier (44, 65, or 87).");
    }
    if (parsed.seed32Hex) {
      return derivePqFromSeed(hexToBytes(parsed.seed32Hex), tier);
    }
    if (!parsed.publicKeyHex || !parsed.secretKeyHex) {
      throw new Error("Recovery JSON missing publicKeyHex / secretKeyHex.");
    }
    const publicKey = hexToBytes(parsed.publicKeyHex);
    const secretKey = hexToBytes(parsed.secretKeyHex);
    const sha256Hex = bytesToHex(sha256(publicKey));
    return {
      tier,
      publicKey,
      secretKey,
      publicKeyHex: bytesToHex(publicKey),
      secretKeyHex: bytesToHex(secretKey),
      sha256Hex,
      fingerprint: `${sha256Hex.slice(0, 4)}-${sha256Hex.slice(4, 8)}`.toUpperCase(),
    };
  }

  const { tier, seed32 } = decodeSheetCode(trimmed);
  return derivePqFromSeed(seed32, tier);
}

export async function renderRecoverySheetQrSvg(
  sheetCode: string,
  vaultAddress: string,
): Promise<string> {
  const payload = `lifeboat://recover?k=${sheetCode}&v=${vaultAddress}`;
  return QRCode.toString(payload, {
    type: "svg",
    margin: 1,
    errorCorrectionLevel: "M",
    color: {
      dark: "#13202F",
      light: "#FBF9F3",
    },
  });
}

export function signPayloadV2WithPq(
  payload32: Uint8Array,
  secretKey: Uint8Array,
  tier: PqTier = 65,
  contextBytes: Uint8Array = AUTH_CONTEXT_V2_BYTES,
): Uint8Array {
  if (payload32.length !== 32) {
    throw new Error(`Expected 32-byte payload, got ${payload32.length}`);
  }
  const expectedSkLen = PQ_KEY_LENGTHS_V2[tier].sk;
  if (secretKey.length !== expectedSkLen) {
    throw new Error(`Expected ${expectedSkLen}-byte ML-DSA-${tier} key, got ${secretKey.length}`);
  }
  return suiteForTier(tier).sign(payload32, secretKey, { context: contextBytes });
}

export function verifyPayloadV2WithPq(
  signature: Uint8Array,
  payload32: Uint8Array,
  publicKey: Uint8Array,
  tier: PqTier = 65,
  contextBytes: Uint8Array = AUTH_CONTEXT_V2_BYTES,
): boolean {
  return suiteForTier(tier).verify(signature, payload32, publicKey, { context: contextBytes });
}

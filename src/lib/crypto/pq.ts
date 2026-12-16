import { sha256 } from "@noble/hashes/sha2.js";
import { ml_dsa44, ml_dsa65, ml_dsa87 } from "@noble/post-quantum/ml-dsa.js";
import { bytesToHex, hexToBytes } from "./webauthn.ts";

export type PqTier = 44 | 65 | 87;

export const AUTH_CONTEXT_STRING = "lifeboat:auth:v2";
export const AUTH_CONTEXT_BYTES = new TextEncoder().encode(AUTH_CONTEXT_STRING);

export interface PqKeypair {
  tier: PqTier;
  publicKey: Uint8Array;
  secretKey: Uint8Array;
  publicKeyHex: string;
  secretKeyHex: string;
  sha256Hex: string;
}

export interface RecoveryKitFile {
  format: "lifeboat-pq-kit/v1" | "lifeboat-pq-kit/v2";
  createdAt: string;
  network: "testnet";
  tier: PqTier;
  vaultAddress: string;
  publicKeyHex: string;
  secretKeyHex: string;
  sha256Hex: string;
}

export const PQ_KEY_LENGTHS: Record<PqTier, { pk: number; sk: number; sig: number }> = {
  44: { pk: 1312, sk: 2560, sig: 2420 },
  65: { pk: 1952, sk: 4032, sig: 3309 },
  87: { pk: 2592, sk: 4896, sig: 4627 },
};

function suiteForTier(tier: PqTier) {
  if (tier === 44) return ml_dsa44;
  if (tier === 87) return ml_dsa87;
  return ml_dsa65;
}

export function generatePqKeypair(tier: PqTier = 65, seed?: Uint8Array): PqKeypair {
  const suite = suiteForTier(tier);
  const { publicKey, secretKey } = seed ? suite.keygen(seed) : suite.keygen();
  return {
    tier,
    publicKey,
    secretKey,
    publicKeyHex: bytesToHex(publicKey),
    secretKeyHex: bytesToHex(secretKey),
    sha256Hex: bytesToHex(sha256(publicKey)),
  };
}

export function signWithPqKey(
  payload32: Uint8Array,
  secretKey: Uint8Array,
  tier: PqTier = 65,
  contextBytes: Uint8Array = AUTH_CONTEXT_BYTES,
): Uint8Array {
  if (payload32.length !== 32) {
    throw new Error(`Expected 32-byte payload, got ${payload32.length}`);
  }
  const expectedSkLen = PQ_KEY_LENGTHS[tier].sk;
  if (secretKey.length !== expectedSkLen) {
    throw new Error(`Expected ${expectedSkLen}-byte ML-DSA-${tier} secret key, got ${secretKey.length}`);
  }
  return suiteForTier(tier).sign(payload32, secretKey, { context: contextBytes });
}

export function verifyPqSignature(
  signature: Uint8Array,
  payload32: Uint8Array,
  publicKey: Uint8Array,
  tier: PqTier = 65,
  contextBytes: Uint8Array = AUTH_CONTEXT_BYTES,
): boolean {
  return suiteForTier(tier).verify(signature, payload32, publicKey, {
    context: contextBytes,
  });
}

export function buildRecoveryKitJson(
  vaultAddress: string,
  kp: Pick<PqKeypair, "tier" | "publicKeyHex" | "secretKeyHex" | "sha256Hex">,
): string {
  const kit: RecoveryKitFile = {
    format: "lifeboat-pq-kit/v2",
    createdAt: new Date().toISOString(),
    network: "testnet",
    tier: kp.tier,
    vaultAddress,
    publicKeyHex: kp.publicKeyHex,
    secretKeyHex: kp.secretKeyHex,
    sha256Hex: kp.sha256Hex,
  };
  return JSON.stringify(kit, null, 2);
}

export function parseRecoveryKitJson(rawJson: string): RecoveryKitFile {
  const parsed = JSON.parse(rawJson) as Partial<RecoveryKitFile>;
  if (parsed.format !== "lifeboat-pq-kit/v1" && parsed.format !== "lifeboat-pq-kit/v2") {
    throw new Error("Unsupported recovery kit format");
  }
  const tier =
    parsed.tier === 44 || parsed.tier === 65 || parsed.tier === 87 ? parsed.tier : null;
  if (!tier || !parsed.publicKeyHex || !parsed.secretKeyHex || !parsed.vaultAddress) {
    throw new Error("Incomplete recovery kit fields");
  }
  const pk = hexToBytes(parsed.publicKeyHex);
  const sk = hexToBytes(parsed.secretKeyHex);
  const expected = PQ_KEY_LENGTHS[tier];
  if (pk.length !== expected.pk || sk.length !== expected.sk) {
    throw new Error(`Invalid ML-DSA-${tier} key lengths in recovery kit`);
  }
  return {
    format: parsed.format,
    createdAt: parsed.createdAt ?? "",
    network: "testnet",
    tier,
    vaultAddress: parsed.vaultAddress,
    publicKeyHex: parsed.publicKeyHex,
    secretKeyHex: parsed.secretKeyHex,
    sha256Hex: parsed.sha256Hex ?? bytesToHex(sha256(pk)),
  };
}

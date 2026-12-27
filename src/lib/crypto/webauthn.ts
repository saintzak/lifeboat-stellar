import { p256 } from "@noble/curves/nist.js";
import { sha256 } from "@noble/hashes/sha2.js";

const P256_ORDER =
  0xffffffff00000000ffffffffffffffffbce6faada7179e84f3b9cac2fc632551n;
const P256_HALF_ORDER = P256_ORDER >> 1n;

export interface PasskeyIdentity {
  mode: "hardware" | "virtual";
  label: string;
  pubkeyHex: string; // 65-byte uncompressed SEC-1 (0x04 || X || Y)
  credIdHex: string;
  virtualSecretHex?: string;
}

export interface WebAuthnAssertion {
  authenticatorData: Uint8Array;
  clientDataJson: Uint8Array;
  signature64: Uint8Array;
}

export function bytesToHex(bytes: Uint8Array): string {
  return Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");
}

export function hexToBytes(hex: string): Uint8Array {
  const clean = hex.trim().replace(/^0x/i, "");
  if (clean.length % 2 !== 0) {
    throw new Error(`Invalid hex length: ${clean.length}`);
  }
  const out = new Uint8Array(clean.length / 2);
  for (let i = 0; i < out.length; i++) {
    out[i] = Number.parseInt(clean.slice(i * 2, i * 2 + 2), 16);
  }
  return out;
}

export function bytesToBase64Url(bytes: Uint8Array): string {
  let bin = "";
  for (let i = 0; i < bytes.length; i++) {
    bin += String.fromCharCode(bytes[i]);
  }
  return btoa(bin).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

function bytesToBigInt(bytes: Uint8Array): bigint {
  let acc = 0n;
  for (const b of bytes) {
    acc = (acc << 8n) | BigInt(b);
  }
  return acc;
}

function bigIntToBytes32(val: bigint): Uint8Array {
  const hex = val.toString(16).padStart(64, "0");
  return hexToBytes(hex);
}

/**
 * Converts an ASN.1 DER ECDSA P-256 signature into Soroban's 64-byte compact low-S format.
 */
export function derToCompactLowS(der: Uint8Array): Uint8Array {
  if (der.length < 8 || der[0] !== 0x30) {
    throw new Error("Invalid DER ECDSA sequence header");
  }
  let offset = 2;
  if ((der[1] & 0x80) !== 0) {
    offset = 2 + (der[1] & 0x7f);
  }
  if (der[offset] !== 0x02) {
    throw new Error("Missing DER INTEGER marker for R");
  }
  const rLen = der[offset + 1];
  const rRaw = der.slice(offset + 2, offset + 2 + rLen);
  offset += 2 + rLen;

  if (der[offset] !== 0x02) {
    throw new Error("Missing DER INTEGER marker for S");
  }
  const sLen = der[offset + 1];
  const sRaw = der.slice(offset + 2, offset + 2 + sLen);

  const r = bytesToBigInt(rRaw);
  let s = bytesToBigInt(sRaw);
  if (s > P256_HALF_ORDER) {
    s = P256_ORDER - s;
  }

  const out = new Uint8Array(64);
  out.set(bigIntToBytes32(r), 0);
  out.set(bigIntToBytes32(s), 32);
  return out;
}

/**
 * Extracts uncompressed 65-byte SEC-1 P-256 public key from SubjectPublicKeyInfo (SPKI DER).
 */
export function spkiToSec1Uncompressed(spki: Uint8Array): Uint8Array {
  if (spki.length < 65) {
    throw new Error("SPKI key shorter than 65 bytes");
  }
  const candidate = spki.slice(spki.length - 65);
  if (candidate[0] !== 0x04) {
    throw new Error("Expected uncompressed P-256 point (0x04) in SPKI");
  }
  return candidate;
}

export function createVirtualPasskey(label = "Demo Virtual Passkey", seed?: Uint8Array): PasskeyIdentity {
  const secretKey = seed ? seed : p256.utils.randomSecretKey();
  const pubkey = p256.getPublicKey(secretKey, false);
  const credBytes = sha256(pubkey).slice(0, 24);
  return {
    mode: "virtual",
    label,
    pubkeyHex: bytesToHex(pubkey),
    credIdHex: bytesToHex(credBytes),
    virtualSecretHex: bytesToHex(secretKey),
  };
}

export function signChallengeWithVirtualPasskey(
  payload32: Uint8Array,
  virtualSecretHex: string,
  origin = typeof window !== "undefined" ? window.location.origin : "https://lifeboat.localhost",
): WebAuthnAssertion {
  if (payload32.length !== 32) {
    throw new Error(`Expected 32-byte payload, got ${payload32.length}`);
  }
  const rpHash = sha256(new TextEncoder().encode("lifeboat.localhost"));
  const authenticatorData = new Uint8Array(37);
  authenticatorData.set(rpHash, 0);
  authenticatorData[32] = 0x05; // UP | UV

  const clientDataStr = JSON.stringify({
    type: "webauthn.get",
    challenge: bytesToBase64Url(payload32),
    origin,
  });
  const clientDataJson = new TextEncoder().encode(clientDataStr);
  const clientDataHash = sha256(clientDataJson);

  const signedMsg = new Uint8Array(authenticatorData.length + clientDataHash.length);
  signedMsg.set(authenticatorData, 0);
  signedMsg.set(clientDataHash, authenticatorData.length);

  const secretKey = hexToBytes(virtualSecretHex);
  const signature64 = p256.sign(signedMsg, secretKey, { lowS: true, prehash: true });

  return {
    authenticatorData,
    clientDataJson,
    signature64,
  };
}

/** Browsers report a closed, timed out or unsupported prompt with one vague NotAllowedError. */
function explainClosedPrompt(message: string) {
  return (err: unknown): never => {
    throw err instanceof DOMException && err.name === "NotAllowedError" ? new Error(message) : err;
  };
}

export async function createHardwarePasskey(label = "Lifeboat Passkey"): Promise<PasskeyIdentity> {
  if (typeof window === "undefined" || !window.PublicKeyCredential || !navigator.credentials) {
    throw new Error("WebAuthn hardware passkeys are unavailable in this environment.");
  }
  const challenge = crypto.getRandomValues(new Uint8Array(32));
  const userId = crypto.getRandomValues(new Uint8Array(16));
  const cred = (await navigator.credentials.create({
    publicKey: {
      challenge,
      rp: { name: "Lifeboat Stellar Vault", id: window.location.hostname },
      user: {
        id: userId,
        name: label,
        displayName: label,
      },
      pubKeyCredParams: [{ type: "public-key", alg: -7 }],
      authenticatorSelection: {
        residentKey: "preferred",
        userVerification: "required",
      },
      timeout: 60_000,
    },
  }).catch(
    explainClosedPrompt(
      "No passkey was created. Nothing was submitted. Try again, or use a phone or a security key. Windows Hello needs Windows 11 22H2 or later.",
    ),
  )) as PublicKeyCredential | null;

  if (!cred) {
    throw new Error("Passkey registration was cancelled.");
  }
  const response = cred.response as AuthenticatorAttestationResponse;
  const spki = response.getPublicKey?.();
  if (!spki) {
    throw new Error("Browser did not expose SPKI public key; use the Virtual P-256 Passkey mode.");
  }
  const pubkey = spkiToSec1Uncompressed(new Uint8Array(spki));
  return {
    mode: "hardware",
    label,
    pubkeyHex: bytesToHex(pubkey),
    credIdHex: bytesToHex(new Uint8Array(cred.rawId)),
  };
}

export async function signChallengeWithHardwarePasskey(
  payload32: Uint8Array,
  credIdHex: string,
): Promise<WebAuthnAssertion> {
  if (typeof window === "undefined" || !window.PublicKeyCredential || !navigator.credentials) {
    throw new Error("WebAuthn hardware passkeys are unavailable in this environment.");
  }
  const cred = (await navigator.credentials.get({
    publicKey: {
      challenge: payload32 as Uint8Array<ArrayBuffer>,
      allowCredentials: [
        {
          type: "public-key",
          id: hexToBytes(credIdHex) as Uint8Array<ArrayBuffer>,
        },
      ],
      userVerification: "required",
      timeout: 60_000,
    },
  }).catch(
    explainClosedPrompt("The passkey prompt was closed or timed out. Nothing was submitted, so you can try again."),
  )) as PublicKeyCredential | null;

  if (!cred) {
    throw new Error("Passkey signature prompt was cancelled.");
  }
  const response = cred.response as AuthenticatorAssertionResponse;
  return {
    authenticatorData: new Uint8Array(response.authenticatorData),
    clientDataJson: new Uint8Array(response.clientDataJSON),
    signature64: derToCompactLowS(new Uint8Array(response.signature)),
  };
}

export async function signChallengeWithPasskey(
  payload32: Uint8Array,
  identity: PasskeyIdentity,
): Promise<WebAuthnAssertion> {
  if (identity.mode === "virtual") {
    if (!identity.virtualSecretHex) {
      throw new Error("Virtual passkey secret key is missing.");
    }
    return signChallengeWithVirtualPasskey(payload32, identity.virtualSecretHex);
  }
  return signChallengeWithHardwarePasskey(payload32, identity.credIdHex);
}

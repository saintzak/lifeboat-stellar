import { afterEach, describe, expect, it, vi } from "vitest";
import { p256 } from "@noble/curves/nist.js";
import { sha256 } from "@noble/hashes/sha2.js";
import { Address, scValToNative, xdr } from "@stellar/stellar-sdk";
import {
  generatePqKeypair,
  signWithPqKey,
  verifyPqSignature,
} from "../src/lib/crypto/pq.ts";
import {
  bytesToBase64Url,
  bytesToHex,
  createHardwarePasskey,
  createVirtualPasskey,
  derToCompactLowS,
  hexToBytes,
  signChallengeWithHardwarePasskey,
  signChallengeWithVirtualPasskey,
} from "../src/lib/crypto/webauthn.ts";
import {
  extractContractErrorCode,
  SorobanPolicyError,
} from "../src/lib/soroban/lifeboatClient.ts";
import {
  decodeAccountStatusV2,
  encodeI128,
  encodeLifeboatSignature,
  encodePasskeySignerV2,
  encodePolicyConfigV2,
  encodePqPublicKey,
  scvStruct,
  xlmToStroops,
} from "../src/lib/soroban/scval.ts";
import { formatByteSize, formatXlm } from "../src/domain/format.ts";
import { POLICY_ERRORS } from "../src/domain/policy.ts";

describe("Lifeboat post-quantum & WebAuthn crypto primitives", () => {
  it("generates ML-DSA-65 keys, signs 32-byte payload with domain context, and rejects mutations", () => {
    const seed = new Uint8Array(32).fill(9);
    const kp = generatePqKeypair(65, seed);
    expect(kp.publicKey.length).toBe(1952);
    expect(kp.secretKey.length).toBe(4032);

    const payload = new Uint8Array(32).fill(0x42);
    const sig = signWithPqKey(payload, kp.secretKey, 65);
    expect(sig.length).toBe(3309);
    expect(verifyPqSignature(sig, payload, kp.publicKey, 65)).toBe(true);

    const tampered = new Uint8Array(sig);
    tampered[0] ^= 0x01;
    expect(verifyPqSignature(tampered, payload, kp.publicKey, 65)).toBe(false);

    const kp87 = generatePqKeypair(87, seed);
    expect(kp87.publicKey.length).toBe(2592);
    expect(kp87.secretKey.length).toBe(4896);
    const sig87 = signWithPqKey(payload, kp87.secretKey, 87);
    expect(sig87.length).toBe(4627);
    expect(verifyPqSignature(sig87, payload, kp87.publicKey, 87)).toBe(true);
  });

  it("signs WebAuthn payload with virtual P-256 passkey and verifies low-S ECDSA digest", () => {
    const seed = new Uint8Array(32).fill(0x13);
    const id = createVirtualPasskey("Test Key", seed);
    expect(hexToBytes(id.pubkeyHex).length).toBe(65);
    expect(id.pubkeyHex.startsWith("04")).toBe(true);

    const payload = new Uint8Array(32).fill(0x7a);
    const assertion = signChallengeWithVirtualPasskey(payload, id.virtualSecretHex!);
    expect(assertion.authenticatorData.length).toBe(37);
    expect(assertion.authenticatorData[32] & 0x01).toBe(1);
    expect(assertion.signature64.length).toBe(64);

    const cdStr = new TextDecoder().decode(assertion.clientDataJson);
    expect(cdStr).toContain('"type":"webauthn.get"');
    expect(cdStr).toContain(`"challenge":"${bytesToBase64Url(payload)}"`);

    const signedMsg = new Uint8Array(
      assertion.authenticatorData.length + 32,
    );
    signedMsg.set(assertion.authenticatorData, 0);
    signedMsg.set(sha256(assertion.clientDataJson), assertion.authenticatorData.length);
    const digest = sha256(signedMsg);
    expect(
      p256.verify(assertion.signature64, digest, hexToBytes(id.pubkeyHex), { prehash: false }),
    ).toBe(true);
  });

  it("normalizes high-S DER ECDSA signatures to canonical low-S 64-byte compact format", () => {
    const P256_N =
      0xffffffff00000000ffffffffffffffffbce6faada7179e84f3b9cac2fc632551n;
    const rBytes = new Uint8Array(32).fill(0x11);
    // Construct a high-S value (> N/2)
    const highS = P256_N - 0x123456n;
    const sHex = highS.toString(16).padStart(64, "0");
    const sBytes = hexToBytes(sHex);

    // DER SEQUENCE { INTEGER 0x00+r (if MSB set) / r, INTEGER 0x00+s }
    const sWithPad = sBytes[0] & 0x80 ? new Uint8Array([0x00, ...sBytes]) : sBytes;
    const bodyLen = 2 + rBytes.length + 2 + sWithPad.length;
    const der = new Uint8Array([
      0x30,
      bodyLen,
      0x02,
      rBytes.length,
      ...rBytes,
      0x02,
      sWithPad.length,
      ...sWithPad,
    ]);

    const compact = derToCompactLowS(der);
    expect(compact.length).toBe(64);
    expect(bytesToHex(compact.slice(0, 32))).toBe(bytesToHex(rBytes));
    const lowSOut = BigInt("0x" + bytesToHex(compact.slice(32)));
    expect(lowSOut).toBe(0x123456n);
  });

  it("encodes Soroban structs sorted lexicographically and LifeboatSignature variants cleanly", () => {
    const mapped = scvStruct({
      pubkey: xdr.ScVal.scvU32(2),
      cred_id: xdr.ScVal.scvU32(1),
    });
    const keys = (mapped.value as xdr.ScMapEntry[]).map((e) => String(e.key.value));
    expect(keys).toEqual(["cred_id", "pubkey"]);

    const id = createVirtualPasskey("X", new Uint8Array(32).fill(5));
    const passkeySc = encodePasskeySignerV2({
      pubkey65: hexToBytes(id.pubkeyHex),
      credId: hexToBytes(id.credIdHex),
      signCount: 3,
      requireUv: true,
    });
    expect((passkeySc.value as xdr.ScMapEntry[]).map((e) => String(e.key.value))).toEqual([
      "cred_id",
      "pubkey",
      "require_uv",
      "rp_id_hash",
      "sign_count",
    ]);

    const policySc = encodePolicyConfigV2({
      spendToken: "CDLZFC3SYJYDZT7K67VZ75HPJVIEUVNIXF47ZG2FB2RMQQVU2HHGCYSC",
      dailyLimitStroops: 100_0000000n,
      windowSecs: 86_400,
      recoveryDelaySecs: 60,
      lifeboatDelaySecs: 60,
    });
    expect((policySc.value as xdr.ScMapEntry[]).map((e) => String(e.key.value))).toEqual([
      "daily_limit",
      "lifeboat_delay_secs",
      "recovery_delay_secs",
      "spend_token",
      "window_secs",
    ]);

    const kp87 = generatePqKeypair(87, new Uint8Array(32).fill(7));
    expect(scValToNative(encodePqPublicKey(87, kp87.publicKey))[0]).toBe("Dsa87");
    expect(POLICY_ERRORS).toHaveLength(25);

    const kp = generatePqKeypair(65, new Uint8Array(32).fill(3));
    const pqSc = encodePqPublicKey(65, kp.publicKey);
    expect(scValToNative(pqSc)[0]).toBe("Dsa65");

    const sigSc = encodeLifeboatSignature({
      pq: { tier: 65, signature: new Uint8Array(3309).fill(1) },
    });
    const sigEntries = sigSc.value as xdr.ScMapEntry[];
    expect(sigEntries.map((e) => String(e.key.value))).toEqual(["passkey", "pq"]);
    const sigDecoded = scValToNative(sigSc) as { passkey: unknown[]; pq: unknown[] };
    expect(sigDecoded.passkey[0]).toBe("None");
    expect(sigDecoded.pq[0]).toBe("Dsa65");

    expect(xlmToStroops("45.5")).toBe(455_000_000n);
    expect(formatByteSize(19017)).toBe("18.6 KB");
    expect(scValToNative(encodeI128(1_000_000_000n))).toBe(1_000_000_000n);
  });

  it("reads the same amount in every place and refuses commas", () => {
    expect(xlmToStroops(100)).toBe(1_000_000_000n);
    expect(xlmToStroops(" 1.0000001 ")).toBe(10_000_001n);
    for (const typed of ["1,5", "1,500", "1,500.00"]) {
      expect(() => xlmToStroops(typed)).toThrow(/Use a dot for decimals/);
    }
    for (const typed of ["", ".5", "5.", "1e3", "-1", "+1", "0.12345678", "Infinity"]) {
      expect(() => xlmToStroops(typed)).toThrow(/up to 7 decimals/);
    }
  });

  it("never hides a small remainder when showing an amount", () => {
    expect([10_000n, 1_000_090_000n, 350_000_000n, 24_550_000_000n, 1n, 0n].map(formatXlm)).toEqual([
      "0.001",
      "100.009",
      "35.00",
      "2,455.00",
      "0.0000001",
      "0.00",
    ]);
  });

  it("decodes a complete get_status() value", () => {
    const passkey = createVirtualPasskey("Status", new Uint8Array(32).fill(6));
    const replacement = createVirtualPasskey("Next", new Uint8Array(32).fill(8));
    const signer = (id: typeof passkey, rpIdHash32?: Uint8Array) =>
      encodePasskeySignerV2({
        pubkey65: hexToBytes(id.pubkeyHex),
        credId: hexToBytes(id.credIdHex),
        rpIdHash32,
        signCount: 4,
      });
    const bytes = (fill: number) =>
      xdr.ScVal.scvBytes(new Uint8Array(32).fill(fill) as unknown as Parameters<typeof xdr.ScVal.scvBytes>[0]);
    const u64 = (n: number) => xdr.ScVal.scvU64(xdr.Uint64.fromString(String(n)));
    const token = "CDLZFC3SYJYDZT7K67VZ75HPJVIEUVNIXF47ZG2FB2RMQQVU2HHGCYSC";
    const tokenVal = Address.fromString(token).toScVal();
    const pending = (fields: Record<string, xdr.ScVal>) =>
      xdr.ScVal.scvVec([xdr.ScVal.scvSymbol("Pending"), scvStruct(fields)]);

    const status = decodeAccountStatusV2(
      scvStruct({
        version: xdr.ScVal.scvU32(2),
        passkey: signer(passkey, new Uint8Array(32).fill(0xab)),
        pq_tier: xdr.ScVal.scvU32(87),
        pq_pubkey_sha256: bytes(0xcd),
        policy: encodePolicyConfigV2({
          spendToken: token,
          dailyLimitStroops: 1_000_000_000n,
          windowSecs: 240,
          recoveryDelaySecs: 60,
          lifeboatDelaySecs: 90,
        }),
        bucket_secs: u64(10),
        head_bucket: u64(42),
        buckets: xdr.ScVal.scvVec([encodeI128(5n), encodeI128(0n)]),
        spent_rolling: encodeI128(5n),
        remaining_allowance: encodeI128(999_999_995n),
        frozen: xdr.ScVal.scvBool(true),
        recovery: pending({
          new_passkey: signer(replacement),
          initiated_at: u64(100),
          eta_timestamp: u64(160),
          offline_key_sha256: bytes(0xcd),
        }),
        lifeboat_address: tokenVal,
        pending_lifeboat: pending({ new_lifeboat: tokenVal, eta_timestamp: u64(200) }),
        sweep_tokens: xdr.ScVal.scvVec([tokenVal]),
      }),
    );

    expect(status).toEqual({
      version: 2,
      passkey: {
        pubkeyHex: passkey.pubkeyHex,
        credIdHex: passkey.credIdHex,
        rpIdHashHex: "ab".repeat(32),
        signCount: 4,
        requireUv: true,
      },
      offlineKey: { tier: 87, pubkeySha256Hex: "cd".repeat(32) },
      policy: {
        spendToken: token,
        dailyLimitStroops: 1_000_000_000n,
        windowSecs: 240,
        bucketSecs: 10,
        recoveryDelaySecs: 60,
        lifeboatDelaySecs: 90,
      },
      allowance: {
        headBucket: 42,
        buckets: [5n, 0n],
        spentRollingStroops: 5n,
        remainingAllowanceStroops: 999_999_995n,
      },
      frozen: true,
      recovery: {
        newPasskeyPubkeyHex: replacement.pubkeyHex,
        newPasskeyCredIdHex: replacement.credIdHex,
        initiatedAt: 100,
        etaTimestamp: 160,
        offlineKeySha256Hex: "cd".repeat(32),
      },
      lifeboat: { address: token, pending: { newLifeboat: token, etaTimestamp: 200 } },
      sweepTokens: [token],
    });
  });

  it("extracts Soroban contract error code from diagnostic event payload when outer error is Error(Auth, InvalidAction)", () => {
    const eventLike = [
      {
        event: {
          body: {
            v0: {
              topics: [xdr.ScVal.scvSymbol("error")],
              data: xdr.ScVal.scvVec([xdr.ScVal.scvError(xdr.ScError.sceContract(7))]),
            },
          },
        },
      },
    ];
    expect(extractContractErrorCode(eventLike)).toBe(7);
    const err = new SorobanPolicyError("HostError: Error(Auth, InvalidAction)", eventLike, "lifeboat");
    expect(err.code).toBe(7);
    expect(err.errorName).toBe("QuantumCoSignRequired");
  });
});

describe("device passkey prompts", () => {
  afterEach(() => vi.unstubAllGlobals());

  const promptFailsWith = (error: Error) => {
    const refuse = async () => {
      throw error;
    };
    vi.stubGlobal("window", { PublicKeyCredential: {}, location: { hostname: "localhost" } });
    vi.stubGlobal("navigator", { credentials: { create: refuse, get: refuse } });
  };

  it("explains a closed prompt and says nothing was submitted", async () => {
    promptFailsWith(new DOMException("The operation either timed out or was not allowed.", "NotAllowedError"));
    await expect(createHardwarePasskey()).rejects.toThrow(/Nothing was submitted.*Windows 11 22H2/);
    await expect(signChallengeWithHardwarePasskey(new Uint8Array(32), "01")).rejects.toThrow(/Nothing was submitted/);
  });

  it("keeps other browser errors unchanged", async () => {
    promptFailsWith(new DOMException("Invalid domain", "SecurityError"));
    await expect(createHardwarePasskey()).rejects.toThrow("Invalid domain");
  });
});

import { existsSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import { Address, Keypair, xdr } from "@stellar/stellar-sdk";
import { createVirtualPasskey } from "../src/lib/crypto/webauthn.ts";
import {
  createRpcServer,
  ensureFundedTestnetKeypair,
  invokeWithLifeboatAuth,
  nativeXlmSacId,
  SorobanPolicyError,
} from "../src/lib/soroban/lifeboatClient.ts";
import { encodeI128, xlmToStroops } from "../src/lib/soroban/scval.ts";

const ROOT = resolve(import.meta.dirname, "..");
const PROOFS_PATH = resolve(ROOT, "deployments", "testnet-proofs.json");

async function main() {
  if (!existsSync(PROOFS_PATH)) {
    throw new Error("Missing deployments/testnet-proofs.json");
  }
  const proofs = JSON.parse(readFileSync(PROOFS_PATH, "utf8"));
  const vault = proofs.showcasePrimaryVault.address;
  const recipient = proofs.recipientPublicKey;
  const server = createRpcServer();
  const dummyFeePayer = Keypair.random();
  await ensureFundedTestnetKeypair(dummyFeePayer, server);
  const passkey = createVirtualPasskey("Judge Verification Probe");

  console.log("Re-simulating policy guards against live vault:", vault);

  // 1. Transfer > remaining daily allowance (250 XLM) with Passkey ONLY
  try {
    await invokeWithLifeboatAuth({
      server,
      feePayer: dummyFeePayer,
      contractId: nativeXlmSacId(),
      method: "transfer",
      args: [
        Address.fromString(vault).toScVal(),
        Address.fromString(recipient).toScVal(),
        encodeI128(xlmToStroops(250)),
      ],
      authConfig: { vaultAddress: vault, mode: "passkey_only", passkey },
      simulateOnly: true,
    });
    throw new Error("Expected 250 XLM Passkey-only transfer to fail");
  } catch (err) {
    if (!(err instanceof SorobanPolicyError) || err.code !== 7) {
      throw err;
    }
    console.log("PASS [Transfer > daily allowance]:", err.message);
  }

  // 2. Token approve(1 XLM) with Passkey ONLY
  const latest = await server.getLatestLedger();
  try {
    await invokeWithLifeboatAuth({
      server,
      feePayer: dummyFeePayer,
      contractId: nativeXlmSacId(),
      method: "approve",
      args: [
        Address.fromString(vault).toScVal(),
        Address.fromString(recipient).toScVal(),
        encodeI128(xlmToStroops(1)),
        xdr.ScVal.scvU32(latest.sequence + 10_000),
      ],
      authConfig: { vaultAddress: vault, mode: "passkey_only", passkey },
      simulateOnly: true,
    });
    throw new Error("Expected approve() Passkey-only call to fail");
  } catch (err) {
    if (!(err instanceof SorobanPolicyError) || err.code !== 7) {
      throw err;
    }
    console.log("PASS [Token approve() bypass]:", err.message);
  }

  console.log("ALL_POLICY_BLOCK_PROBES_VERIFIED");
}

main().catch((err) => {
  console.error("verify-blocks failed:", err);
  process.exit(1);
});

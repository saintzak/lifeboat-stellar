import { Account, Keypair, Networks, Operation, SorobanDataBuilder, TransactionBuilder, xdr } from "@stellar/stellar-sdk";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createVirtualPasskey } from "../src/lib/crypto/webauthn.ts";
import * as client from "../src/lib/soroban/lifeboatClient.ts";

type Server = Parameters<typeof client.invokeWithLifeboatAuth>[0]["server"];

const VAULT = "CADOKUMLBIFKA44S2IDF5Y42NAHBPPC7233IETKTN7LVSJPQLYUNPUM3";
const feePayer = Keypair.random();
const simulated = () => ({
  _parsed: true,
  transactionData: new SorobanDataBuilder(),
  minResourceFee: "100",
  latestLedger: 1,
  events: [],
  result: { auth: [], retval: xdr.ScVal.scvVoid() },
});
const refusal = (code: number) => ({ error: `HostError: Error(Contract, #${code})`, events: [], latestLedger: 1 });
/** What Testnet returns when the vault's __check_auth refuses a signature. */
const authRefusal = (code: number) => ({
  error: `HostError: Error(Auth, InvalidAction)\n\nEvent log (newest first):\n   0: data:["failed account authentication", Error(Contract, #${code})]`,
  events: [],
  latestLedger: 1,
});

function serverWith(...simulations: Array<() => unknown>) {
  const seen: Array<{ timeBounds?: { maxTime: string } | null }> = [];
  const server = {
    getAccount: async () => new Account(feePayer.publicKey(), "1"),
    getLatestLedger: async () => ({ sequence: 1 }),
    simulateTransaction: async (tx: { timeBounds?: { maxTime: string } | null }) => {
      seen.push(tx);
      return simulations[seen.length - 1]();
    },
  } as unknown as Server;
  return { server, seen };
}

function invoke(server: Server, contractId: string, method: string) {
  return client
    .invokeWithLifeboatAuth({
      server,
      feePayer,
      contractId,
      method,
      args: [],
      authConfig: { vaultAddress: VAULT, mode: "passkey_only", passkey: createVirtualPasskey("Test") },
    })
    .then(
      () => null,
      (err: client.SorobanPolicyError) => err,
    );
}

describe("contract refusals", () => {
  it("explains token and vault errors with the same number differently", async () => {
    const token = await invoke(serverWith(() => refusal(10)).server, client.nativeXlmSacId(), "transfer");
    expect(token?.message).toMatch(/balance/i);
    expect(token?.message).not.toMatch(/WebAuthn/);
    const account = await invoke(serverWith(() => refusal(14)).server, client.nativeXlmSacId(), "transfer");
    expect(account?.message).toMatch(/new account needs at least 1 XLM/);
    const vault = await invoke(serverWith(() => refusal(10)).server, VAULT, "freeze");
    expect(vault?.errorName).toBe("WebAuthnUserNotPresent");
  });

  it("keeps policy refusals of a signed token transfer", async () => {
    for (const [code, name] of [[7, "QuantumCoSignRequired"], [20, "PasskeyFrozen"]] as const) {
      const err = await invoke(serverWith(simulated, () => authRefusal(code)).server, client.nativeXlmSacId(), "transfer");
      expect(err?.code).toBe(code);
      expect(err?.errorName).toBe(name);
    }
  });

  it("does not blame the vault when the token fails after signing", async () => {
    const err = await invoke(serverWith(simulated, () => refusal(10)).server, client.nativeXlmSacId(), "transfer");
    expect(err?.source).toBe("token");
    expect(err?.message).toMatch(/balance/i);
  });
});

describe("transaction expiry", () => {
  beforeEach(() => void vi.useFakeTimers());
  afterEach(() => void vi.useRealTimers());

  it("starts the 60 second limit after the passkey prompt, not before it", async () => {
    const { server, seen } = serverWith(
      () => {
        vi.setSystemTime(Date.now() + 50_000);
        return simulated();
      },
      () => refusal(7),
    );
    await invoke(server, client.nativeXlmSacId(), "transfer");
    expect(Number(seen[1].timeBounds?.maxTime)).toBeGreaterThanOrEqual(Math.floor(Date.now() / 1000) + 59);
  });

  it("follows the ledger clock when the device clock is slow", async () => {
    const ledgerSec = Math.floor(Date.now() / 1000) + 3_600;
    const sent: Array<{ timeBounds?: { maxTime: string } | null }> = [];
    const { server, seen } = serverWith(simulated, () => refusal(7), simulated);
    Object.assign(server as object, {
      getLatestLedger: async () => ({ sequence: 1, closeTime: String(ledgerSec) }),
      sendTransaction: async (tx: (typeof sent)[number]) => {
        sent.push(tx);
        return { status: "PENDING" };
      },
      getTransaction: async () => ({ status: "SUCCESS", ledger: 2 }),
    });
    await invoke(server, client.nativeXlmSacId(), "transfer");
    expect(Number(seen[1].timeBounds?.maxTime)).toBe(ledgerSec + 60);
    await client.submitStandardInvocation({ server, feePayer, contractId: VAULT, method: "finalize_recovery", args: [] });
    expect(Number(sent[0].timeBounds?.maxTime)).toBe(ledgerSec + 60);
  });

  it("explains an expired transaction and a used sequence number", async () => {
    const tx = new TransactionBuilder(new Account(feePayer.publicKey(), "1"), {
      fee: "100",
      networkPassphrase: Networks.TESTNET,
    })
      .addOperation(Operation.bumpSequence({ bumpTo: "2" }))
      .setTimeout(60)
      .build();
    const rejectWith = (result: xdr.TransactionResultResult) =>
      client.submitAndConfirm(
        {
          sendTransaction: async () => ({
            status: "ERROR",
            errorResult: new xdr.TransactionResult({
              feeCharged: xdr.Int64.fromString("100"),
              result,
              ext: xdr.TransactionResultExt.v0(),
            }),
          }),
          getTransaction: async () => ({ status: "NOT_FOUND" }),
        } as unknown as Parameters<typeof client.submitAndConfirm>[0],
        tx,
      );
    await expect(rejectWith(xdr.TransactionResultResult.txTooLate())).rejects.toThrow(/expired.*try again/);
    await expect(rejectWith(xdr.TransactionResultResult.txBadSeq())).rejects.toThrow(/went first.*try again/);
  });
});

describe("Friendbot", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.useRealTimers();
  });

  it.each(["createAccountAlreadyExist", "account already funded to starting balance"])(
    "treats %s as funded",
    async (detail) => {
      vi.useFakeTimers();
      vi.stubGlobal("fetch", async () => new Response(JSON.stringify({ detail }), { status: 400 }));
      let lookups = 0;
      const server = {
        getAccount: async () => {
          if (++lookups < 3) throw new Error("not found");
          return new Account(feePayer.publicKey(), "1");
        },
      } as unknown as Server;
      const funded = client.ensureFundedTestnetKeypair(feePayer, server).catch((err: Error) => err);
      await vi.advanceTimersByTimeAsync(60_000);
      expect(await funded).toBe(true);
    },
  );
});

import { Account, Keypair, Networks, Operation, TransactionBuilder } from "@stellar/stellar-sdk";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  loadPendingReplacements,
  loadUserVaults,
  loadWatchedVaults,
  savePendingReplacements,
  STORAGE_KEYS,
} from "../src/adapters/localVaultStore.ts";
import { createMockVaultAdapter, MOCK_DEMO_SHEET_CODE, runLocalMldsaProbe } from "../src/adapters/mockAdapter.ts";
import { createSorobanVaultAdapter } from "../src/adapters/sorobanAdapter.ts";
import { assertActiveVault, type SendTxRequest } from "../src/adapters/VaultAdapter.ts";
import rawManifest from "../src/deployments/testnet-proofs.json";
import { createActionLock } from "../src/domain/actionLock.ts";
import { computeRollingAllowanceView, ledgerClockOffset } from "../src/domain/allowance.ts";
import { describeSweep, distinctLabels, limitWording } from "../src/domain/format.ts";
import { evaluateSendDecision, sheetForSend } from "../src/domain/policy.ts";
import { TxOutcomeUnknownError } from "../src/domain/txOutcome.ts";
import type { ProofManifestV2, VaultStatusV2 } from "../src/domain/types.ts";
import {
  generateRecoverySheetKey,
  normalizeSheetSymbols,
  parseOfflineRecoveryInput,
  sheetCodeForVault,
} from "../src/keys/recoverySheet.ts";
import { createVirtualPasskey } from "../src/lib/crypto/webauthn.ts";
import * as client from "../src/lib/soroban/lifeboatClient.ts";

const manifest = rawManifest as unknown as ProofManifestV2;
const NEW_VAULT = "CADOKUMLBIFKA44S2IDF5Y42NAHBPPC7233IETKTN7LVSJPQLYUNPUM3";
const OTHER_VAULT = "CCAV6UKCPE7FUM54B7XQYWPFDVU34FJUW7GBQWKZBETZVGB72FVWK4TW";
const RECEIPT = {
  hash: "ab".repeat(32),
  ledger: 123,
  explorerUrl: "https://stellar.expert/explorer/testnet/tx/ab",
};

vi.mock("../src/lib/soroban/lifeboatClient.ts", async (original) => ({
  ...(await original<typeof client>()),
  ensureFundedTestnetKeypair: vi.fn(async () => true),
  deployVaultViaFactory: vi.fn(),
  submitStandardInvocation: vi.fn(),
  invokeWithLifeboatAuth: vi.fn(),
  getVaultStatusV2: vi.fn(),
  getXlmBalanceStroops: vi.fn(async () => 0n),
  getTokenBalanceStroops: vi.fn(async () => 0n),
  getLatestLedgerInfo: vi.fn(async () => ({ sequence: 1 })),
}));

function memoryStorage() {
  const data = new Map<string, string>();
  return {
    getItem: (k: string) => data.get(k) ?? null,
    setItem: (k: string, v: string) => void data.set(k, v),
  };
}

function deployRequest(offlineKey = generateRecoverySheetKey(44)) {
  return {
    label: "Test vault",
    dailyLimitXlm: "100",
    windowSecs: 240,
    recoveryDelaySecs: 60,
    lifeboatDelaySecs: 60,
    passkeyMode: "virtual" as const,
    offlineKey,
    lifeboatAddress: "",
    createLifeboatIfEmpty: true,
    seedXlm: "10",
  };
}

let localStorage = memoryStorage();

beforeEach(() => {
  localStorage = memoryStorage();
  vi.stubGlobal("window", { localStorage, sessionStorage: memoryStorage() });
  vi.mocked(client.deployVaultViaFactory).mockResolvedValue({ vaultAddress: NEW_VAULT, receipt: RECEIPT });
  vi.mocked(client.submitStandardInvocation).mockResolvedValue(RECEIPT);
  vi.mocked(client.invokeWithLifeboatAuth).mockResolvedValue(RECEIPT);
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.clearAllMocks();
});

describe("vault creation", () => {
  it("keeps the passkey and lifeboat secret when the opening transfer fails", async () => {
    vi.mocked(client.submitStandardInvocation).mockRejectedValue(new Error("network down"));
    const adapter = createSorobanVaultAdapter(manifest);
    const stages: string[] = [];
    const deployed = await adapter.deployVault({ ...deployRequest(), onProgress: (s) => stages.push(s) });

    expect(deployed.seedError).toBe("network down");
    expect(deployed.generatedLifeboatSecret).toMatch(/^S/);
    expect(loadUserVaults(localStorage).find((v) => v.vaultAddress === NEW_VAULT)?.passkey).toEqual(deployed.passkey);
    expect(adapter.getActiveVaultId()).toBe(NEW_VAULT);
    expect(adapter.getLogs(NEW_VAULT)[0].detail).toMatch(/without an opening balance/);
    expect(stages).toEqual(["passkey", "fee_account", "lifeboat_account", "deploy", "seed"]);
  });

  it("says so when the browser refuses to store the new passkey", async () => {
    localStorage.setItem = () => {
      throw new Error("QuotaExceededError");
    };
    const adapter = createSorobanVaultAdapter(manifest);
    expect((await adapter.deployVault(deployRequest())).passkeySaved).toBe(false);
    localStorage = memoryStorage();
    vi.stubGlobal("window", { localStorage, sessionStorage: memoryStorage() });
    expect((await createSorobanVaultAdapter(manifest).deployVault(deployRequest())).passkeySaved).toBe(true);
  });

  it("rejects a bad amount or lifeboat address before anything is created", async () => {
    const adapter = createSorobanVaultAdapter(manifest);
    await expect(adapter.deployVault({ ...deployRequest(), seedXlm: "ten" })).rejects.toThrow(/Opening balance: Enter an XLM amount/);
    await expect(adapter.deployVault({ ...deployRequest(), dailyLimitXlm: "" })).rejects.toThrow(/Passkey limit: Enter/);
    await expect(adapter.deployVault({ ...deployRequest(), lifeboatAddress: "GBAD" })).rejects.toThrow(/G\.\.\. or C/);
    expect(client.ensureFundedTestnetKeypair).not.toHaveBeenCalled();
    expect(client.deployVaultViaFactory).not.toHaveBeenCalled();
  });
});

const PAYEE = "GDPW3K5JDMZP3LVW33ROTERMS2Q6DBXZILPO3FWZXXLPJ4ASDWPPNDIA";
const sendRequest = (amountXlm: bigint, extra: Partial<SendTxRequest> = {}): SendTxRequest => ({
  action: "transfer",
  recipient: PAYEE,
  recipientLabel: "Payee",
  amountStroops: amountXlm * 10_000_000n,
  ...extra,
});

describe.each([
  ["Testnet", () => createSorobanVaultAdapter(manifest)],
  ["preview", () => createMockVaultAdapter()],
])("vault creation in the %s adapter", (_name, create) => {
  it("returns the offline key the vault was created with", async () => {
    const used = generateRecoverySheetKey(44);
    expect((await create().deployVault(deployRequest(used))).offlineKey.sheetCode).toBe(used.sheetCode);
  });

  it("does not claim the vault's keys signed the deployment", async () => {
    const adapter = create();
    const { vaultAddress } = await adapter.deployVault(deployRequest());
    expect(adapter.getLogs(vaultAddress)[0].keysUsed).toBe("none");
  });
});

describe("live vault actions", () => {
  async function ownVault(balanceStroops: bigint, change: Partial<VaultStatusV2> = {}) {
    const adapter = createSorobanVaultAdapter(manifest);
    const sheet = generateRecoverySheetKey(44);
    const deployed = await adapter.deployVault(deployRequest(sheet));
    vi.mocked(client.getVaultStatusV2).mockResolvedValue({
      ...statusFor(deployed.passkey.pubkeyHex, sheet.sha256Hex),
      ...change,
    });
    vi.mocked(client.getXlmBalanceStroops).mockResolvedValue(balanceStroops);
    return { adapter, sheet, vaultAddress: deployed.vaultAddress };
  }

  it("refuses a transfer above the balance before asking for a signature", async () => {
    const { adapter } = await ownVault(50_000_000n);
    await expect(adapter.send(sendRequest(6n))).rejects.toThrow(/holds only 5\.00 XLM/);
    expect(client.invokeWithLifeboatAuth).not.toHaveBeenCalled();
    await adapter.send(sendRequest(5n));
    expect(client.invokeWithLifeboatAuth).toHaveBeenCalledTimes(1);
  });

  it("does not turn a refusal test into a real payment", async () => {
    const { adapter } = await ownVault(1_000_000_000n);
    await expect(adapter.send(sendRequest(5n, { forcePasskeyOnly: true }))).rejects.toThrow(/Nothing was sent/);
    expect(client.invokeWithLifeboatAuth).not.toHaveBeenCalled();
  });

  it("sends nothing when the limit refills during a refusal test", async () => {
    const { adapter, vaultAddress } = await ownVault(5_000_000_000n);
    const logged = adapter.getLogs(vaultAddress).length;
    // The simulation passes because spending has left the window since the vault was read.
    await expect(adapter.send(sendRequest(200n, { forcePasskeyOnly: true }))).rejects.toThrow(/Nothing was sent/);
    expect(vi.mocked(client.invokeWithLifeboatAuth).mock.calls[0][0].simulateOnly).toBe(true);
    expect(adapter.getLogs(vaultAddress)).toHaveLength(logged);
  });

  it("signs with both keys whenever the sheet was given", async () => {
    const { adapter, sheet } = await ownVault(1_000_000_000n);
    const { logEntry } = await adapter.send(sendRequest(5n, { offlineSecret: sheet }));
    expect(vi.mocked(client.invokeWithLifeboatAuth).mock.calls[0][0].authConfig.mode).toBe("hybrid_both");
    expect(logEntry.keysUsed).toBe("both");
  });

  it("reports a token failure as an error, not as a policy refusal", async () => {
    const { adapter } = await ownVault(5_000_000_000n);
    const tokenError = new client.SorobanPolicyError("HostError: Error(Contract, #10)", undefined, "token");
    vi.mocked(client.invokeWithLifeboatAuth).mockRejectedValue(tokenError);
    await expect(adapter.send(sendRequest(200n, { forcePasskeyOnly: true }))).rejects.toBe(tokenError);
  });

  it("cites a recorded refusal only for the same action in the same state", async () => {
    const adapter = createSorobanVaultAdapter(manifest);
    const tryOn = async (frozen: boolean, action: SendTxRequest["action"]) => {
      vi.mocked(client.getVaultStatusV2).mockResolvedValue({
        ...statusFor("04" + "00".repeat(64), "00".repeat(32)),
        frozen,
      });
      const res = await adapter.send(sendRequest(500n, { action, forcePasskeyOnly: true }));
      return [res.logEntry.errorCode, res.recordedProof?.step];
    };
    expect(await tryOn(false, "transfer")).toEqual([7, 6]);
    expect(await tryOn(false, "approve")).toEqual([7, 7]);
    expect(await tryOn(true, "transfer")).toEqual([20, 10]);
    expect(await tryOn(true, "approve")).toEqual([20, undefined]);
  });

  it("keeps what another tab saved when this tab writes", async () => {
    const { adapter, sheet } = await ownVault(0n);
    const other = { passkey: createVirtualPasskey("Other tab"), createdAtSec: 1 };
    savePendingReplacements(localStorage, new Map([[OTHER_VAULT, [other]]]));
    localStorage.setItem(STORAGE_KEYS.watchedVaults, JSON.stringify([OTHER_VAULT]));

    await adapter.initiateRecovery(sheet, "virtual");
    await adapter.selectVault("CCSYCU3KXCB3CFWXJQPH65XJKWRV464A2MAVGXPPX6SNUQRXYOEKSVUG");
    expect(loadPendingReplacements(localStorage).get(OTHER_VAULT)).toEqual([other]);
    expect(loadPendingReplacements(localStorage).size).toBe(2);
    expect(loadWatchedVaults(localStorage)).toContain(OTHER_VAULT);
  });

  it("keeps the replacement another tab queued on the same vault when this one is refused", async () => {
    const { adapter, sheet, vaultAddress } = await ownVault(0n);
    const queued = { passkey: createVirtualPasskey("Other tab"), createdAtSec: 1 };
    vi.mocked(client.invokeWithLifeboatAuth).mockImplementationOnce(async () => {
      // The other tab wins the race while this one is still submitting.
      const saved = loadPendingReplacements(localStorage);
      savePendingReplacements(localStorage, saved.set(vaultAddress, [queued, ...(saved.get(vaultAddress) ?? [])]));
      throw new client.SorobanPolicyError("HostError: Error(Contract, #15)", undefined, "lifeboat");
    });
    await expect(adapter.initiateRecovery(sheet, "virtual")).rejects.toThrow("#15");
    expect(loadPendingReplacements(localStorage).get(vaultAddress)).toEqual([queued]);

    // Once the ledger activates that key, this tab signs with it without a reload.
    vi.mocked(client.getVaultStatusV2).mockResolvedValue(statusFor(queued.passkey.pubkeyHex, sheet.sha256Hex));
    await adapter.getSnapshot();
    expect(loadUserVaults(localStorage).find((v) => v.vaultAddress === vaultAddress)?.passkey).toEqual(queued.passkey);
  });

  it("uses the passkey another tab activated without a reload", async () => {
    const { adapter, sheet, vaultAddress } = await ownVault(0n);
    const [saved] = loadUserVaults(localStorage);
    const next = createVirtualPasskey("Activated elsewhere");
    localStorage.setItem(STORAGE_KEYS.vaults, JSON.stringify([{ ...saved, passkey: next }]));
    vi.mocked(client.getVaultStatusV2).mockResolvedValue(statusFor(next.pubkeyHex, sheet.sha256Hex));
    await adapter.getSnapshot();
    expect(adapter.hasLocalSigner(vaultAddress)).toBe(true);
  });

  it("reads limits on ledger time when the device clock is fast", async () => {
    const ledgerSec = Math.floor(Date.now() / 1000) - 3_600;
    const { adapter } = await ownVault(0n);
    const status = statusFor("04" + "00".repeat(64), "00".repeat(32));
    const headBucket = Math.floor(ledgerSec / 10);
    const buckets = new Array<bigint>(25).fill(0n);
    buckets[headBucket % 25] = 400_000_000n;
    vi.mocked(client.getVaultStatusV2).mockResolvedValue({
      ...status,
      allowance: { ...status.allowance, headBucket, buckets },
    });
    vi.mocked(client.getLatestLedgerInfo).mockResolvedValueOnce({ sequence: 1, closeTime: String(ledgerSec) } as never);
    const shown = await adapter.getSnapshot();
    expect(shown.status.allowance.remainingAllowanceStroops).toBe(600_000_000n);
    expect(shown.clockOffsetSec).toBeLessThanOrEqual(-3_600);
  });

  it("does not mistake a slow balance lookup for a wrong device clock", async () => {
    const { adapter } = await ownVault(0n, { sweepTokens: [OTHER_VAULT] });
    const startMs = Date.now();
    vi.mocked(client.getLatestLedgerInfo).mockResolvedValueOnce({
      sequence: 1,
      closeTime: String(Math.floor(startMs / 1000)),
    } as never);
    vi.mocked(client.getTokenBalanceStroops).mockImplementationOnce(async () => {
      vi.setSystemTime(startMs + 30_000);
      return 0n;
    });
    try {
      expect((await adapter.getSnapshot()).clockOffsetSec).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });

  it("ignores normal ledger age and a missing close time", () => {
    expect(ledgerClockOffset(1_000, 1_006)).toBe(0);
    expect(ledgerClockOffset(Number.NaN, 1_006)).toBe(0);
    expect(ledgerClockOffset(1_000, 900)).toBe(100);
    expect(ledgerClockOffset(1_000, 4_600)).toBe(-3_600);
  });

  function statusFor(passkeyHex: string, sheetSha256Hex: string): VaultStatusV2 {
    return {
      version: 2,
      passkey: { pubkeyHex: passkeyHex, credIdHex: "01", rpIdHashHex: null, signCount: 0, requireUv: true },
      offlineKey: { tier: 44, pubkeySha256Hex: sheetSha256Hex },
      policy: {
        spendToken: client.nativeXlmSacId(),
        dailyLimitStroops: 1_000_000_000n,
        windowSecs: 240,
        bucketSecs: 10,
        recoveryDelaySecs: 60,
        lifeboatDelaySecs: 60,
      },
      allowance: {
        headBucket: 0,
        buckets: new Array<bigint>(25).fill(0n),
        spentRollingStroops: 0n,
        remainingAllowanceStroops: 1_000_000_000n,
      },
      frozen: false,
      recovery: null,
      lifeboat: { address: NEW_VAULT, pending: null },
      sweepTokens: [],
    } as VaultStatusV2;
  }

  it("reports a settled rotation as settled even when the vault cannot be read back", async () => {
    const adapter = createSorobanVaultAdapter(manifest);
    const current = generateRecoverySheetKey(44);
    const deployed = await adapter.deployVault(deployRequest(current));
    vi.mocked(client.getVaultStatusV2)
      .mockResolvedValueOnce(statusFor(deployed.passkey.pubkeyHex, current.sha256Hex))
      .mockRejectedValue(new Error("rpc timeout"));

    const res = await adapter.rotateOfflineKey(generateRecoverySheetKey(44), current);
    expect(res.logEntry.outcome).toBe("posted");
    expect(res.logEntry.txHash).toBe(RECEIPT.hash);
    expect(res.snapshot).toBeNull();
  });

  it("says whether the replacement passkey survives closing the tab", async () => {
    const adapter = createSorobanVaultAdapter(manifest);
    const sheet = generateRecoverySheetKey(44);
    const deployed = await adapter.deployVault(deployRequest(sheet));
    vi.mocked(client.getVaultStatusV2).mockResolvedValue(statusFor(deployed.passkey.pubkeyHex, sheet.sha256Hex));
    expect((await adapter.initiateRecovery(sheet, "virtual")).replacementSaved).toBe(true);
    localStorage.setItem = () => {
      throw new Error("QuotaExceededError");
    };
    expect((await adapter.initiateRecovery(sheet, "virtual")).replacementSaved).toBe(false);
  });

  it("keeps the only copy of a recovered passkey when the browser blocks saving the vault", async () => {
    const { adapter, sheet, vaultAddress } = await ownVault(0n);
    const { replacementPasskey } = await adapter.initiateRecovery(sheet, "virtual");
    vi.mocked(client.getVaultStatusV2).mockResolvedValue(statusFor(replacementPasskey.pubkeyHex, sheet.sha256Hex));
    const save = localStorage.setItem;
    localStorage.setItem = () => {
      throw new Error("QuotaExceededError");
    };
    expect((await adapter.finalizeRecovery()).logEntry.detail).toMatch(/blocked saving it/);
    expect(loadPendingReplacements(localStorage).get(vaultAddress)?.[0].passkey).toEqual(replacementPasskey);

    localStorage.setItem = save;
    expect((await adapter.finalizeRecovery()).logEntry.detail).toMatch(/active and saved in this browser/);
    expect(loadUserVaults(localStorage)[0].passkey).toEqual(replacementPasskey);
    expect(loadPendingReplacements(localStorage).has(vaultAddress)).toBe(false);
  });

  it("does not promise access after a recovery it cannot confirm", async () => {
    const { adapter, sheet } = await ownVault(0n);
    vi.mocked(client.getVaultStatusV2).mockResolvedValue(statusFor("04" + "11".repeat(64), sheet.sha256Hex));
    expect((await adapter.finalizeRecovery()).logEntry.detail).toMatch(/does not hold it/);
    vi.mocked(client.getVaultStatusV2).mockRejectedValue(new Error("rpc timeout"));
    expect((await adapter.finalizeRecovery()).logEntry.detail).toMatch(/could not be read back/);
  });

  it("accepts a repeat of a rotation that already settled without submitting again", async () => {
    const adapter = createSorobanVaultAdapter(manifest);
    const current = generateRecoverySheetKey(44);
    const next = generateRecoverySheetKey(44);
    const deployed = await adapter.deployVault(deployRequest(current));
    vi.mocked(client.getVaultStatusV2).mockResolvedValue(statusFor(deployed.passkey.pubkeyHex, next.sha256Hex));

    const res = await adapter.rotateOfflineKey(next, current);
    expect(res.logEntry.description).toMatch(/already active/);
    expect(client.invokeWithLifeboatAuth).not.toHaveBeenCalled();
  });

  it("refuses to act when the screen shows a different vault from the active one", async () => {
    const adapter = createSorobanVaultAdapter(manifest);
    const shown = adapter.getActiveVaultId();
    expect(() => assertActiveVault(adapter, shown)).not.toThrow();
    await adapter.deployVault(deployRequest());
    expect(() => assertActiveVault(adapter, shown)).toThrow(/Nothing was submitted/);
  });

  it("keeps acting on the vault chosen last when an earlier choice loads late", async () => {
    const adapter = createSorobanVaultAdapter(manifest);
    let releaseSlow = () => {};
    const slow = new Promise<void>((resolve) => (releaseSlow = resolve));
    vi.mocked(client.getVaultStatusV2).mockImplementation(async (id) => {
      if (id === OTHER_VAULT) await slow;
      return statusFor("04" + "00".repeat(64), "00".repeat(32));
    });
    expect(adapter.getActiveVaultId()).not.toBe(NEW_VAULT);
    const first = adapter.selectVault(OTHER_VAULT);
    await adapter.selectVault(NEW_VAULT);
    releaseSlow();
    await first;
    expect(adapter.getActiveVaultId()).toBe(NEW_VAULT);
  });
});

describe("transaction confirmation", () => {
  type Server = Parameters<typeof client.submitAndConfirm>[0];
  const payer = Keypair.random();
  const signedTx = () => {
    const tx = new TransactionBuilder(new Account(payer.publicKey(), "1"), {
      fee: "100",
      networkPassphrase: Networks.TESTNET,
    })
      .addOperation(Operation.bumpSequence({ bumpTo: "2" }))
      .setTimeout(60)
      .build();
    tx.sign(payer);
    return tx;
  };
  const server = (send: () => Promise<unknown>, get: () => Promise<unknown>) =>
    ({ sendTransaction: vi.fn(send), getTransaction: vi.fn(get) }) as unknown as Server;
  const lost = async () => {
    throw new Error("connection lost");
  };
  const settle = async <T>(promise: Promise<T>) => {
    const outcome = promise.then(
      (value) => ({ value, error: null }),
      (error: Error) => ({ value: null, error }),
    );
    await vi.advanceTimersByTimeAsync(180_000);
    return outcome;
  };

  beforeEach(() => void vi.useFakeTimers());
  afterEach(() => void vi.useRealTimers());

  it("finds a settled transaction even when every send response was lost", async () => {
    const res = await settle(client.submitAndConfirm(server(lost, async () => ({ status: "SUCCESS", ledger: 7 })), signedTx()));
    expect(res.value?.ledger).toBe(7);
  });

  it("keeps looking when a lookup fails after the send", async () => {
    let lookups = 0;
    const get = async () => (++lookups < 4 ? lost() : { status: "SUCCESS", ledger: 8 });
    const res = await settle(client.submitAndConfirm(server(async () => ({ status: "PENDING" }), get), signedTx()));
    expect(res.value?.ledger).toBe(8);
  });

  it("looks the transaction up when a repeat send is rejected", async () => {
    let sends = 0;
    const send = async () => (++sends === 1 ? lost() : { status: "ERROR" });
    const res = await settle(client.submitAndConfirm(server(send, async () => ({ status: "SUCCESS", ledger: 9 })), signedTx()));
    expect(res.value?.ledger).toBe(9);
  });

  it("reports failure only once the ledger has passed the expiry time", async () => {
    const tx = signedTx();
    const get = async () => ({ status: "NOT_FOUND", latestLedgerCloseTime: Number(tx.timeBounds?.maxTime) + 1 });
    const res = await settle(client.submitAndConfirm(server(async () => ({ status: "PENDING" }), get), tx));
    expect(res.error?.message).toMatch(/expired/);
    expect(res.error).not.toBeInstanceOf(TxOutcomeUnknownError);
  });

  it("says the outcome is unknown when nothing can confirm it", async () => {
    const tx = signedTx();
    const res = await settle(client.submitAndConfirm(server(async () => ({ status: "PENDING" }), lost), tx));
    expect(res.error).toBeInstanceOf(TxOutcomeUnknownError);
    expect((res.error as TxOutcomeUnknownError).explorerUrl).toContain((res.error as TxOutcomeUnknownError).hash);
  });
});

describe("one action at a time", () => {
  it("refuses a second action until the first settles, whatever its outcome", async () => {
    const changes: boolean[] = [];
    const lock = createActionLock((busy) => changes.push(busy));
    let fail = (_err: Error) => {};
    const first = lock.run(() => new Promise<void>((_resolve, reject) => (fail = reject)));
    const second = vi.fn(async () => "sent twice");
    await expect(lock.run(second)).rejects.toThrow(/still running/);
    expect(second).not.toHaveBeenCalled();

    fail(new TxOutcomeUnknownError("ab".repeat(32)));
    await expect(first).rejects.toBeInstanceOf(TxOutcomeUnknownError);
    await expect(lock.run(async () => "next")).resolves.toBe("next");
    expect(changes).toEqual([true, false, true, false]);
  });
});

describe("offline sheet use", () => {
  it("involves the sheet only when both keys sign", () => {
    expect(sheetForSend("passkey", false, "sheet")).toBeUndefined();
    expect(sheetForSend("both", true, "sheet")).toBeUndefined();
    expect(sheetForSend("both", false, "sheet")).toBe("sheet");
    expect(sheetForSend("both", false, null)).toBeUndefined();
  });

  it("prefills a remembered sheet only for the vault it belongs to", () => {
    const own = generateRecoverySheetKey(44);
    expect(sheetCodeForVault(own.sheetCode, own.sha256Hex)).toBe(own.sheetCode);
    expect(sheetCodeForVault(own.sheetCode, generateRecoverySheetKey(44).sha256Hex)).toBe("");
    expect(sheetCodeForVault("not a sheet", own.sha256Hex)).toBe("");
    expect(sheetCodeForVault(null, own.sha256Hex)).toBe("");
  });

  it("accepts look-alike letters and an upper-case link, and explains a cut-off file", () => {
    expect(normalizeSheetSymbols(" ol-i0 ")).toBe("0110");
    const own = generateRecoverySheetKey(44);
    expect(parseOfflineRecoveryInput(`LIFEBOAT://recover?k=${own.sheetCode}`).sha256Hex).toBe(own.sha256Hex);
    expect(() => parseOfflineRecoveryInput('{"tier": 65, "seed')).toThrow(/file is incomplete/);
  });
});

describe("passkey limit display", () => {
  const status = (windowSecs: number, headBucket: number, buckets: bigint[]) =>
    ({
      policy: { dailyLimitStroops: 1_000_000_000n, windowSecs, bucketSecs: windowSecs / 24 },
      allowance: { headBucket, buckets },
      frozen: false,
    }) as unknown as VaultStatusV2;

  it("counts recent spending when this device's clock runs behind the ledger", () => {
    const head = 180_000_000;
    const buckets = new Array<bigint>(25).fill(0n);
    buckets[head % 25] = 400_000_000n;
    const view = computeRollingAllowanceView(status(240, head, buckets), head * 10 - 10);
    expect(view.spentRollingStroops).toBe(400_000_000n);
    expect(view.remainingStroops).toBe(600_000_000n);
  });

  it("names the window it rolls over", () => {
    expect(limitWording(86_400)).toEqual({ name: "daily passkey limit", per: "day", left: "left today" });
    expect(limitWording(240)).toEqual({ name: "passkey limit", per: "4 min", left: "left in this window" });
    const decision = evaluateSendDecision(
      status(240, 0, new Array<bigint>(25).fill(0n)),
      { action: "transfer", amountStroops: 2_000_000_000n, recipientLabel: "Payee" },
      10,
    );
    expect(decision.reason).not.toMatch(/daily|today/);
  });
});

describe("offline preview", () => {
  it("leaves the passkey limit alone when both keys sign", async () => {
    const adapter = createMockVaultAdapter();
    const before = (await adapter.getSnapshot()).status.allowance.remainingAllowanceStroops;
    const offlineSecret = parseOfflineRecoveryInput(MOCK_DEMO_SHEET_CODE);
    await adapter.send(sendRequest(5n, { offlineSecret }));
    expect((await adapter.getSnapshot()).status.allowance.remainingAllowanceStroops).toBe(before);
  });

  it("refuses what Testnet refuses", async () => {
    const adapter = createMockVaultAdapter();
    const current = parseOfflineRecoveryInput(MOCK_DEMO_SHEET_CODE);
    await expect(adapter.send(sendRequest(5n, { recipient: "" }))).rejects.toThrow(/valid Stellar/);
    await expect(adapter.send(sendRequest(0n))).rejects.toThrow(/greater than zero/);
    await expect(adapter.send(sendRequest(5n, { forcePasskeyOnly: true }))).rejects.toThrow(/Nothing was sent/);
    await expect(adapter.send(sendRequest(9_999n, { offlineSecret: current }))).rejects.toThrow(/holds only 2,455\.00 XLM/);
    await expect(adapter.proposeLifeboat("GBAD", current)).rejects.toThrow(/valid Stellar/);
    for (const change of [{ dailyLimitXlm: "" }, { dailyLimitXlm: "-5" }, { dailyLimitXlm: "abc" }, { seedXlm: "1,5" }]) {
      await expect(adapter.deployVault({ ...deployRequest(), ...change })).rejects.toThrow();
    }
    await expect(adapter.deployVault({ ...deployRequest(), createLifeboatIfEmpty: false })).rejects.toThrow(/Lifeboat/);
    await adapter.freeze("passkey");
    const frozen = await adapter.send(sendRequest(5n, { action: "approve", forcePasskeyOnly: true }));
    expect(frozen.logEntry.errorCode).toBe(20);
  });

  it("shows deployment progress and a one-time lifeboat key", async () => {
    const stages: string[] = [];
    const deployed = await createMockVaultAdapter().deployVault({ ...deployRequest(), onProgress: (s) => stages.push(s) });
    expect(stages).toEqual(["passkey", "fee_account", "lifeboat_account", "deploy", "seed"]);
    expect(Keypair.fromSecret(deployed.generatedLifeboatSecret ?? "").publicKey()).toBe(deployed.lifeboatAddress);
  });

  it("runs its probes for real and leaves the visitor's log alone", async () => {
    const adapter = createMockVaultAdapter();
    const before = adapter.getLogs().length;
    expect((await adapter.runInspectorProbes()).map((p) => p.passed)).toEqual([true, true, true]);
    expect(adapter.getLogs()).toHaveLength(before);
    expect(runLocalMldsaProbe((sig) => void (sig[0] ^= 1)).passed).toBe(false);
  });

  it("binds the whole salt into a predicted address", async () => {
    const adapter = createMockVaultAdapter();
    const predict = (saltHex: string) =>
      adapter.predictFactoryAddress({
        saltHex,
        passkeyPubkeyHex: "04",
        pqTier: 65,
        pqPubkeyHex: "ab",
        dailyLimitStroops: 1n,
        windowSecs: 240,
        lifeboatAddress: PAYEE,
      });
    expect(await predict("0011223344")).not.toBe(await predict("0011223345"));
  });

  it("tells vaults with the same name apart", () => {
    const named = [
      { id: NEW_VAULT, label: "Operating treasury" },
      { id: OTHER_VAULT, label: "Operating treasury" },
      { id: "x", label: "Main" },
    ];
    expect(distinctLabels(named).map((v) => v.label)).toEqual([
      "Operating treasury (CADO...PUM3)",
      "Operating treasury (CCAV...K4TW)",
      "Main",
    ]);
  });
});

describe("offline preview rotation", () => {
  it("needs the current sheet, then accepts only the new one", async () => {
    const adapter = createMockVaultAdapter(() => 1_800_000_000);
    const current = parseOfflineRecoveryInput(MOCK_DEMO_SHEET_CODE);
    const next = generateRecoverySheetKey(65);
    await expect(adapter.rotateOfflineKey(next)).rejects.toThrow(/current offline recovery sheet/);
    await expect(adapter.rotateOfflineKey(next, next)).rejects.toThrow(/does not match/);
    await adapter.rotateOfflineKey(next, current);
    await expect(adapter.freeze("offline", current)).rejects.toThrow(/mismatch/);
    await expect(adapter.freeze("offline", next)).resolves.toBeTruthy();
  });
});

describe("evacuation summary", () => {
  const symbol = (id: string) => (id === "X" ? "XLM" : "EURC");

  it("lists only what the contract reports as moved", () => {
    expect(describeSweep([["X", 3_000_000_000n], ["E", 1_500_000_000n]], symbol)).toBe("300.00 XLM and 150.00 EURC");
    expect(describeSweep([], symbol)).toBeNull();
    expect(describeSweep(undefined, symbol)).toBeNull();
  });
});

describe("published manifest", () => {
  it("is the v2 deployment with three showcase vaults and nineteen proofs", () => {
    expect(manifest.version).toBe(2);
    expect(Object.keys(manifest.showcaseVaults).sort()).toEqual(["evacuation", "main", "recovery"]);
    expect(manifest.proofs).toHaveLength(19);
  });
});

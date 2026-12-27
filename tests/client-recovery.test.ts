import { describe, expect, it } from "vitest";
import { createMockVaultAdapter, MOCK_DEMO_SHEET_CODE } from "../src/adapters/mockAdapter.ts";
import {
  loadPendingReplacements,
  putPendingReplacement,
  removePendingReplacement,
  loadUserVaults,
  loadWatchedVaults,
  PENDING_GRACE_SECS,
  reconcilePendingReplacement,
  savePendingReplacements,
  saveUserVault,
  saveWatchedVaults,
  STORAGE_KEYS,
  type KeyValueStore,
  type PendingReplacement,
  type StoredUserVault,
} from "../src/adapters/localVaultStore.ts";
import { parseVaultAddressInput } from "../src/domain/vaultAddress.ts";
import type { VaultStatusV2 } from "../src/domain/types.ts";
import { derivePqFromSeed, parseOfflineRecoveryInput } from "../src/keys/recoverySheet.ts";
import { createVirtualPasskey } from "../src/lib/crypto/webauthn.ts";

const VAULT = "CCSYCU3KXCB3CFWXJQPH65XJKWRV464A2MAVGXPPX6SNUQRXYOEKSVUG";
const OTHER_VAULT = "CCAV6UKCPE7FUM54B7XQYWPFDVU34FJUW7GBQWKZBETZVGB72FVWK4TW";
const ACCOUNT = "GDPW3K5JDMZP3LVW33ROTERMS2Q6DBXZILPO3FWZXXLPJ4ASDWPPNDIA";

class MemoryStore implements KeyValueStore {
  private readonly data = new Map<string, string>();
  getItem(key: string): string | null {
    return this.data.get(key) ?? null;
  }
  setItem(key: string, value: string): void {
    this.data.set(key, value);
  }
}

function statusWith(
  passkeyHex: string,
  recoveryKeyHex: string | null,
): Pick<VaultStatusV2, "passkey" | "recovery"> {
  return {
    passkey: { pubkeyHex: passkeyHex, credIdHex: "aa", rpIdHashHex: null, signCount: 0, requireUv: true },
    recovery: recoveryKeyHex
      ? {
          newPasskeyPubkeyHex: recoveryKeyHex,
          newPasskeyCredIdHex: "bb",
          initiatedAt: 0,
          etaTimestamp: 60,
          offlineKeySha256Hex: "00",
        }
      : null,
  };
}

describe("vault address input", () => {
  it("accepts a contract address in any case", () => {
    expect(parseVaultAddressInput(` ${VAULT.toLowerCase()} `)).toEqual({ vaultAddress: VAULT, sheetCode: null });
  });

  it("reads the vault and sheet code from recovery QR text", () => {
    const sheet = derivePqFromSeed(new Uint8Array(32).fill(0x31), 65);
    const uri = `lifeboat://recover?k=${sheet.sheetCode}&v=${VAULT}`;
    expect(parseVaultAddressInput(uri)).toEqual({ vaultAddress: VAULT, sheetCode: sheet.sheetCode });
    expect(parseVaultAddressInput(`lifeboat://recover?vault=${VAULT}`).vaultAddress).toBe(VAULT);
    expect(parseOfflineRecoveryInput(uri).sha256Hex).toBe(sheet.sha256Hex);
  });

  it("rejects pre-deploy QR text, account addresses, and junk", () => {
    expect(() => parseVaultAddressInput("lifeboat://recover?k=X&v=NEW_VAULT_SALT_BOUND")).toThrow(
      /before the vault was deployed/,
    );
    expect(() => parseVaultAddressInput(ACCOUNT)).toThrow(/account address/);
    expect(() => parseVaultAddressInput("not-a-vault")).toThrow(/starting with C/);
    expect(() => parseVaultAddressInput("   ")).toThrow(/Enter the vault address/);
  });
});

describe("browser vault storage", () => {
  it("keeps the newest vault first without duplicates and ignores corrupt data", () => {
    const store = new MemoryStore();
    const passkey = createVirtualPasskey("A", new Uint8Array(32).fill(1));
    const first: StoredUserVault = { vaultAddress: VAULT, label: "One", passkey, lifeboatAddress: ACCOUNT };
    saveUserVault(store, first);
    saveUserVault(store, { ...first, label: "One renamed" });
    expect(loadUserVaults(store).map((v) => v.label)).toEqual(["One renamed"]);

    const second = { ...first, vaultAddress: OTHER_VAULT, label: "Two", passkey: createVirtualPasskey("B") };
    saveUserVault(store, second);
    expect(loadUserVaults(store)).toEqual([second, { ...first, label: "One renamed" }]);

    store.setItem(STORAGE_KEYS.vaults, "{not json");
    expect(loadUserVaults(store)).toEqual([]);
    expect(loadUserVaults(null)).toEqual([]);
  });

  it("round-trips pending replacement passkeys and drops malformed entries", () => {
    const store = new MemoryStore();
    const passkey = createVirtualPasskey("Replacement", new Uint8Array(32).fill(2));
    savePendingReplacements(store, new Map([[VAULT, [{ passkey, createdAtSec: 1_800_000_000 }]]]));
    expect(loadPendingReplacements(store).get(VAULT)?.[0].passkey.virtualSecretHex).toBe(passkey.virtualSecretHex);

    store.setItem(
      STORAGE_KEYS.pendingReplacements,
      JSON.stringify({ [VAULT]: { passkey: { mode: "virtual" }, createdAtSec: 1 } }),
    );
    expect(loadPendingReplacements(store).size).toBe(0);

    // A replacement saved by the earlier single-entry format must still be found.
    const legacy = { passkey, createdAtSec: 1_800_000_000 };
    store.setItem(STORAGE_KEYS.pendingReplacements, JSON.stringify({ [VAULT]: legacy }));
    expect(loadPendingReplacements(store).get(VAULT)).toEqual([legacy]);

    // A second replacement must not overwrite the first one's key.
    const newer = { passkey: createVirtualPasskey("Newer", new Uint8Array(32).fill(5)), createdAtSec: 1_800_000_100 };
    putPendingReplacement(store, VAULT, newer);
    expect(loadPendingReplacements(store).get(VAULT)).toEqual([newer, legacy]);
    removePendingReplacement(store, VAULT, newer.passkey.pubkeyHex);
    expect(loadPendingReplacements(store).get(VAULT)).toEqual([legacy]);

    saveWatchedVaults(store, [VAULT]);
    expect(loadWatchedVaults(store)).toEqual([VAULT]);
  });
});

describe("pending recovery reconciliation", () => {
  const replacement = createVirtualPasskey("New", new Uint8Array(32).fill(3));
  const current = createVirtualPasskey("Old", new Uint8Array(32).fill(4));
  const pending: PendingReplacement = { passkey: replacement, createdAtSec: 1_000 };

  it("adopts the replacement once it is the active on-chain passkey", () => {
    expect(
      reconcilePendingReplacement(pending, statusWith(replacement.pubkeyHex.toUpperCase(), null), 5_000),
    ).toBe("adopt");
  });

  it("keeps it while the on-chain recovery names it or the submit is recent", () => {
    expect(reconcilePendingReplacement(pending, statusWith(current.pubkeyHex, replacement.pubkeyHex), 5_000)).toBe("keep");
    expect(
      reconcilePendingReplacement(pending, statusWith(current.pubkeyHex, null), 1_000 + PENDING_GRACE_SECS - 1),
    ).toBe("keep");
  });

  it("drops it after a veto, rotation, or competing recovery", () => {
    expect(
      reconcilePendingReplacement(pending, statusWith(current.pubkeyHex, null), 1_000 + PENDING_GRACE_SECS),
    ).toBe("drop");
    expect(reconcilePendingReplacement(pending, statusWith(current.pubkeyHex, current.pubkeyHex), 9_000)).toBe("drop");
  });
});

describe("offline preview adapter", () => {
  it("freezes with the offline sheet alone and rejects a different sheet", async () => {
    const adapter = createMockVaultAdapter(() => 1_800_000_000);
    expect(adapter.hasLocalSigner(adapter.getActiveVaultId())).toBe(true);
    const wrong = derivePqFromSeed(new Uint8Array(32).fill(9), 65);
    await expect(adapter.freeze("offline", wrong)).rejects.toThrow(/mismatch/);
    const res = await adapter.freeze("offline", parseOfflineRecoveryInput(MOCK_DEMO_SHEET_CODE));
    expect(res.snapshot?.status.frozen).toBe(true);
    expect(res.logEntry.keysUsed).toBe("offline");
  });
});

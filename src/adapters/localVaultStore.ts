import type { PasskeyIdentity, VaultStatusV2 } from "../domain/types.ts";

export interface KeyValueStore {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
}

export const STORAGE_KEYS = {
  vaults: "lifeboat.v2.testnet.vaults",
  pendingReplacements: "lifeboat.v2.testnet.pending-replacements",
  watchedVaults: "lifeboat.v2.testnet.watched-vaults",
  activeVault: "lifeboat.v2.testnet.active-vault",
} as const;

export const PENDING_GRACE_SECS = 180;

export interface StoredUserVault {
  vaultAddress: string;
  label: string;
  passkey: PasskeyIdentity;
  lifeboatAddress: string;
  extraTokenId?: string;
}

export interface PendingReplacement {
  passkey: PasskeyIdentity;
  createdAtSec: number;
}

export type PendingVerdict = "adopt" | "keep" | "drop";

export function browserStore(): KeyValueStore | null {
  if (typeof window === "undefined") return null;
  try {
    return window.localStorage;
  } catch {
    return null;
  }
}

function readJson(store: KeyValueStore | null, key: string): unknown {
  if (!store) return null;
  try {
    const raw = store.getItem(key);
    return raw ? (JSON.parse(raw) as unknown) : null;
  } catch {
    return null;
  }
}

function writeJson(store: KeyValueStore | null, key: string, value: unknown): boolean {
  if (!store) return false;
  try {
    store.setItem(key, JSON.stringify(value));
    return true;
  } catch {
    // Storage full or disabled: the session keeps working from memory.
    return false;
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function isPasskeyIdentity(value: unknown): value is PasskeyIdentity {
  if (!isRecord(value)) return false;
  if (value.mode !== "virtual" && value.mode !== "hardware") return false;
  if (typeof value.label !== "string") return false;
  if (typeof value.pubkeyHex !== "string" || !/^04[0-9a-f]{128}$/i.test(value.pubkeyHex)) return false;
  if (typeof value.credIdHex !== "string" || !/^[0-9a-f]+$/i.test(value.credIdHex)) return false;
  if (value.mode === "virtual") {
    return typeof value.virtualSecretHex === "string" && /^[0-9a-f]{64}$/i.test(value.virtualSecretHex);
  }
  return true;
}

function isStoredUserVault(value: unknown): value is StoredUserVault {
  return (
    isRecord(value) &&
    typeof value.vaultAddress === "string" &&
    typeof value.label === "string" &&
    typeof value.lifeboatAddress === "string" &&
    (value.extraTokenId === undefined || typeof value.extraTokenId === "string") &&
    isPasskeyIdentity(value.passkey)
  );
}

export function loadUserVaults(store: KeyValueStore | null): StoredUserVault[] {
  const parsed = readJson(store, STORAGE_KEYS.vaults);
  return Array.isArray(parsed) ? parsed.filter(isStoredUserVault) : [];
}

export function saveUserVault(store: KeyValueStore | null, entry: StoredUserVault): boolean {
  const rest = loadUserVaults(store).filter((v) => v.vaultAddress !== entry.vaultAddress);
  return writeJson(store, STORAGE_KEYS.vaults, [entry, ...rest]);
}

function isPendingReplacement(value: unknown): value is PendingReplacement {
  return (
    isRecord(value) &&
    isPasskeyIdentity(value.passkey) &&
    typeof value.createdAtSec === "number" &&
    Number.isFinite(value.createdAtSec)
  );
}

/** Two tabs can each prepare a replacement for one vault, and only the ledger decides which one counts. */
export function loadPendingReplacements(store: KeyValueStore | null): Map<string, PendingReplacement[]> {
  const parsed = readJson(store, STORAGE_KEYS.pendingReplacements);
  const out = new Map<string, PendingReplacement[]>();
  if (!isRecord(parsed)) return out;
  for (const [vaultId, saved] of Object.entries(parsed)) {
    // Earlier versions stored a single entry instead of a list.
    const entries = (Array.isArray(saved) ? saved : [saved])
      .filter(isPendingReplacement)
      .map(({ passkey, createdAtSec }) => ({ passkey, createdAtSec }));
    if (entries.length > 0) out.set(vaultId, entries);
  }
  return out;
}

export function savePendingReplacements(
  store: KeyValueStore | null,
  pending: Map<string, PendingReplacement[]>,
): boolean {
  return writeJson(store, STORAGE_KEYS.pendingReplacements, Object.fromEntries(pending));
}

// Another tab may have written since this one loaded, so each change below starts from storage.

export function putPendingReplacement(
  store: KeyValueStore | null,
  vaultId: string,
  entry: PendingReplacement,
): boolean {
  const saved = loadPendingReplacements(store);
  return savePendingReplacements(store, saved.set(vaultId, [entry, ...(saved.get(vaultId) ?? [])]));
}

/** Removes this exact passkey only, so one saved by another tab survives. */
export function removePendingReplacement(
  store: KeyValueStore | null,
  vaultId: string,
  passkeyPubkeyHex: string,
): void {
  const saved = loadPendingReplacements(store);
  const kept = (saved.get(vaultId) ?? []).filter((p) => p.passkey.pubkeyHex !== passkeyPubkeyHex);
  if (kept.length > 0) saved.set(vaultId, kept);
  else saved.delete(vaultId);
  savePendingReplacements(store, saved);
}

export function addWatchedVault(store: KeyValueStore | null, id: string): void {
  const saved = loadWatchedVaults(store);
  if (!saved.includes(id)) saveWatchedVaults(store, [id, ...saved]);
}

export function removeWatchedVault(store: KeyValueStore | null, id: string): void {
  const saved = loadWatchedVaults(store);
  if (saved.includes(id)) saveWatchedVaults(store, saved.filter((v) => v !== id));
}

export function loadWatchedVaults(store: KeyValueStore | null): string[] {
  const parsed = readJson(store, STORAGE_KEYS.watchedVaults);
  return Array.isArray(parsed) ? parsed.filter((v): v is string => typeof v === "string") : [];
}

export function saveWatchedVaults(store: KeyValueStore | null, ids: string[]): void {
  writeJson(store, STORAGE_KEYS.watchedVaults, ids);
}

export function loadActiveVault(store: KeyValueStore | null): string | null {
  const parsed = readJson(store, STORAGE_KEYS.activeVault);
  return typeof parsed === "string" ? parsed : null;
}

export function saveActiveVault(store: KeyValueStore | null, id: string): void {
  writeJson(store, STORAGE_KEYS.activeVault, id);
}

export function reconcilePendingReplacement(
  pending: PendingReplacement,
  status: Pick<VaultStatusV2, "passkey" | "recovery">,
  nowSec: number,
): PendingVerdict {
  const key = pending.passkey.pubkeyHex.toLowerCase();
  if (status.passkey.pubkeyHex.toLowerCase() === key) return "adopt";
  if (status.recovery?.newPasskeyPubkeyHex.toLowerCase() === key) return "keep";
  return nowSec - pending.createdAtSec < PENDING_GRACE_SECS ? "keep" : "drop";
}

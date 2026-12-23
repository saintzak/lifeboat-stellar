import { StrKey } from "@stellar/stellar-sdk";

export interface ParsedVaultInput {
  vaultAddress: string;
  sheetCode: string | null;
}

const UNDEPLOYED_PLACEHOLDER = "NEW_VAULT_SALT_BOUND";

export function parseVaultAddressInput(raw: string): ParsedVaultInput {
  const trimmed = raw.trim();
  if (!trimmed) {
    throw new Error("Enter the vault address (C...) or paste the text from your sheet's QR code.");
  }

  let candidate = trimmed;
  let sheetCode: string | null = null;
  if (/^lifeboat:\/\//i.test(trimmed)) {
    let url: URL;
    try {
      url = new URL(trimmed);
    } catch {
      throw new Error("This lifeboat:// link is incomplete. Paste the full text from the QR code.");
    }
    candidate = (url.searchParams.get("v") ?? url.searchParams.get("vault") ?? "").trim();
    sheetCode = url.searchParams.get("k")?.trim() || null;
    if (!candidate || candidate === UNDEPLOYED_PLACEHOLDER) {
      throw new Error(
        "This QR code was printed before the vault was deployed, so it has no vault address. Enter the C... address instead.",
      );
    }
  }

  const normalized = candidate.toUpperCase();
  if (StrKey.isValidContract(normalized)) {
    return { vaultAddress: normalized, sheetCode };
  }
  if (StrKey.isValidEd25519PublicKey(normalized)) {
    throw new Error("That is an account address (G...). Enter the vault contract address, which starts with C.");
  }
  throw new Error("Enter a valid vault contract address starting with C.");
}

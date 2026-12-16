import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";
import {
  ALLOWANCE_BUCKETS,
  computeBulkheadSplit,
  computeNextRefill,
  computeRollingAllowanceView,
} from "../src/domain/allowance.ts";
import { expectedMatrixOutcome, POLICY_MATRIX_ROWS } from "../src/domain/policy.ts";
import type { VaultStatusV2 } from "../src/domain/types.ts";
import {
  decodeSheetCode,
  derivePqFromSeed,
  encodeSeedAsSheetCode,
  renderRecoverySheetQrSvg,
} from "../src/keys/recoverySheet.ts";

function hexToRgb(hex: string): [number, number, number] {
  const clean = hex.replace("#", "");
  return [
    Number.parseInt(clean.slice(0, 2), 16),
    Number.parseInt(clean.slice(2, 4), 16),
    Number.parseInt(clean.slice(4, 6), 16),
  ];
}

function relativeLuminance([r, g, b]: [number, number, number]): number {
  const lin = [r, g, b].map((c) => {
    const s = c / 255;
    return s <= 0.03928 ? s / 12.92 : Math.pow((s + 0.055) / 1.055, 2.4);
  });
  return 0.2126 * lin[0] + 0.7152 * lin[1] + 0.0722 * lin[2];
}

function contrastRatio(fgHex: string, bgHex: string): number {
  const l1 = relativeLuminance(hexToRgb(fgHex));
  const l2 = relativeLuminance(hexToRgb(bgHex));
  return (Math.max(l1, l2) + 0.05) / (Math.min(l1, l2) + 0.05);
}

describe("Design tokens & WCAG AA contrast", () => {
  const tokensCss = readFileSync(resolve(import.meta.dirname, "../src/styles/tokens.css"), "utf8");
  const extractHex = (name: string) => {
    const match = tokensCss.match(new RegExp(`--${name}:\\s*(#[0-9A-Fa-f]{6})`));
    if (!match) throw new Error(`Missing CSS token --${name}`);
    return match[1];
  };

  it("enforces >= 4.5:1 WCAG AA contrast across all paper and inspector pairs", () => {
    const pairs: Array<[string, string, number]> = [
      ["ink", "paper", 4.5],
      ["ink-2", "paper", 4.5],
      ["ink-3", "paper", 4.5],
      ["ink", "seal", 4.5],
      ["seal-ink", "paper", 4.5],
      ["posted", "paper", 4.5],
      ["refused", "paper", 4.5],
      ["navy-ink", "navy", 4.5],
      ["ink-2", "paper-raised", 4.5],
      ["ink-3", "paper-sunk", 4.5],
      ["engine-bg", "engine-ink", 4.5],
      ["engine-ink", "engine-bg", 4.5],
      ["engine-ink-2", "engine-bg", 4.5],
      ["engine-ink-3", "engine-surface", 4.5],
      ["engine-posted", "engine-bg", 4.5],
      ["engine-refused", "engine-bg", 4.5],
    ];

    for (const [fg, bg, minRatio] of pairs) {
      const ratio = contrastRatio(extractHex(fg), extractHex(bg));
      expect(ratio, `${fg} on ${bg} contrast ${ratio.toFixed(2)}`).toBeGreaterThanOrEqual(minRatio);
    }
  });
});

describe("Recovery sheet Crockford Base32 + QR derivation", () => {
  it("encodes 32-byte seed into 8x7 Base32 groups, renders QR SVG, and rejects tampered characters", async () => {
    const seed = new Uint8Array(32).fill(0x5c);
    const code = encodeSeedAsSheetCode(seed, 65);
    expect(code.split("-")).toHaveLength(8);
    expect(code.split("-").every((g) => g.length === 7)).toBe(true);

    const decoded = decodeSheetCode(code);
    expect(decoded.tier).toBe(65);
    expect(Buffer.from(decoded.seed32)).toEqual(Buffer.from(seed));

    const derived = derivePqFromSeed(seed, 65);
    expect(derived.publicKey.length).toBe(1952);
    expect(derived.secretKey.length).toBe(4032);

    const qrSvg = await renderRecoverySheetQrSvg(
      code,
      "CAFYVW3HOSFDA627CAB3I5N2DEJNYW4SHKLO25IV46235GVGHR6K4LGA",
    );
    expect(qrSvg).toContain("<svg");

    const flipped = `${code.slice(0, -1)}${code.endsWith("0") ? "1" : "0"}`;
    expect(() => decodeSheetCode(flipped)).toThrow(/checksum/i);
  });
});

describe("25-bucket rolling allowance & policy matrix", () => {
  it("computes remaining balance and earliest refill bucket accurately", () => {
    const now = 1_800_000_000;
    const bucketSecs = 3600;
    const currentBucket = Math.floor(now / bucketSecs);
    const buckets = new Array<bigint>(ALLOWANCE_BUCKETS).fill(0n);

    buckets[(((currentBucket - 23) % ALLOWANCE_BUCKETS) + ALLOWANCE_BUCKETS) % ALLOWANCE_BUCKETS] =
      45_0000000n;
    buckets[(((currentBucket - 10) % ALLOWANCE_BUCKETS) + ALLOWANCE_BUCKETS) % ALLOWANCE_BUCKETS] =
      20_0000000n;

    const status: Pick<VaultStatusV2, "allowance" | "policy"> = {
      policy: {
        spendToken: "CDLZFC3SYJYDZT7K67VZ75HPJVIEUVNIXF47ZG2FB2RMQQVU2HHGCYSC",
        dailyLimitStroops: 100_0000000n,
        windowSecs: 86_400,
        bucketSecs,
        recoveryDelaySecs: 90,
        lifeboatDelaySecs: 90,
      },
      allowance: {
        headBucket: currentBucket,
        buckets,
        spentRollingStroops: 65_0000000n,
        remainingAllowanceStroops: 35_0000000n,
      },
    };

    const view = computeRollingAllowanceView(status, now);
    expect(view.spentRollingStroops).toBe(65_0000000n);
    expect(view.remainingStroops).toBe(35_0000000n);

    const refill = computeNextRefill(view, 40_0000000n, now);
    expect(refill).not.toBeNull();
    expect(refill!.amountFreedStroops).toBe(45_0000000n);
    expect(refill!.secondsUntilRefill).toBeGreaterThan(bucketSecs);
  });

  it("loads policy-matrix.json with expected invariants", () => {
    expect(POLICY_MATRIX_ROWS.length).toBeGreaterThanOrEqual(20);
    expect(expectedMatrixOutcome("freeze", "passkey_only")).toBe("OK");
    expect(expectedMatrixOutcome("freeze", "offline_only")).toBe("OK");
    expect(expectedMatrixOutcome("unfreeze", "passkey_only")).toBe("QuantumCoSignRequired");
    expect(expectedMatrixOutcome("transfer_while_frozen", "passkey_only")).toBe("PasskeyFrozen");
  });

  it("maintains passkeySpendable + sealed === total across all states and leaves everyday hatch at 0 on dual-key preview", () => {
    const cases = [
      { total: 2_455_0000000n, limit: 100_0000000n, rem: 35_0000000n, preview: 20_0000000n, approve: false, frozen: false },
      { total: 2_455_0000000n, limit: 100_0000000n, rem: 35_0000000n, preview: 250_0000000n, approve: false, frozen: false },
      { total: 1_800_0000000n, limit: 100_0000000n, rem: 35_0000000n, preview: 250_0000000n, approve: false, frozen: true },
      { total: 2_455_0000000n, limit: 100_0000000n, rem: 35_0000000n, preview: 1_0000000n, approve: true, frozen: false },
    ];

    for (const c of cases) {
      const split = computeBulkheadSplit({
        totalBalanceStroops: c.total,
        dailyLimitStroops: c.limit,
        remainingStroops: c.rem,
        previewSendStroops: c.preview,
        isApproveIntent: c.approve,
        frozen: c.frozen,
      });
      expect(split.passkeySpendableStroops + split.sealedStroops).toBe(c.total);
      if (c.approve) {
        expect(split.crossesBulkhead).toBe(true);
        expect(split.everydayPreviewPct).toBe(0);
        expect(split.sealedPreviewPct).toBe(0);
      } else if (split.crossesBulkhead) {
        expect(split.everydayPreviewPct).toBe(0);
        expect(split.sealedPreviewPct).toBeGreaterThan(0);
      } else {
        expect(split.everydayPreviewPct).toBeGreaterThan(0);
        expect(split.sealedPreviewPct).toBe(0);
      }
    }
  });

  it("enforces consistent operator terminology across screens and domain copy", () => {
    const pathsToScan = [
      "../src/domain/policy.ts",
      "../src/ui/BulkheadGauge.tsx",
      "../src/ui/RefillStrip.tsx",
      "../src/screens/VaultScreen.tsx",
      "../src/screens/NewVaultScreen.tsx",
      "../src/screens/RecoverScreen.tsx",
    ];
    for (const rel of pathsToScan) {
      const content = readFileSync(resolve(import.meta.dirname, rel), "utf8");
      expect(content).not.toMatch(/Tier-1|everyday allowance|everyday passkey|__check_auth/i);
    }
  });
});

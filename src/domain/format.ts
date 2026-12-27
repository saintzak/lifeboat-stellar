const STROOPS_PER_XLM = 10_000_000n;

/** Refuses commas outright: "1,500" means 1.5 to some readers and 1500 to others. */
export function xlmToStroops(amount: string | number): bigint {
  const clean = String(amount).trim();
  if (clean.includes(",")) {
    throw new Error("Use a dot for decimals, for example 1.5.");
  }
  if (!/^\d{1,12}(\.\d{1,7})?$/.test(clean)) {
    throw new Error("Enter an XLM amount in digits, with up to 7 decimals.");
  }
  const [whole, frac = ""] = clean.split(".");
  return BigInt(whole) * STROOPS_PER_XLM + BigInt(frac.padEnd(7, "0"));
}

/** Shows 2 decimals, or as many as needed so a smaller remainder is never hidden. */
export function formatXlm(stroops: bigint): string {
  const neg = stroops < 0n;
  const abs = neg ? -stroops : stroops;
  const whole = abs / STROOPS_PER_XLM;
  const frac = abs % STROOPS_PER_XLM;
  const intFmt = new Intl.NumberFormat("en-US").format(whole);
  const fracText = frac.toString().padStart(7, "0").replace(/0+$/, "").padEnd(2, "0");
  return `${neg ? "-" : ""}${intFmt}.${fracText}`;
}

export function formatXlmAmount(stroops: bigint): string {
  return `${formatXlm(stroops)} XLM`;
}

/** Describes the (token, amount) pairs an evacuation returned, or null when none are readable. */
export function describeSweep(
  returnValue: unknown,
  symbolFor: (tokenId: string) => string,
): string | null {
  if (!Array.isArray(returnValue)) return null;
  const parts: string[] = [];
  for (const pair of returnValue) {
    if (!Array.isArray(pair) || typeof pair[0] !== "string" || typeof pair[1] !== "bigint") return null;
    parts.push(`${formatXlm(pair[1])} ${symbolFor(pair[0])}`);
  }
  if (parts.length === 0) return null;
  return parts.length === 1 ? parts[0] : `${parts.slice(0, -1).join(", ")} and ${parts[parts.length - 1]}`;
}

/** Adds a short address to vaults that share a label, so a menu can tell them apart. */
export function distinctLabels<T extends { id: string; label: string }>(options: T[]): T[] {
  return options.map((option) =>
    options.some((other) => other.id !== option.id && other.label === option.label)
      ? { ...option, label: `${option.label} (${middleTruncate(option.id, 4, 4)})` }
      : option,
  );
}

export function middleTruncate(value: string, head = 6, tail = 4): string {
  if (value.length <= head + tail + 3) return value;
  return `${value.slice(0, head)}...${value.slice(-tail)}`;
}

export function formatFingerprint(sha256Hex: string): string {
  const upper = sha256Hex.replace(/[^a-fA-F0-9]/g, "").slice(0, 8).toUpperCase();
  if (upper.length < 8) return upper;
  return `${upper.slice(0, 4)}-${upper.slice(4, 8)}`;
}

export function formatDurationShort(totalSeconds: number): string {
  const secs = Math.max(0, Math.floor(totalSeconds));
  const days = Math.floor(secs / 86_400);
  const hours = Math.floor((secs % 86_400) / 3600);
  const mins = Math.floor((secs % 3600) / 60);
  const remSecs = secs % 60;
  if (days > 0) return `${days}d ${hours}h`;
  if (hours > 0) return `${hours}h ${mins}m`;
  if (mins > 0) return `${mins}m ${remSecs}s`;
  return `${remSecs}s`;
}

const DAY_SECS = 86_400;

/** Length of a rolling limit window: "24 hours", "4 min". */
export function formatWindow(windowSecs: number): string {
  if (windowSecs % 3600 === 0) return windowSecs === 3600 ? "1 hour" : `${windowSecs / 3600} hours`;
  return windowSecs % 60 === 0 ? `${windowSecs / 60} min` : `${windowSecs}s`;
}

/** Wording for a limit that may roll over something other than a day. */
export function limitWording(windowSecs: number): { name: string; per: string; left: string } {
  return windowSecs === DAY_SECS
    ? { name: "daily passkey limit", per: "day", left: "left today" }
    : { name: "passkey limit", per: formatWindow(windowSecs), left: "left in this window" };
}

export function formatClockTime(epochSec: number): string {
  const d = new Date(epochSec * 1000);
  const hh = String(d.getHours()).padStart(2, "0");
  const mm = String(d.getMinutes()).padStart(2, "0");
  return `${hh}:${mm}`;
}

export function formatByteSize(bytes: number): string {
  if (bytes < 1024) return `${new Intl.NumberFormat("en-US").format(bytes)} B`;
  return `${(bytes / 1024).toFixed(1)} KB`;
}

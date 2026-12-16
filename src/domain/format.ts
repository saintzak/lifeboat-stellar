const STROOPS_PER_XLM = 10_000_000n;

export function xlmToStroops(amountStr: string): bigint {
  const clean = amountStr.trim().replace(/,/g, "");
  if (!/^\d+(\.\d{1,7})?$/.test(clean)) {
    throw new Error("Enter a valid positive XLM amount (up to 7 decimals).");
  }
  const [whole, frac = ""] = clean.split(".");
  return BigInt(whole) * STROOPS_PER_XLM + BigInt(frac.padEnd(7, "0"));
}

export function formatXlm(stroops: bigint, decimals = 2): string {
  const neg = stroops < 0n;
  const abs = neg ? -stroops : stroops;
  const whole = abs / STROOPS_PER_XLM;
  const frac = abs % STROOPS_PER_XLM;
  const intFmt = new Intl.NumberFormat("en-US").format(whole);
  if (decimals === 0) {
    return `${neg ? "-" : ""}${intFmt}`;
  }
  const fracRounded = frac
    .toString()
    .padStart(7, "0")
    .slice(0, Math.min(7, decimals));
  return `${neg ? "-" : ""}${intFmt}.${fracRounded}`;
}

export function formatXlmAmount(stroops: bigint, decimals = 2): string {
  return `${formatXlm(stroops, decimals)} XLM`;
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

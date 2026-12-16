import { useEffect, useRef, useState } from "react";

interface HoldButtonProps {
  idleLabel: string;
  holdingLabel?: string;
  disabled?: boolean;
  durationMs?: number;
  onComplete: () => void;
  variant?: "refused" | "navy";
}

export function HoldButton({
  idleLabel,
  holdingLabel = "Keep holding...",
  disabled = false,
  durationMs = 1500,
  onComplete,
  variant = "refused",
}: HoldButtonProps) {
  const [holding, setHolding] = useState(false);
  const [progress, setProgress] = useState(0);
  const rafRef = useRef<number | null>(null);
  const startRef = useRef<number>(0);
  const firedRef = useRef(false);

  const stopHold = () => {
    setHolding(false);
    setProgress(0);
    if (rafRef.current !== null) {
      cancelAnimationFrame(rafRef.current);
      rafRef.current = null;
    }
  };

  useEffect(() => stopHold, []);

  const beginHold = () => {
    if (disabled || holding) return;
    firedRef.current = false;
    setHolding(true);
    startRef.current = performance.now();

    const step = (now: number) => {
      const elapsed = now - startRef.current;
      const ratio = Math.min(1, elapsed / durationMs);
      setProgress(ratio);
      if (ratio >= 1) {
        if (!firedRef.current) {
          firedRef.current = true;
          stopHold();
          onComplete();
        }
        return;
      }
      rafRef.current = requestAnimationFrame(step);
    };
    rafRef.current = requestAnimationFrame(step);
  };

  const borderCol = variant === "refused" ? "var(--refused)" : "var(--navy)";
  const textCol = variant === "refused" ? "var(--refused)" : "var(--navy)";
  const fillCol = variant === "refused" ? "rgba(161, 35, 27, 0.16)" : "rgba(13, 34, 54, 0.14)";

  return (
    <button
      type="button"
      disabled={disabled}
      onPointerDown={beginHold}
      onPointerUp={stopHold}
      onPointerLeave={stopHold}
      onPointerCancel={stopHold}
      onKeyDown={(e) => {
        if ((e.key === " " || e.key === "Enter") && !e.repeat) {
          e.preventDefault();
          beginHold();
        }
      }}
      onKeyUp={(e) => {
        if (e.key === " " || e.key === "Enter") {
          stopHold();
        }
      }}
      className="relative inline-flex select-none items-center justify-center overflow-hidden px-3 py-1.5 text-[13px] font-medium transition disabled:cursor-not-allowed disabled:opacity-45"
      style={{
        border: `1px solid ${borderCol}`,
        borderRadius: "var(--r-control)",
        backgroundColor: "var(--paper-raised)",
        color: textCol,
      }}
    >
      <span
        aria-hidden="true"
        className="pointer-events-none absolute inset-y-0 left-0"
        style={{
          width: `${Math.round(progress * 100)}%`,
          backgroundColor: fillCol,
        }}
      />
      <span className="relative z-10 tnum">
        {holding
          ? `${holdingLabel} (${Math.max(0.1, ((1 - progress) * durationMs) / 1000).toFixed(1)}s)`
          : idleLabel}
      </span>
    </button>
  );
}

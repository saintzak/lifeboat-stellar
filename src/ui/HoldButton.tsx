import { useEffect, useRef, useState } from "react";

const HOLD_MS = 1500;

interface HoldButtonProps {
  idleLabel: string;
  disabled?: boolean;
  onComplete: () => void;
}

export function HoldButton({
  idleLabel,
  disabled = false,
  onComplete,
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
      const ratio = Math.min(1, elapsed / HOLD_MS);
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

  return (
    <button
      type="button"
      disabled={disabled}
      onPointerDown={beginHold}
      onPointerUp={stopHold}
      onPointerLeave={stopHold}
      onPointerCancel={stopHold}
      onBlur={stopHold}
      onClick={(e) => {
        // Screen readers and voice control send a click with no pointer, which cannot be held.
        if (e.detail === 0) onComplete();
      }}
      onKeyDown={(e) => {
        if ((e.key === " " || e.key === "Enter") && !e.repeat) {
          e.preventDefault();
          beginHold();
        }
      }}
      onKeyUp={(e) => {
        if (e.key === " " || e.key === "Enter") {
          e.preventDefault();
          stopHold();
        }
      }}
      className="relative inline-flex select-none items-center justify-center overflow-hidden px-3 py-1.5 text-[13px] font-medium transition disabled:cursor-not-allowed disabled:opacity-45"
      style={{
        border: "1px solid var(--refused)",
        borderRadius: "var(--r-control)",
        backgroundColor: "var(--paper-raised)",
        color: "var(--refused)",
      }}
    >
      <span
        aria-hidden="true"
        className="pointer-events-none absolute inset-y-0 left-0"
        style={{
          width: `${Math.round(progress * 100)}%`,
          backgroundColor: "rgba(161, 35, 27, 0.16)",
        }}
      />
      <span className="relative z-10 tnum">
        {holding
          ? `Keep holding... (${Math.max(0.1, ((1 - progress) * HOLD_MS) / 1000).toFixed(1)}s)`
          : idleLabel}
      </span>
    </button>
  );
}

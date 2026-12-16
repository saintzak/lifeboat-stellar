import type { SVGProps } from "react";

export function HullMark({
  className = "h-5 w-5",
  inspector = false,
  ...rest
}: SVGProps<SVGSVGElement> & { inspector?: boolean }) {
  const hullStroke = inspector ? "#F2EFE6" : "#13202F";
  const rightFill = inspector ? "#1A3A57" : "#0D2236";
  return (
    <svg viewBox="0 0 28 24" fill="none" className={className} aria-hidden="true" {...rest}>
      <path
        d="M2.5 5.5H25.5L22.6 17.6C22.1 19.3 19.8 20.8 14 20.8C8.2 20.8 5.9 19.3 5.4 17.6L2.5 5.5Z"
        stroke={hullStroke}
        strokeWidth="1.75"
      />
      <path
        d="M14 5.5H25.5L22.6 17.6C22.1 19.3 19.8 20.8 14 20.8V5.5Z"
        fill={rightFill}
      />
      <line x1="14" y1="2.5" x2="14" y2="22" stroke="#FF4F00" strokeWidth="2.1" />
    </svg>
  );
}

export function PasskeyGlyph({ className = "h-4 w-4" }: { className?: string }) {
  return (
    <svg viewBox="0 0 18 18" fill="none" className={className} aria-hidden="true">
      <circle cx="6.5" cy="7.5" r="3.2" stroke="currentColor" strokeWidth="1.5" />
      <path d="M9.6 7.5H15.5V10.2M13 7.5V9.6" stroke="currentColor" strokeWidth="1.5" strokeLinecap="square" />
    </svg>
  );
}

export function SealDisc({ size = 10 }: { size?: number }) {
  return (
    <span
      aria-hidden="true"
      className="inline-block shrink-0 rounded-full"
      style={{
        width: size,
        height: size,
        backgroundColor: "var(--seal)",
      }}
    />
  );
}

export function LifeboatGlyph({ className = "h-4 w-4" }: { className?: string }) {
  return (
    <svg viewBox="0 0 18 18" fill="none" className={className} aria-hidden="true">
      <path
        d="M2 10.5H16L13.8 14.5H4.2L2 10.5Z"
        stroke="currentColor"
        strokeWidth="1.45"
        strokeLinejoin="round"
      />
      <path d="M9 3.5V10.5M9 5L13 8.2" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" />
    </svg>
  );
}

"use client";

import { useId } from "react";
import { cx } from "./kit";

/**
 * Brand of «Святкове сяйво» (owner 30.11.2026, D-067): the glowing mask from the owner's banners is the
 * logo. It sits in the top-left corner of every screen, like a luxury brand's mark; the catalog header
 * is the banner's night sky with stars and a castle. Drawn as vectors: sharp on any screen, no images.
 */
const MASK_OUTLINE =
  "M32 8.6 C24.5 8.6 14.6 6.4 4.2 0.8 C2.2 9.5 2.6 21.5 8.6 29.4 C13.6 35.6 23.6 36.4 28.2 30.6 C29.6 28.6 30.6 27.4 32 27.4 " +
  "C33.4 27.4 34.4 28.6 35.8 30.6 C40.4 36.4 50.4 35.6 55.4 29.4 C61.4 21.5 61.8 9.5 59.8 0.8 C49.4 6.4 39.5 8.6 32 8.6 Z";
const MASK_EYES =
  "M10.2 18.6 C13.2 13.6 21.8 12.9 26.4 17.6 C22.6 22.8 14.4 23.4 10.2 18.6 Z M53.8 18.6 C50.8 13.6 42.2 12.9 37.6 17.6 C41.4 22.8 49.6 23.4 53.8 18.6 Z";

/** The mask itself (viewBox 0 0 64 37): white at the top, brand violet at the bottom, eye holes cut out. */
export function MaskGlyph({ className, glow }: { className?: string; glow?: boolean }) {
  const id = useId().replace(/:/g, "");
  return (
    <svg viewBox="0 0 64 37" className={className} aria-hidden="true" style={glow ? { filter: "drop-shadow(0 0 10px rgba(196,181,253,.75))" } : undefined}>
      <defs>
        <linearGradient id={`${id}f`} x1="0" y1="0" x2="0" y2="1">
          <stop offset="0" stopColor="#ffffff" />
          <stop offset="0.38" stopColor="#ece3ff" />
          <stop offset="0.78" stopColor="#b08cff" />
          <stop offset="1" stopColor="#7c3aed" />
        </linearGradient>
        <linearGradient id={`${id}e`} x1="0" y1="0" x2="0" y2="1">
          <stop offset="0" stopColor="#7c3aed" stopOpacity="0.55" />
          <stop offset="1" stopColor="#ffffff" stopOpacity="0.9" />
        </linearGradient>
      </defs>
      <path d={`${MASK_OUTLINE} ${MASK_EYES}`} fill={`url(#${id}f)`} fillRule="evenodd" />
      <path d={MASK_EYES} fill="none" stroke={`url(#${id}e)`} strokeWidth="0.9" />
      <path d={MASK_OUTLINE} fill="none" stroke="#ffffff" strokeOpacity="0.55" strokeWidth="0.7" />
    </svg>
  );
}

/** Round night-sky seal with the glowing mask: reads well on light and dark backgrounds. */
export function BrandEmblem({ className }: { className?: string }) {
  const id = useId().replace(/:/g, "");
  return (
    <svg viewBox="0 0 100 100" className={cx("shrink-0", className)} aria-hidden="true">
      <defs>
        <radialGradient id={`${id}b`} cx="0.5" cy="0.38" r="0.7">
          <stop offset="0" stopColor="#4c1d95" />
          <stop offset="0.55" stopColor="#2a1065" />
          <stop offset="1" stopColor="#130a33" />
        </radialGradient>
        <radialGradient id={`${id}g`} cx="0.5" cy="0.5" r="0.5">
          <stop offset="0" stopColor="#c4b5fd" stopOpacity="0.75" />
          <stop offset="1" stopColor="#c4b5fd" stopOpacity="0" />
        </radialGradient>
      </defs>
      <circle cx="50" cy="50" r="50" fill={`url(#${id}b)`} />
      <circle cx="50" cy="49" r="38" fill={`url(#${id}g)`} />
      <circle cx="22" cy="24" r="1.4" fill="#fff" opacity="0.8" />
      <circle cx="79" cy="21" r="1.1" fill="#fff" opacity="0.7" />
      <circle cx="83" cy="71" r="1.1" fill="#fff" opacity="0.55" />
      <circle cx="17" cy="73" r="0.9" fill="#fff" opacity="0.5" />
      <svg x="17" y="32" width="66" height="38" viewBox="0 0 64 37">
        <MaskPaths id={`${id}m`} />
      </svg>
    </svg>
  );
}

function MaskPaths({ id }: { id: string }) {
  return (
    <>
      <defs>
        <linearGradient id={`${id}f`} x1="0" y1="0" x2="0" y2="1">
          <stop offset="0" stopColor="#ffffff" />
          <stop offset="0.38" stopColor="#ece3ff" />
          <stop offset="0.78" stopColor="#b08cff" />
          <stop offset="1" stopColor="#7c3aed" />
        </linearGradient>
      </defs>
      <path d={`${MASK_OUTLINE} ${MASK_EYES}`} fill={`url(#${id}f)`} fillRule="evenodd" />
      <path d={MASK_OUTLINE} fill="none" stroke="#ffffff" strokeOpacity="0.55" strokeWidth="0.7" />
    </>
  );
}

/**
 * The brand line at the top of every screen: seal + wordmark on the left (the main mark), an optional
 * label (e.g. «Панель») and an action on the right (the «день / ніч» switch in the client app).
 */
export function BrandBar({ name, label, right }: { name: string; label?: string; right?: React.ReactNode }) {
  return (
    <div className="mb-3 flex items-center gap-2.5">
      <BrandEmblem className="h-9 w-9 shadow-[0_6px_18px_-6px_rgba(76,29,149,.8)] rounded-full" />
      <div className="min-w-0 flex-1">
        <p className="truncate font-display text-[13px] font-semibold uppercase leading-tight tracking-[0.16em]">{name}</p>
        {label && <p className="font-display text-[10px] font-semibold uppercase tracking-[0.22em] text-accent">{label}</p>}
      </div>
      {right}
    </div>
  );
}

/** Decorative night sky of the catalog header: stars, moon glow, the glowing mask and a castle (banner style). */
export function NightScene() {
  const id = useId().replace(/:/g, "");
  const stars: Array<[number, number, number, number]> = [
    [24, 18, 1.1, 0.9], [62, 40, 0.8, 0.6], [118, 14, 1, 0.7], [160, 34, 0.7, 0.5], [205, 12, 1.2, 0.8], [338, 26, 0.9, 0.7],
    [352, 92, 0.8, 0.6], [196, 70, 0.7, 0.45], [96, 66, 0.6, 0.4], [300, 150, 0.7, 0.5], [12, 120, 0.8, 0.4], [150, 110, 0.6, 0.35],
  ];
  const sparkle = (x: number, y: number, r: number) => `M${x} ${y - r} Q${x + r * 0.18} ${y - r * 0.18} ${x + r} ${y} Q${x + r * 0.18} ${y + r * 0.18} ${x} ${y + r} Q${x - r * 0.18} ${y + r * 0.18} ${x - r} ${y} Q${x - r * 0.18} ${y - r * 0.18} ${x} ${y - r} Z`;
  return (
    <svg viewBox="0 0 360 230" preserveAspectRatio="xMaxYMid slice" className="pointer-events-none absolute inset-0 h-full w-full" aria-hidden="true">
      <defs>
        <radialGradient id={`${id}moon`} cx="0.5" cy="0.5" r="0.5">
          <stop offset="0" stopColor="#ede9fe" stopOpacity="0.55" />
          <stop offset="0.55" stopColor="#c4b5fd" stopOpacity="0.18" />
          <stop offset="1" stopColor="#c4b5fd" stopOpacity="0" />
        </radialGradient>
        <linearGradient id={`${id}castle`} x1="0" y1="0" x2="0" y2="1">
          <stop offset="0" stopColor="#3b1d7a" />
          <stop offset="1" stopColor="#1a0b3d" />
        </linearGradient>
      </defs>
      {stars.map(([x, y, r, o], i) => <circle key={i} cx={x} cy={y} r={r} fill="#fff" opacity={o} />)}
      <path d={sparkle(44, 70, 5)} fill="#fff" opacity="0.85" />
      <path d={sparkle(232, 22, 4)} fill="#fff" opacity="0.8" />
      <path d={sparkle(344, 58, 3.5)} fill="#fff" opacity="0.7" />
      <path d={sparkle(186, 150, 3)} fill="#fde68a" opacity="0.7" />
      <circle cx="292" cy="64" r="74" fill={`url(#${id}moon)`} />
      <circle cx="292" cy="64" r="52" fill="none" stroke="#ddd6fe" strokeOpacity="0.18" />
      <svg x="246" y="38" width="92" height="53" viewBox="0 0 64 37" style={{ filter: "drop-shadow(0 0 9px rgba(221,214,254,.85))" }}>
        <MaskPaths id={`${id}mask`} />
      </svg>
      {/* Castle on a hill, bottom right: towers with pointed roofs, pink flags, warm windows. */}
      <g fill={`url(#${id}castle)`}>
        <ellipse cx="300" cy="248" rx="110" ry="44" />
        <rect x="262" y="160" width="24" height="70" />
        <path d="M258 162 L274 128 L290 162 Z" />
        <rect x="290" y="146" width="30" height="84" />
        <path d="M286 148 L305 104 L324 148 Z" />
        <rect x="324" y="168" width="22" height="62" />
        <path d="M320 170 L335 140 L350 170 Z" />
        <rect x="246" y="186" width="18" height="44" />
        <path d="M243 188 L255 166 L267 188 Z" />
      </g>
      <path d="M305 104 L305 92 L316 96 L305 100" fill="#f472b6" />
      <path d="M274 128 L274 119 L283 122 L274 125" fill="#f472b6" />
      <path d="M335 140 L335 131 L343 134 L335 137" fill="#f472b6" />
      <g fill="#fcd34d" style={{ filter: "drop-shadow(0 0 3px rgba(252,211,77,.9))" }}>
        <rect x="270" y="176" width="5" height="8" rx="2.5" />
        <rect x="300" y="160" width="5" height="9" rx="2.5" />
        <rect x="309" y="160" width="5" height="9" rx="2.5" />
        <rect x="300" y="182" width="5" height="9" rx="2.5" />
        <rect x="309" y="182" width="5" height="9" rx="2.5" />
        <rect x="332" y="182" width="5" height="8" rx="2.5" />
        <path d="M299 230 L299 214 Q305 205 311 214 L311 230 Z" />
      </g>
    </svg>
  );
}

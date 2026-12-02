"use client";

import Link from "next/link";
import { usePathname } from "next/navigation";
import { forwardRef, useEffect, useState } from "react";
import { createPortal } from "react-dom";
import { useApp, useGoBack, useTelegramBack } from "@/client/app-context";
import { useCart } from "@/client/cart";
import { haptic } from "@/client/telegram";
import { BrandBar } from "./brand";
import { IconAlert, IconBag, IconChevronLeft, IconGrid, IconInfo, IconList, IconMask, IconMoon, IconSun, IconX } from "./icons";

export function cx(...parts: Array<string | false | null | undefined>) {
  return parts.filter(Boolean).join(" ");
}

type ButtonProps = React.ButtonHTMLAttributes<HTMLButtonElement> & {
  variant?: "primary" | "secondary" | "ghost" | "danger";
  loading?: boolean;
  block?: boolean;
};

export function Button({ variant = "primary", loading, block, className, children, disabled, ...rest }: ButtonProps) {
  return (
    <button
      {...rest}
      disabled={disabled || loading}
      className={cx(
        "inline-flex min-h-11 items-center justify-center gap-2 rounded-2xl px-4 text-[15px] font-semibold transition active:scale-[0.98] disabled:opacity-50",
        variant === "primary" && "bg-accent text-white shadow-[0_6px_20px_-8px_var(--brand)] hover:bg-accent-strong",
        variant === "secondary" && "bg-accent-soft text-accent",
        variant === "ghost" && "text-accent",
        variant === "danger" && "bg-danger/10 text-danger",
        block && "w-full",
        className,
      )}
    >
      {loading && <span className="h-4 w-4 animate-spin rounded-full border-2 border-current border-t-transparent" />}
      {children}
    </button>
  );
}

export function Card({ className, children }: { className?: string; children: React.ReactNode }) {
  return <div className={cx("rounded-3xl bg-section p-4", className)}>{children}</div>;
}

export function Section({ id, title, action, children, className }: { id?: string; title?: string; action?: React.ReactNode; children: React.ReactNode; className?: string }) {
  return (
    <section id={id} className={cx("scroll-mt-4 space-y-2", className)}>
      {title && <h2 className="flex items-center px-1 text-[13px] font-semibold uppercase tracking-wide text-hint">{title}{action}</h2>}
      {children}
    </section>
  );
}

export function Chip({ active, children, onClick, disabled }: { active?: boolean; children: React.ReactNode; onClick?: () => void; disabled?: boolean }) {
  return (
    <button
      type="button"
      onClick={onClick}
      disabled={disabled}
      className={cx(
        "shrink-0 rounded-full px-3.5 py-2 text-sm font-medium transition disabled:opacity-40",
        active ? "bg-accent text-white" : "bg-section text-fg",
      )}
    >
      {children}
    </button>
  );
}

export function Badge({ tone = "neutral", children }: { tone?: "neutral" | "ok" | "warn" | "danger" | "accent"; children: React.ReactNode }) {
  return (
    <span
      className={cx(
        "inline-flex items-center rounded-full px-2.5 py-1 text-xs font-semibold",
        tone === "neutral" && "bg-surface text-hint",
        tone === "ok" && "bg-ok/12 text-ok",
        tone === "warn" && "bg-warn/12 text-warn",
        tone === "danger" && "bg-danger/12 text-danger",
        tone === "accent" && "bg-accent-soft text-accent",
      )}
    >
      {children}
    </span>
  );
}

export function Skeleton({ className }: { className?: string }) {
  return <div className={cx("animate-pulse rounded-2xl bg-line", className)} />;
}

export function EmptyState({ title, text, action }: { title: string; text?: string; action?: React.ReactNode }) {
  return (
    <div className="flex flex-col items-center gap-3 px-6 py-14 text-center">
      <div className="grid h-16 w-16 place-items-center rounded-3xl bg-accent-soft text-accent">
        <IconMask className="h-8 w-8" />
      </div>
      <p className="text-lg font-semibold">{title}</p>
      {text && <p className="max-w-xs text-sm text-hint">{text}</p>}
      {action}
    </div>
  );
}

export function ErrorState({ text, onRetry }: { text?: string; onRetry?: () => void }) {
  const { t } = useApp();
  return (
    <div className="flex flex-col items-center gap-3 px-6 py-14 text-center">
      <div className="grid h-14 w-14 place-items-center rounded-3xl bg-danger/10 text-danger">
        <IconAlert className="h-7 w-7" />
      </div>
      <p className="font-semibold">{t("common.error")}</p>
      <p className="max-w-xs text-sm text-hint">{text ?? t("common.errorText")}</p>
      {onRetry && (
        <Button variant="secondary" onClick={onRetry}>
          {t("common.retry")}
        </Button>
      )}
    </div>
  );
}

export function Notice({ tone = "neutral", children }: { tone?: "neutral" | "warn" | "danger" | "ok"; children: React.ReactNode }) {
  return (
    <div
      className={cx(
        "rounded-2xl px-4 py-3 text-sm",
        tone === "neutral" && "bg-surface text-hint",
        tone === "warn" && "bg-warn/10 text-warn",
        tone === "danger" && "bg-danger/10 text-danger",
        tone === "ok" && "bg-ok/10 text-ok",
      )}
    >
      {children}
    </div>
  );
}

/** Explanation behind the «i» of a field: the title defaults to the field label. */
export type FieldInfo = { title?: string; text: React.ReactNode };

export function Field({ label, error, info, children }: { label: string; error?: string; info?: FieldInfo; children: React.ReactNode }) {
  return (
    <label className="block space-y-1.5">
      <span className="block px-1 text-sm font-medium text-hint">
        {info ? <LabelWithTip label={label} info={info} /> : label}
      </span>
      {children}
      {error && <span className="block px-1 text-xs text-danger">{error}</span>}
    </label>
  );
}

/** The last word and the «i» never part: a long label wraps as a whole word, not as a lone icon. */
function LabelWithTip({ label, info }: { label: string; info: FieldInfo }) {
  const cut = label.lastIndexOf(" ");
  const tip = <InfoTip title={info.title ?? label.replace(/,\s*грн$/, "")}>{info.text}</InfoTip>;
  return (
    <>
      {cut > 0 ? label.slice(0, cut + 1) : ""}
      <span className="whitespace-nowrap">{cut > 0 ? label.slice(cut + 1) : label}{tip}</span>
    </>
  );
}

/**
 * The «i» next to a label (owner 01.12.2026): a tap opens a small window that explains the field,
 * so anyone who works in the panel fills it in the same way. Closes with «Зрозуміло», a tap
 * outside or Escape. Rendered into <body>, so it is never clipped by a card.
 */
export function InfoTip({ title, children, className }: { title: string; children: React.ReactNode; className?: string }) {
  const [open, setOpen] = useState(false);
  useEffect(() => {
    if (!open) return;
    const onKey = (e: KeyboardEvent) => e.key === "Escape" && setOpen(false);
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [open]);
  return (
    <>
      <button
        type="button"
        aria-label={`Підказка: ${title}`}
        aria-haspopup="dialog"
        onClick={(e) => {
          // Inside a <label>: do not focus the input, only open the hint.
          e.preventDefault();
          e.stopPropagation();
          haptic("light");
          setOpen(true);
        }}
        // Small in the layout (fits next to a label in a half-width column), but a ~36px tap target.
        className={cx(
          "relative ml-1.5 inline-flex h-[18px] w-[18px] items-center justify-center rounded-full border-[1.5px] border-current align-[-3px] text-accent",
          "after:absolute after:-inset-2.5 after:content-['']",
          className,
        )}
      >
        <span className="font-serif text-[12px] font-bold italic leading-none">i</span>
      </button>
      {open &&
        createPortal(
          <div className="fixed inset-0 z-[60] flex items-center justify-center p-5" role="dialog" aria-modal="true" aria-label={title}>
            <button type="button" className="absolute inset-0 bg-black/50" aria-label="Закрити" onClick={() => setOpen(false)} />
            <div className="pop-in relative z-10 flex max-h-[80dvh] w-full max-w-sm flex-col rounded-3xl bg-surface text-fg shadow-2xl ring-1 ring-line">
              <div className="flex items-start gap-3 px-5 pb-1 pt-5">
                <span className="mt-0.5 flex h-7 w-7 shrink-0 items-center justify-center rounded-full bg-accent-soft font-serif text-[15px] font-bold italic text-accent">i</span>
                <p className="font-display text-[17px] font-bold leading-snug">{title}</p>
              </div>
              <div className="info-tip min-h-0 flex-1 space-y-2 overflow-y-auto px-5 pb-2 pt-2 text-[14px] leading-relaxed">{children}</div>
              <div className="relative px-5 pb-5 pt-3">
                {/* Soft edge: there may be more text above, scroll to read it. */}
                <div className="pointer-events-none absolute inset-x-0 -top-6 h-6 bg-gradient-to-t from-surface to-transparent" />
                <Button block onClick={() => setOpen(false)}>Зрозуміло</Button>
              </div>
            </div>
          </div>,
          document.body,
        )}
    </>
  );
}

const inputClass =
  "w-full rounded-2xl border border-line bg-bg px-4 py-3 text-[16px] text-fg outline-none placeholder:text-hint focus:border-accent";

export const TextInput = forwardRef<HTMLInputElement, React.InputHTMLAttributes<HTMLInputElement>>(function TextInput(props, ref) {
  return <input ref={ref} {...props} className={cx(inputClass, props.className)} />;
});

export const TextArea = forwardRef<HTMLTextAreaElement, React.TextareaHTMLAttributes<HTMLTextAreaElement>>(function TextArea(props, ref) {
  return <textarea ref={ref} rows={3} {...props} className={cx(inputClass, "resize-none", props.className)} />;
});

export function Stepper({ value, onChange, min = 0, max = 20 }: { value: number; onChange: (v: number) => void; min?: number; max?: number }) {
  return (
    <div className="inline-flex items-center rounded-2xl bg-surface">
      <button type="button" className="h-9 w-9 text-lg font-semibold text-accent disabled:opacity-30" disabled={value <= min} onClick={() => onChange(value - 1)} aria-label="−">
        −
      </button>
      <span className="w-6 text-center text-sm font-semibold tabular-nums">{value}</span>
      <button type="button" className="h-9 w-9 text-lg font-semibold text-accent disabled:opacity-30" disabled={value >= max} onClick={() => onChange(value + 1)} aria-label="+">
        +
      </button>
    </div>
  );
}

export function Row({ label, value, strong }: { label: React.ReactNode; value: React.ReactNode; strong?: boolean }) {
  return (
    <div className={cx("flex items-baseline justify-between gap-3 py-1.5", strong && "text-[17px] font-bold")}>
      <span className={strong ? "" : "text-hint"}>{label}</span>
      <span className="text-right tabular-nums">{value}</span>
    </div>
  );
}

/** Sticky bottom action area, kept above the tab bar. */
export function BottomBar({ children, aboveTabs = true }: { children: React.ReactNode; aboveTabs?: boolean }) {
  return (
    <div
      style={{ bottom: aboveTabs ? "var(--tabbar-h)" : 0 }}
      className={cx("sticky z-20 -mx-4 mt-4 border-t border-line bg-bg/95 px-4 pt-3 pb-3 backdrop-blur", !aboveTabs && "pb-safe")}
    >
      {children}
    </div>
  );
}

const TABS = [
  { href: "/", key: "nav.catalog", icon: IconGrid },
  { href: "/cart", key: "nav.cart", icon: IconBag },
  { href: "/rentals", key: "nav.rentals", icon: IconList },
  { href: "/terms", key: "nav.terms", icon: IconInfo },
] as const;

export function TabBar() {
  const pathname = usePathname();
  const { t } = useApp();
  const { count } = useCart();
  return (
    <nav style={{ height: "var(--tabbar-h)" }} className="pb-safe fixed inset-x-0 bottom-0 z-30 border-t border-line bg-bg/95 backdrop-blur">
      <ul className="mx-auto grid max-w-xl grid-cols-4 pt-1.5">
        {TABS.map(({ href, key, icon: Icon }) => {
          const active = href === "/" ? pathname === "/" : pathname.startsWith(href);
          return (
            <li key={href}>
              <Link href={href} className={cx("relative flex flex-col items-center gap-0.5 py-1 text-[11px] font-medium", active ? "text-accent" : "text-hint")}>
                <Icon className="h-6 w-6" />
                {t(key)}
                {href === "/cart" && count > 0 && (
                  <span className="absolute right-[calc(50%-22px)] top-0 grid h-4 min-w-4 place-items-center rounded-full bg-accent px-1 text-[10px] font-bold text-white">
                    {count}
                  </span>
                )}
              </Link>
            </li>
          );
        })}
      </ul>
    </nav>
  );
}

/** Panel sliding up from the bottom (checkout details, D-066). Closes on the backdrop, ✕ or Escape. */
export function Sheet({ open, title, onClose, children, footer, backLabel }: {
  open: boolean; title: string; onClose: () => void; children: React.ReactNode; footer?: React.ReactNode;
  /** «‹ Назад до кошика» above the title (D-091); Telegram's back button closes the sheet either way. */
  backLabel?: string;
}) {
  useTelegramBack(open, onClose);
  useEffect(() => {
    if (!open) return;
    const onKey = (e: KeyboardEvent) => e.key === "Escape" && onClose();
    const overflow = document.body.style.overflow;
    document.body.style.overflow = "hidden";
    window.addEventListener("keydown", onKey);
    return () => {
      document.body.style.overflow = overflow;
      window.removeEventListener("keydown", onKey);
    };
  }, [open, onClose]);
  if (!open) return null;
  return (
    <div className="fixed inset-0 z-50 flex items-end justify-center" role="dialog" aria-modal="true" aria-label={title}>
      <button type="button" className="absolute inset-0 bg-black/45" aria-label="✕" onClick={onClose} />
      <div className="sheet-up relative z-10 flex max-h-[92dvh] w-full max-w-xl flex-col rounded-t-[28px] bg-surface shadow-2xl">
        {backLabel && (
          <div className="px-4 pt-3">
            <BackLink label={backLabel} onClick={onClose} />
          </div>
        )}
        <div className={cx("flex items-center justify-between gap-3 px-4 pb-2", backLabel ? "pt-0" : "pt-4")}>
          <h2 className="text-lg font-bold">{title}</h2>
          <button type="button" onClick={onClose} className="rounded-full p-2 text-hint" aria-label="✕">
            <IconX />
          </button>
        </div>
        <div className="min-h-0 flex-1 overflow-y-auto px-4 pb-4">{children}</div>
        {footer && <div className="pb-safe border-t border-line bg-bg/95 px-4 pt-3">{footer}</div>}
      </div>
    </div>
  );
}

/** «День / ніч»: switches the client Mini App between the light and the dark theme (D-065). */
export function ThemeToggle({ className, onBrand }: { className?: string; onBrand?: boolean }) {
  const { theme, toggleTheme, t } = useApp();
  const dark = theme === "dark";
  const label = t(dark ? "theme.toLight" : "theme.toDark");
  return (
    <button
      type="button"
      onClick={() => {
        haptic("light");
        toggleTheme();
      }}
      aria-label={label}
      title={label}
      className={cx(
        "grid h-10 w-10 shrink-0 place-items-center rounded-full transition active:scale-95",
        onBrand ? "bg-white/20 text-white" : "bg-section text-accent shadow-sm",
        className,
      )}
    >
      {dark ? <IconSun className="h-5 w-5" /> : <IconMoon className="h-5 w-5" />}
    </button>
  );
}

/**
 * The brand name for the wordmark: the owner's setting, otherwise the brand of the banners. A name like
 * «Агентство «Святкове сяйво»» shows only the part in quotes, as on the banners («Sviatkove Siaivo»).
 */
export function useBrandName(): string {
  const { settings } = useApp();
  const name = settings?.brand?.trim() || "Святкове сяйво";
  return name.match(/«([^»]+)»/)?.[1]?.trim() || name;
}

/**
 * Screen shell: the brand line on top (mask logo + name in the corner, «день / ніч» switch, D-067), the
 * title, optional back (Telegram BackButton inside Telegram), tab bar.
 */
/** «‹ Назад» on the screen itself (owner 02.12.2026, D-091) — next to Telegram's own back button in the header. */
export function BackLink({ label, onClick }: { label?: string; onClick: () => void }) {
  const { t } = useApp();
  return (
    <button
      type="button"
      onClick={() => {
        haptic("light");
        onClick();
      }}
      className="-ml-1.5 mb-2 inline-flex min-h-10 items-center gap-0.5 rounded-full pr-3 text-[15px] font-semibold text-accent active:opacity-70"
    >
      <IconChevronLeft className="h-5 w-5" />
      {label ?? t("common.back")}
    </button>
  );
}

export function Screen({ title, back, backLabel, onBack, backHref = "/", children, tabs = true }: {
  title?: string; back?: boolean; backLabel?: string; onBack?: () => void; backHref?: string; children: React.ReactNode; tabs?: boolean;
}) {
  const brand = useBrandName();
  const goBack = useGoBack(backHref);
  useTelegramBack(Boolean(back), onBack, backHref);
  return (
    <div className={cx("mx-auto min-h-dvh max-w-xl bg-surface px-4 pt-3", tabs ? "pb-28" : "pb-6")}>
      <BrandBar name={brand} right={<ThemeToggle />} />
      {back && <BackLink label={backLabel} onClick={onBack ?? goBack} />}
      {title && (
        <header className="mb-4 flex items-center gap-2">
          <h1 className="font-display text-[24px] font-bold leading-tight">{title}</h1>
        </header>
      )}
      {children}
      {tabs && <TabBar />}
    </div>
  );
}

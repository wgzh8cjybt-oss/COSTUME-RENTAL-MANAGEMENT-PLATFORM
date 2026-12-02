"use client";

import { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState } from "react";
import { usePathname, useRouter } from "next/navigation";
import { translate, type Locale, type MessageKey } from "@/i18n/dictionaries";
import { CartProvider } from "./cart";
import { getWebApp } from "./telegram";
import { applyScheme, saveTheme, storedTheme, type ThemeChoice } from "./theme";
import { useFetch } from "./use-fetch";

export type PublicSettings = {
  brand: string;
  rental: { dayMode: string | null; durationDiscounts: Array<{ minDays: number; percent: number }> };
  prepayment: { enabled: boolean; holdMinutes: number | null };
  reminders: number[];
  pickup: {
    available: boolean; address: string | null; instructions: string | null; weekdays: number[];
    openTime: string | null; closeTime: string | null; slotMinutes: number | null;
  };
  novaPoshta: { available: boolean; outboundTransitDays: number | null; returnTransitDays: number | null };
  texts: Record<string, string | null>;
};

type AppApi = {
  locale: Locale;
  /** What the customer sees now: their own choice («день / ніч») or Telegram's theme (D-065). */
  theme: ThemeChoice;
  toggleTheme(): void;
  t: (key: MessageKey) => string;
  inTelegram: boolean;
  settings: PublicSettings | null;
  settingsError: boolean;
  reloadSettings(): void;
};

const AppContext = createContext<AppApi | null>(null);

export function AppProviders({ children }: { children: React.ReactNode }) {
  // D-065: Ukrainian for everyone (the Russian dictionary stays prepared, not chosen by Telegram language).
  const locale: Locale = "uk";
  const [inTelegram, setInTelegram] = useState(false);
  const [systemTheme, setSystemTheme] = useState<ThemeChoice>("light");
  const [choice, setChoice] = useState<ThemeChoice | null>(null);
  const pathname = usePathname();
  // The owner's panel (/admin) follows Telegram; the switch is for customers (client Mini App).
  const isPanel = pathname.startsWith("/admin");
  useEffect(() => {
    const app = getWebApp();
    const media = typeof window.matchMedia === "function" ? window.matchMedia("(prefers-color-scheme: dark)") : null;
    const read = (): ThemeChoice => (app ? (app.colorScheme ?? "light") : media?.matches ? "dark" : "light");
    // eslint-disable-next-line react-hooks/set-state-in-effect -- sync with the external Telegram SDK / browser once
    setSystemTheme(read());
    if (!app) return;
    app.ready();
    app.expand();
    setInTelegram(true);
    const onTheme = () => setSystemTheme(read());
    app.onEvent?.("themeChanged", onTheme);
    return () => app.offEvent?.("themeChanged", onTheme);
  }, []);

  useEffect(() => {
    // eslint-disable-next-line react-hooks/set-state-in-effect -- the saved choice lives in the browser
    setChoice(isPanel ? null : storedTheme());
  }, [isPanel]);
  const theme = choice ?? systemTheme;
  useEffect(() => applyScheme(theme), [theme]);
  const toggleTheme = useCallback(() => {
    const next: ThemeChoice = theme === "dark" ? "light" : "dark";
    saveTheme(next);
    setChoice(next);
  }, [theme]);

  const settingsQuery = useFetch<{ settings: PublicSettings }>(`/api/storefront/settings?locale=${locale}`);
  const settings = settingsQuery.data?.settings ?? null;
  const settingsError = Boolean(settingsQuery.error);
  const loadSettings = settingsQuery.reload;

  useEffect(() => {
    document.documentElement.lang = locale;
  }, [locale]);

  useEffect(() => {
    if (settings?.brand) document.title = settings.brand;
  }, [settings?.brand]);

  const value = useMemo<AppApi>(
    () => ({ locale, theme, toggleTheme, t: (k) => translate(locale, k), inTelegram, settings, settingsError, reloadSettings: loadSettings }),
    [locale, theme, toggleTheme, inTelegram, settings, settingsError, loadSettings],
  );
  return (
    <AppContext.Provider value={value}>
      <CartProvider>{children}</CartProvider>
    </AppContext.Provider>
  );
}

export function useApp(): AppApi {
  const ctx = useContext(AppContext);
  if (!ctx) throw new Error("useApp outside AppProviders");
  return ctx;
}

/**
 * Back (owner 02.12.2026, D-091): one stack for Telegram's native back button — the screen, then an open sheet
 * on top of it; the top handler runs. Without a handler: the previous page, or `fallback` when the app was opened
 * right on this page (a link from the bot), so «Назад» never does nothing.
 */
const backStack: Array<() => void> = [];
let backInstalled = false;
function syncBackButton() {
  const back = getWebApp()?.BackButton;
  if (!back) return;
  if (backStack.length > 0) back.show();
  else back.hide();
}

export function useGoBack(fallback = "/"): () => void {
  const router = useRouter();
  return useCallback(() => {
    if (typeof window !== "undefined" && window.history.length > 1) router.back();
    else router.push(fallback);
  }, [router, fallback]);
}

export function useTelegramBack(enabled: boolean, handler?: () => void, fallback = "/") {
  const goBack = useGoBack(fallback);
  const latest = useRef<() => void>(goBack);
  useEffect(() => {
    latest.current = handler ?? goBack;
  });
  useEffect(() => {
    const back = getWebApp()?.BackButton;
    if (!back || !enabled) return;
    if (!backInstalled) {
      back.onClick(() => backStack.at(-1)?.());
      backInstalled = true;
    }
    const entry = () => latest.current();
    backStack.push(entry);
    syncBackButton();
    return () => {
      const i = backStack.lastIndexOf(entry);
      if (i >= 0) backStack.splice(i, 1);
      syncBackButton();
    };
  }, [enabled]);
}

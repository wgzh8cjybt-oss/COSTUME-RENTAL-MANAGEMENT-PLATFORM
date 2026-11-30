"use client";

import { createContext, useCallback, useContext, useEffect, useMemo, useState } from "react";
import { usePathname, useRouter } from "next/navigation";
import { translate, type Locale, type MessageKey } from "@/i18n/dictionaries";
import { CartProvider } from "./cart";
import { getWebApp } from "./telegram";
import { applyTheme, saveTheme, storedTheme, type ThemeChoice } from "./theme";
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
    document.documentElement.dataset.tg = app.colorScheme ?? "light";
    setInTelegram(true);
    const onTheme = () => {
      document.documentElement.dataset.tg = app.colorScheme ?? "light";
      setSystemTheme(read());
    };
    app.onEvent?.("themeChanged", onTheme);
    return () => app.offEvent?.("themeChanged", onTheme);
  }, []);

  useEffect(() => {
    // eslint-disable-next-line react-hooks/set-state-in-effect -- the saved choice lives in the browser
    setChoice(isPanel ? null : storedTheme());
  }, [isPanel]);
  useEffect(() => applyTheme(choice), [choice]);
  const theme = choice ?? systemTheme;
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

/** Shows Telegram's native back button on inner screens. */
export function useTelegramBack(enabled: boolean) {
  const router = useRouter();
  const pathname = usePathname();
  useEffect(() => {
    const back = getWebApp()?.BackButton;
    if (!back) return;
    if (!enabled) {
      back.hide();
      return;
    }
    const onClick = () => router.back();
    back.onClick(onClick);
    back.show();
    return () => {
      back.offClick(onClick);
      back.hide();
    };
  }, [enabled, router, pathname]);
}

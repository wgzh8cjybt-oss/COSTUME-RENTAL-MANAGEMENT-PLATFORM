"use client";

import { createContext, useContext, useEffect, useMemo, useState } from "react";
import { usePathname, useRouter } from "next/navigation";
import { translate, type Locale, type MessageKey } from "@/i18n/dictionaries";
import { CartProvider } from "./cart";
import { getWebApp } from "./telegram";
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
  t: (key: MessageKey) => string;
  inTelegram: boolean;
  settings: PublicSettings | null;
  settingsError: boolean;
  reloadSettings(): void;
};

const AppContext = createContext<AppApi | null>(null);

export function AppProviders({ children }: { children: React.ReactNode }) {
  const [locale, setLocale] = useState<Locale>("uk");
  const [inTelegram, setInTelegram] = useState(false);
  useEffect(() => {
    const app = getWebApp();
    if (!app) return;
    app.ready();
    app.expand();
    document.documentElement.dataset.tg = app.colorScheme ?? "light";
    // eslint-disable-next-line react-hooks/set-state-in-effect -- sync with the external Telegram SDK once
    setInTelegram(true);
    if (app.initDataUnsafe?.user?.language_code?.toLowerCase().startsWith("ru")) setLocale("ru");
    const onTheme = () => {
      document.documentElement.dataset.tg = app.colorScheme ?? "light";
    };
    app.onEvent?.("themeChanged", onTheme);
    return () => app.offEvent?.("themeChanged", onTheme);
  }, []);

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
    () => ({ locale, t: (k) => translate(locale, k), inTelegram, settings, settingsError, reloadSettings: loadSettings }),
    [locale, inTelegram, settings, settingsError, loadSettings],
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

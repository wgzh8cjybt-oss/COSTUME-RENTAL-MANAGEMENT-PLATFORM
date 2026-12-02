"use client";

/** Minimal typing of the Telegram Mini App SDK (telegram-web-app.js) parts we use. */
export type TelegramWebApp = {
  initData: string;
  initDataUnsafe?: { user?: { id: number; first_name?: string; language_code?: string } };
  colorScheme?: "light" | "dark";
  ready(): void;
  expand(): void;
  BackButton?: { show(): void; hide(): void; onClick(cb: () => void): void; offClick(cb: () => void): void };
  HapticFeedback?: { impactOccurred(style: "light" | "medium" | "heavy"): void; notificationOccurred(type: "success" | "error" | "warning"): void };
  showConfirm?: (message: string, cb: (ok: boolean) => void) => void;
  /** Opens a web page outside the Mini App (payment page etc.). */
  openLink?: (url: string) => void;
  /** Opens a t.me link inside Telegram (a chat, the share sheet). */
  openTelegramLink?: (url: string) => void;
  onEvent?: (event: string, cb: () => void) => void;
  offEvent?: (event: string, cb: () => void) => void;
  /** Telegram's own header / background / bottom bar colours around the Mini App. */
  setHeaderColor?: (color: string) => void;
  setBackgroundColor?: (color: string) => void;
  setBottomBarColor?: (color: string) => void;
  isVersionAtLeast?: (version: string) => boolean;
};

declare global {
  interface Window {
    Telegram?: { WebApp?: TelegramWebApp };
  }
}

export function getWebApp(): TelegramWebApp | null {
  if (typeof window === "undefined") return null;
  const app = window.Telegram?.WebApp;
  // Outside Telegram the script still defines WebApp, but initData is empty.
  return app && app.initData ? app : null;
}

export function haptic(kind: "success" | "error" | "light") {
  const h = getWebApp()?.HapticFeedback;
  if (!h) return;
  if (kind === "light") h.impactOccurred("light");
  else h.notificationOccurred(kind);
}

/** Opens an external page (e.g. the card payment page) — in Telegram's browser when available. */
export function openExternal(url: string): void {
  const app = getWebApp();
  if (app?.openLink) app.openLink(url);
  else window.open(url, "_blank", "noopener");
}

/** A t.me link inside Telegram (e.g. the share sheet to pick a chat); a new tab outside Telegram. */
export function openTelegram(url: string): void {
  const app = getWebApp();
  if (app?.openTelegramLink) app.openTelegramLink(url);
  else window.open(url, "_blank", "noopener");
}

export function confirmDialog(message: string): Promise<boolean> {
  const app = getWebApp();
  if (app?.showConfirm) return new Promise((resolve) => app.showConfirm!(message, resolve));
  return Promise.resolve(window.confirm(message));
}

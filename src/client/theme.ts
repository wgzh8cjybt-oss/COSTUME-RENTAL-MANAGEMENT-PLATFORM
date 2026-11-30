"use client";

import { getWebApp } from "./telegram";

/**
 * Light or night (D-065, D-067). The page always uses the brand palette (globals.css); only the scheme
 * changes: Telegram's light / dark, or the customer's own «день / ніч» choice, kept on this device.
 * Telegram's header and bars get the same brand colours.
 */
export type ThemeChoice = "light" | "dark";

const KEY = "theme";
/** Page (surface) and bars (bg) of each palette — the same values as in globals.css. */
const CHROME: Record<ThemeChoice, { page: string; bar: string }> = {
  light: { page: "#f4f2f9", bar: "#ffffff" },
  dark: { page: "#0d0822", bar: "#120b2a" },
};

export function storedTheme(): ThemeChoice | null {
  try {
    const value = window.localStorage.getItem(KEY);
    return value === "light" || value === "dark" ? value : null;
  } catch {
    return null;
  }
}

export function saveTheme(choice: ThemeChoice): void {
  try {
    window.localStorage.setItem(KEY, choice);
  } catch {
    // private mode / storage blocked: the choice lasts until the app is closed
  }
}

/** Applies the scheme to the page and to Telegram's header and bars. */
export function applyScheme(scheme: ThemeChoice): void {
  document.documentElement.dataset.scheme = scheme;
  const app = getWebApp();
  if (!app) return;
  const at = (v: string) => (app.isVersionAtLeast ? app.isVersionAtLeast(v) : false);
  if (at("6.9")) {
    app.setHeaderColor?.(CHROME[scheme].page);
    app.setBackgroundColor?.(CHROME[scheme].page);
  }
  if (at("7.10")) app.setBottomBarColor?.(CHROME[scheme].bar);
}

"use client";

import { getWebApp } from "./telegram";

/**
 * «День / ніч» in the client Mini App (D-065): the customer can switch between the light and the dark
 * theme. The choice is kept on this device; without a choice the app follows Telegram's theme.
 * Colours here are the same as `:root[data-theme=…]` in globals.css.
 */
export type ThemeChoice = "light" | "dark";

const KEY = "theme";
const CHROME: Record<ThemeChoice, { page: string; bar: string }> = {
  light: { page: "#f4f2f9", bar: "#ffffff" },
  dark: { page: "#121019", bar: "#17141f" },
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

/** Applies the choice to the page and to Telegram's header and bars (null = follow Telegram). */
export function applyTheme(choice: ThemeChoice | null): void {
  const root = document.documentElement;
  if (choice) root.dataset.theme = choice;
  else delete root.dataset.theme;
  const app = getWebApp();
  if (!app) return;
  const at = (v: string) => (app.isVersionAtLeast ? app.isVersionAtLeast(v) : false);
  if (at("6.9")) {
    app.setHeaderColor?.(choice ? CHROME[choice].page : "secondary_bg_color");
    app.setBackgroundColor?.(choice ? CHROME[choice].page : "secondary_bg_color");
  }
  if (at("7.10")) app.setBottomBarColor?.(choice ? CHROME[choice].bar : "bottom_bar_bg_color");
}

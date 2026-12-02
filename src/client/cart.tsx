"use client";

import { createContext, useCallback, useContext, useEffect, useMemo, useState } from "react";

/** «Орендувати» or «Купити» (D-066): the same costume can be in the cart both ways. */
export type CartMode = "RENT" | "BUY";

export type CartItem = {
  mode: CartMode;
  variantId: string;
  productId: string;
  slug: string;
  name: unknown;
  sizeLabel: string;
  dayPrice: number;
  deposit: number;
  /** Price to buy one piece (null = rent only). */
  salePrice: number | null;
  quantity: number;
  isAccessory: boolean;
};

const same = (i: Pick<CartItem, "variantId" | "mode">, variantId: string, mode: CartMode) => i.variantId === variantId && i.mode === mode;

export type CartPeriod = {
  method: "PICKUP" | "NOVA_POSHTA";
  startDate: string | null;
  endDate: string | null;
  pickupTime: string | null;
  returnTime: string | null;
};

type CartState = { items: CartItem[]; period: CartPeriod };
const EMPTY: CartState = { items: [], period: { method: "PICKUP", startDate: null, endDate: null, pickupTime: null, returnTime: null } };
const STORAGE_KEY = "cart:v1";

type CartApi = CartState & {
  ready: boolean;
  count: number;
  add(item: Omit<CartItem, "quantity">, quantity?: number): void;
  setQuantity(variantId: string, mode: CartMode, quantity: number): void;
  /** Rental alternatives: another size instead of an unavailable one. */
  replaceVariant(fromVariantId: string, to: Omit<CartItem, "quantity">): void;
  remove(variantId: string, mode: CartMode): void;
  /** «Купити замість оренди» / «Орендувати замість купівлі» (owner 02.12.2026, D-091): same size and quantity. */
  switchMode(variantId: string, from: CartMode): void;
  setPeriod(patch: Partial<CartPeriod>): void;
  clear(): void;
};

const CartContext = createContext<CartApi | null>(null);

/** Client-side cart (per device). Everything is re-validated on the server at booking time. */
export function CartProvider({ children }: { children: React.ReactNode }) {
  const [state, setState] = useState<CartState>(EMPTY);
  const [ready, setReady] = useState(false);

  useEffect(() => {
    try {
      const saved = localStorage.getItem(STORAGE_KEY);
      if (saved) {
        const parsed = JSON.parse(saved) as CartState;
        // Carts saved before purchases existed hold rentals only (D-066).
        const items = (parsed.items ?? []).map((i) => ({ ...i, mode: i.mode ?? "RENT", salePrice: i.salePrice ?? null }));
        // eslint-disable-next-line react-hooks/set-state-in-effect -- one-time hydration from storage
        setState({ ...EMPTY, ...parsed, items });
      }
    } catch {
      /* storage unavailable: start empty */
    }
    setReady(true);
  }, []);

  useEffect(() => {
    if (!ready) return;
    try {
      localStorage.setItem(STORAGE_KEY, JSON.stringify(state));
    } catch {
      /* ignore */
    }
  }, [state, ready]);

  const add = useCallback((item: Omit<CartItem, "quantity">, quantity = 1) => {
    setState((s) => {
      const existing = s.items.find((i) => same(i, item.variantId, item.mode));
      const items = existing
        ? s.items.map((i) => (same(i, item.variantId, item.mode) ? { ...i, quantity: Math.min(20, i.quantity + quantity) } : i))
        : [...s.items, { ...item, quantity }];
      return { ...s, items };
    });
  }, []);
  const setQuantity = useCallback((variantId: string, mode: CartMode, quantity: number) => {
    setState((s) => ({
      ...s,
      items: quantity <= 0
        ? s.items.filter((i) => !same(i, variantId, mode))
        : s.items.map((i) => (same(i, variantId, mode) ? { ...i, quantity: Math.min(20, quantity) } : i)),
    }));
  }, []);
  const replaceVariant = useCallback((fromVariantId: string, to: Omit<CartItem, "quantity">) => {
    setState((s) => ({
      ...s,
      items: s.items.map((i) => (same(i, fromVariantId, "RENT") ? { ...to, mode: "RENT", quantity: i.quantity } : i)),
    }));
  }, []);
  const remove = useCallback(
    (variantId: string, mode: CartMode) => setState((s) => ({ ...s, items: s.items.filter((i) => !same(i, variantId, mode)) })),
    [],
  );
  const switchMode = useCallback((variantId: string, from: CartMode) => {
    const to: CartMode = from === "RENT" ? "BUY" : "RENT";
    setState((s) => {
      const moving = s.items.find((i) => same(i, variantId, from));
      if (!moving) return s;
      const rest = s.items.filter((i) => !same(i, variantId, from));
      const there = rest.find((i) => same(i, variantId, to));
      const items = there
        ? rest.map((i) => (same(i, variantId, to) ? { ...i, quantity: Math.min(20, i.quantity + moving.quantity) } : i))
        : s.items.map((i) => (same(i, variantId, from) ? { ...i, mode: to } : i));
      return { ...s, items };
    });
  }, []);
  const setPeriod = useCallback((patch: Partial<CartPeriod>) => setState((s) => ({ ...s, period: { ...s.period, ...patch } })), []);
  const clear = useCallback(() => setState(EMPTY), []);

  const value = useMemo<CartApi>(
    () => ({ ...state, ready, count: state.items.reduce((n, i) => n + i.quantity, 0), add, setQuantity, replaceVariant, remove, switchMode, setPeriod, clear }),
    [state, ready, add, setQuantity, replaceVariant, remove, switchMode, setPeriod, clear],
  );
  return <CartContext.Provider value={value}>{children}</CartContext.Provider>;
}

export function useCart(): CartApi {
  const ctx = useContext(CartContext);
  if (!ctx) throw new Error("useCart outside CartProvider");
  return ctx;
}

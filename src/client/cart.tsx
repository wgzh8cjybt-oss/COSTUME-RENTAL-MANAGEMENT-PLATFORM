"use client";

import { createContext, useCallback, useContext, useEffect, useMemo, useState } from "react";

export type CartItem = {
  variantId: string;
  productId: string;
  slug: string;
  name: unknown;
  sizeLabel: string;
  dayPrice: number;
  deposit: number;
  quantity: number;
  isAccessory: boolean;
};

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
  setQuantity(variantId: string, quantity: number): void;
  replaceVariant(fromVariantId: string, to: Omit<CartItem, "quantity">): void;
  remove(variantId: string): void;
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
      // eslint-disable-next-line react-hooks/set-state-in-effect -- one-time hydration from storage
      if (saved) setState({ ...EMPTY, ...(JSON.parse(saved) as CartState) });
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
      const existing = s.items.find((i) => i.variantId === item.variantId);
      const items = existing
        ? s.items.map((i) => (i.variantId === item.variantId ? { ...i, quantity: Math.min(20, i.quantity + quantity) } : i))
        : [...s.items, { ...item, quantity }];
      return { ...s, items };
    });
  }, []);
  const setQuantity = useCallback((variantId: string, quantity: number) => {
    setState((s) => ({
      ...s,
      items: quantity <= 0 ? s.items.filter((i) => i.variantId !== variantId) : s.items.map((i) => (i.variantId === variantId ? { ...i, quantity: Math.min(20, quantity) } : i)),
    }));
  }, []);
  const replaceVariant = useCallback((fromVariantId: string, to: Omit<CartItem, "quantity">) => {
    setState((s) => ({
      ...s,
      items: s.items.map((i) => (i.variantId === fromVariantId ? { ...to, quantity: i.quantity } : i)),
    }));
  }, []);
  const remove = useCallback((variantId: string) => setState((s) => ({ ...s, items: s.items.filter((i) => i.variantId !== variantId) })), []);
  const setPeriod = useCallback((patch: Partial<CartPeriod>) => setState((s) => ({ ...s, period: { ...s.period, ...patch } })), []);
  const clear = useCallback(() => setState(EMPTY), []);

  const value = useMemo<CartApi>(
    () => ({ ...state, ready, count: state.items.reduce((n, i) => n + i.quantity, 0), add, setQuantity, replaceVariant, remove, setPeriod, clear }),
    [state, ready, add, setQuantity, replaceVariant, remove, setPeriod, clear],
  );
  return <CartContext.Provider value={value}>{children}</CartContext.Provider>;
}

export function useCart(): CartApi {
  const ctx = useContext(CartContext);
  if (!ctx) throw new Error("useCart outside CartProvider");
  return ctx;
}

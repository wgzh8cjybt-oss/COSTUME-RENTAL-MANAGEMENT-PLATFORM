import type { Prisma } from "@/generated/prisma/client";
import { getPrisma } from "@/server/db/client";

/** Multi-step dialog state of the admin bot (one per chat, expires after 30 minutes). */
/** Prices of an order being changed in the bot (D-061): current amounts, kopecks. */
type PriceDraft = { bookingId: string; days: number; rent: number; deposit: number; total: number };

export type AdminState =
  | { step: "login" }
  | { step: "password"; login: string }
  | { step: "search" }
  | { step: "amount"; op: "pay" | "dep" | "depr" | "depw"; bookingId: string; opId: string; suggested: number }
  | { step: "method"; op: "pay" | "dep" | "depr"; bookingId: string; opId: string; amount: number }
  | { step: "withholdReason"; bookingId: string; opId: string; amount: number }
  | { step: "confirmWithhold"; bookingId: string; opId: string; amount: number; reason: string }
  | { step: "cancelReason"; bookingId: string }
  | { step: "confirmCancel"; bookingId: string; reason: string }
  | { step: "ttnDirection"; bookingId: string }
  | { step: "ttn"; bookingId: string; direction: "OUTBOUND" | "RETURN" }
  | { step: "dates"; bookingId: string; pickup: boolean }
  | { step: "address"; bookingId: string }
  | { step: "reassignSlot"; bookingId: string; slotIds: string[] }
  | { step: "reassignUnit"; bookingId: string; slotId: string; unitIds: string[] }
  | { step: "items"; bookingId: string; draft: Array<{ variantId: string; label: string; qty: number }> }
  | { step: "itemsSku"; bookingId: string; draft: Array<{ variantId: string; label: string; qty: number }> }
  | { step: "itemsVariant"; bookingId: string; draft: Array<{ variantId: string; label: string; qty: number }>; options: Array<{ variantId: string; label: string }> }
  | { step: "inspectUnit"; bookingId: string; unitIds: string[] }
  | { step: "inspect"; bookingId: string; unitId: string; inflatable: boolean; answers: Record<string, boolean | string> }
  | { step: "inspectDamage"; bookingId: string; unitId: string; inflatable: boolean; answers: Record<string, boolean | string> }
  | { step: "inspectReady"; bookingId: string; unitId: string; inflatable: boolean; answers: Record<string, boolean | string>; outcome: "CLEANING" | "REPAIR" }
  | { step: "supportReply"; supportMessageId: string }
  | { step: "settingValue"; field: string }
  | { step: "staffName" }
  | { step: "staffRole"; name: string }
  | { step: "photoSku" }
  | { step: "photos"; productId: string; count: number }
  | ({ step: "pricesWhat" } & PriceDraft)
  | ({ step: "pricesAmount"; field: "day" | "rent" | "dep" } & PriceDraft)
  | ({ step: "pricesReason"; newRent: number; newDeposit: number } & PriceDraft)
  | ({ step: "confirmPrices"; newRent: number; newDeposit: number; reason: string } & PriceDraft);

const BOT = "admin";
const TTL_MS = 30 * 60_000;

export async function getState(chatId: number): Promise<AdminState | null> {
  const row = await getPrisma().botConversation.findUnique({ where: { bot_chatId: { bot: BOT, chatId: BigInt(chatId) } } });
  if (!row || row.expiresAt < new Date()) return null;
  return row.state as unknown as AdminState;
}

export async function setState(chatId: number, state: AdminState): Promise<void> {
  const data = { state: state as unknown as Prisma.InputJsonValue, expiresAt: new Date(Date.now() + TTL_MS) };
  await getPrisma().botConversation.upsert({
    where: { bot_chatId: { bot: BOT, chatId: BigInt(chatId) } },
    create: { bot: BOT, chatId: BigInt(chatId), ...data },
    update: data,
  });
}

export async function clearState(chatId: number): Promise<void> {
  await getPrisma().botConversation.deleteMany({ where: { bot: BOT, chatId: BigInt(chatId) } });
}

import type { Notification, StaffUser } from "@/generated/prisma/client";
import type { Actor } from "@/server/auth/actor";
import type { Db } from "@/server/db/tx";
import { escapeHtml, type ReplyMarkup } from "@/server/integrations/telegram/bot-api";
import { getAdminBooking } from "@/server/services/admin-queries";
import { cardButtons, renderCard } from "./card";

export function staffActor(s: Pick<StaffUser, "id" | "role" | "permissions">): Actor {
  return { type: "STAFF", staffId: s.id, role: s.role, permissions: s.permissions };
}

const openButton = (bookingId: string): ReplyMarkup => ({ inline_keyboard: [[{ text: "Відкрити бронювання", callback_data: `bk:${bookingId}` }]] });

/** Staff notification text + buttons; buttons depend on the recipient's permissions. */
export async function renderAdminNotification(
  _db: Db,
  n: Notification & { staffUser: StaffUser | null },
): Promise<{ text: string; replyMarkup?: ReplyMarkup } | null> {
  if (!n.staffUser) return null;
  const actor = staffActor(n.staffUser);
  const p = (n.payload ?? {}) as Record<string, unknown>;
  const str = (v: unknown) => escapeHtml(typeof v === "string" ? v : "");
  switch (n.templateKey) {
    case "admin.new_booking": {
      if (!n.bookingId) return null;
      const data = await getAdminBooking(actor, n.bookingId);
      if (!data) return null;
      return { text: `🆕 <b>Нове бронювання</b>\n\n${renderCard(data)}`, replyMarkup: cardButtons(data, actor) };
    }
    case "admin.booking_cancelled":
      return { text: `❌ Бронювання <b>${str(p.number)}</b> скасовано.\nПричина: ${str(p.reason) || "—"}`, replyMarkup: n.bookingId ? openButton(n.bookingId) : undefined };
    case "admin.unit_conflict":
      return {
        text: `⚠️ <b>${str(p.number)}</b>: закріплений екземпляр став недоступним (${str(p.reason)}), а вільної заміни немає. Переназначте екземпляр або змініть бронювання.`,
        replyMarkup: n.bookingId ? openButton(n.bookingId) : undefined,
      };
    case "admin.support_message": {
      const who = [str(p.name), p.username ? `@${str(p.username)}` : ""].filter(Boolean).join(" ");
      return {
        text: `💬 <b>Повідомлення від клієнта</b>${who ? ` ${who}` : ""}:\n\n${str(p.text)}`,
        replyMarkup: typeof p.supportMessageId === "string"
          ? { inline_keyboard: [[{ text: "✍️ Відповісти", callback_data: `sr:${p.supportMessageId}` }]] }
          : undefined,
      };
    }
    default:
      return null;
  }
}

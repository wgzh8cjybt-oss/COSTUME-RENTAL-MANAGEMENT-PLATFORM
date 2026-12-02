import type { Notification, StaffUser } from "@/generated/prisma/client";
import type { Actor } from "@/server/auth/actor";
import type { Db } from "@/server/db/tx";
import { escapeHtml, type ReplyMarkup } from "@/server/integrations/telegram/bot-api";
import { getAdminBooking } from "@/server/services/admin-queries";
import { formatUAH } from "@/lib/money";
import { handoverProblemText, type HandoverProblem } from "@/i18n/handover-problems";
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
    case "admin.new_sale": {
      if (!n.bookingId) return null;
      const data = await getAdminBooking(actor, n.bookingId);
      if (!data) return null;
      return { text: `🛍 <b>Нове замовлення на купівлю</b>\n\n${renderCard(data)}`, replyMarkup: cardButtons(data, actor) };
    }
    case "admin.online_payment": {
      const amount = typeof p.amount === "number" ? formatUAH(p.amount) : "";
      const split = typeof p.depositPart === "number" && p.depositPart > 0
        ? ` (оренда ${formatUAH(Number(p.rentPart ?? 0))}, у завдаток ${formatUAH(p.depositPart)})`
        : "";
      const what = p.purpose === "PREPAYMENT" ? "передоплата" : "оплата";
      return {
        text: `💳 <b>Оплата карткою</b> за <b>${str(p.number)}</b>: ${amount} — ${what}${split}.\nЗаписано в облік автоматично.`,
        replyMarkup: n.bookingId ? openButton(n.bookingId) : undefined,
      };
    }
    case "admin.booking_cancelled":
      return {
        text: `❌ ${p.kind === "SALE" ? "Замовлення на купівлю" : "Бронювання"} <b>${str(p.number)}</b> скасовано.\nПричина: ${str(p.reason) || "—"}`,
        replyMarkup: n.bookingId ? openButton(n.bookingId) : undefined,
      };
    case "admin.deposit_decision": {
      // The return check is done (D-096): return the deposit if all is fine, keep it for damage.
      const reasons = (Array.isArray(p.reasons) ? p.reasons : []).filter((r): r is string => typeof r === "string");
      const amount = typeof p.amount === "number" ? formatUAH(p.amount) : "";
      return {
        text: p.damaged
          ? [
              `⚠️ <b>${str(p.number)}</b>: костюм перевірено — є пошкодження:`,
              ...reasons.map((r) => `• ${escapeHtml(r)}`),
              "",
              `Завдаток ${amount} не повертається — утримайте його в замовленні («✋ Утримати»). Клієнт отримає суму й причину.`,
            ].join("\n")
          : `✅ <b>${str(p.number)}</b>: костюм перевірено — все гаразд.\nПоверніть клієнту завдаток ${amount} («💸 Повернути завдаток»).`,
        replyMarkup: n.bookingId ? openButton(n.bookingId) : undefined,
      };
    }
    case "admin.control_failed": {
      // A hand-over / shipment check did not match (D-092): the owner sees what and who.
      const problems = (Array.isArray(p.problems) ? p.problems : []) as HandoverProblem[];
      const shipment = p.kind === "SHIPMENT";
      return {
        text: [
          `⚠️ <b>Перевірка ${shipment ? "відправки" : "видачі"} не пройшла</b> · <b>${str(p.number)}</b>`,
          `Працівник: ${str(p.staff) || "—"}`,
          ...problems.map((x) => `• ${escapeHtml(handoverProblemText(x))}`),
          "",
          `${shipment ? "Посилку не відправлено" : "Костюм не видано"} — система зупинила. Перевірте, будь ласка.`,
        ].join("\n"),
        replyMarkup: n.bookingId ? openButton(n.bookingId) : undefined,
      };
    }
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
    case "admin.group_status": {
      // Client bot added to / promoted in / removed from a Telegram group (stage 6C).
      const title = str(p.title) || "без назви";
      const status = typeof p.status === "string" ? p.status : "";
      if (status === "administrator") {
        return { text: `👥 Клієнтський бот — адміністратор у групі «${title}» ✅
Нові учасники отримають привітання з кнопкою в бот.` };
      }
      if (status === "member" || status === "restricted") {
        return { text: `👥 Клієнтського бота додано в групу «${title}».
Зробіть його <b>адміністратором</b>, щоб він бачив усіх нових учасників.` };
      }
      return { text: `👥 Клієнтського бота видалено з групи «${title}».` };
    }
    default:
      return null;
  }
}

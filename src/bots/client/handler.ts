import type { Customer, Locale } from "@/generated/prisma/client";
import { dbDateToLocal, formatDate, formatDateTime } from "@/lib/dates";
import { translate, type MessageKey } from "@/i18n/dictionaries";
import type { Tx } from "@/server/db/tx";
import { localeFromTelegram } from "@/server/auth/customer-session";
import {
  escapeHtml,
  TelegramApiError,
  type InlineButton,
  type ReplyMarkup,
  type TelegramBotApi,
  type TelegramUpdate,
  type TelegramUser,
} from "@/server/integrations/telegram/bot-api";
import { processInboundOnce } from "@/server/services/inbound-events";
import { notifyStaff, Template } from "@/server/services/notifications";
import { getSettings } from "@/server/services/settings";
import { fill } from "./messages";
import { botText, miniAppUrl } from "./render";

/**
 * Client bot (stage 6A). DB effects run inside the inbound-event transaction (exactly once per
 * update_id); replies are returned and sent after commit, so a retried webhook never duplicates
 * data. Only private chats are served.
 */
export type Outgoing =
  | { kind: "message"; chatId: number; text: string; replyMarkup?: ReplyMarkup }
  | { kind: "answerCallback"; callbackId: string };

async function upsertCustomer(tx: Tx, user: TelegramUser): Promise<Customer> {
  const telegramId = BigInt(user.id);
  return tx.customer.upsert({
    where: { telegramId },
    create: {
      telegramId, firstName: user.first_name ?? null, lastName: user.last_name ?? null, username: user.username ?? null,
      locale: localeFromTelegram(user.language_code),
    },
    // Writing to the bot means messages can be delivered again.
    update: { firstName: user.first_name ?? null, lastName: user.last_name ?? null, username: user.username ?? null, botBlockedAt: null },
  });
}

async function mainMenu(tx: Tx, locale: Locale): Promise<ReplyMarkup> {
  const rows: InlineButton[][] = [];
  const catalog = miniAppUrl("/");
  if (catalog) rows.push([{ text: await botText(tx, "btnCatalog", locale), web_app: { url: catalog } }]);
  rows.push([
    { text: await botText(tx, "btnRentals", locale), callback_data: "rentals" },
    { text: await botText(tx, "btnSupport", locale), callback_data: "support" },
  ]);
  const terms = miniAppUrl("/terms");
  if (terms) rows.push([{ text: await botText(tx, "btnTerms", locale), web_app: { url: terms } }]);
  return { inline_keyboard: rows };
}

async function greeting(tx: Tx, chatId: number, locale: Locale): Promise<Outgoing> {
  const settings = await getSettings(tx);
  let text = fill(await botText(tx, "greeting", locale), { brand: escapeHtml(settings.brand.name) });
  if (!miniAppUrl("/")) text += `\n\n${await botText(tx, "catalogSoon", locale)}`;
  return { kind: "message", chatId, text, replyMarkup: await mainMenu(tx, locale) };
}

async function rentals(tx: Tx, chatId: number, customer: Customer): Promise<Outgoing> {
  const locale = customer.locale;
  const bookings = await tx.booking.findMany({
    where: { customerId: customer.id, status: { notIn: ["COMPLETED", "CANCELLED"] } },
    orderBy: { startDate: "asc" },
    take: 10,
  });
  if (bookings.length === 0) return { kind: "message", chatId, text: await botText(tx, "rentalsEmpty", locale), replyMarkup: await mainMenu(tx, locale) };
  const lines = bookings.map((b) => {
    const period = b.pickupAt && b.returnAt
      ? `${formatDateTime(b.pickupAt)} – ${formatDateTime(b.returnAt)}`
      : `${formatDate(dbDateToLocal(b.startDate))} – ${formatDate(dbDateToLocal(b.endDate))}`;
    const status = translate(locale, `status.${b.status}` as MessageKey);
    const payment = translate(locale, `payment.${b.paymentStatus}` as MessageKey);
    return `<b>${escapeHtml(b.number)}</b> · ${period}\n${status} · ${payment}`;
  });
  const buttons: InlineButton[][] = [];
  for (const b of bookings) {
    const url = miniAppUrl(`/rentals/${b.id}`);
    if (url) buttons.push([{ text: `${await botText(tx, "btnDetails", locale)} ${b.number}`, web_app: { url } }]);
  }
  return {
    kind: "message",
    chatId,
    text: `${await botText(tx, "rentalsTitle", locale)}\n\n${lines.join("\n\n")}`,
    replyMarkup: buttons.length ? { inline_keyboard: buttons } : undefined,
  };
}

async function supportMessage(tx: Tx, chatId: number, customer: Customer, text: string, messageId: number): Promise<Outgoing> {
  const message = await tx.supportMessage.create({
    data: { customerId: customer.id, direction: "IN", text: text.slice(0, 4000), telegramMessageId: BigInt(messageId) },
  });
  // Delivered to staff by the admin bot (stage 5); staff replies come back through this bot.
  await notifyStaff(tx, {
    template: Template.ADMIN_SUPPORT_MESSAGE,
    eventKey: message.id,
    payload: {
      supportMessageId: message.id, customerId: customer.id, text: message.text,
      name: [customer.firstName, customer.lastName].filter(Boolean).join(" "), username: customer.username,
    },
  });
  return { kind: "message", chatId, text: await botText(tx, "supportReceived", customer.locale) };
}

export async function handleClientUpdate(tx: Tx, update: TelegramUpdate): Promise<Outgoing[]> {
  const cb = update.callback_query;
  if (cb) {
    const chatId = cb.message?.chat.id;
    if (!chatId || cb.message?.chat.type !== "private" || cb.from.is_bot) return [{ kind: "answerCallback", callbackId: cb.id }];
    const customer = await upsertCustomer(tx, cb.from);
    const out: Outgoing[] = [{ kind: "answerCallback", callbackId: cb.id }];
    if (cb.data === "rentals") out.push(await rentals(tx, chatId, customer));
    else if (cb.data === "support") out.push({ kind: "message", chatId, text: await botText(tx, "supportPrompt", customer.locale) });
    else out.push(await greeting(tx, chatId, customer.locale));
    return out;
  }

  const msg = update.message;
  if (!msg || msg.chat.type !== "private" || !msg.from || msg.from.is_bot) return [];
  const customer = await upsertCustomer(tx, msg.from);
  const chatId = msg.chat.id;
  const text = msg.text?.trim();
  if (!text) return [{ kind: "message", chatId, text: await botText(tx, "textOnly", customer.locale) }];
  if (text.startsWith("/")) {
    const command = text.split(/\s+/)[0]!.split("@")[0]!.toLowerCase();
    if (command === "/rentals") return [await rentals(tx, chatId, customer)];
    if (command === "/help" || command === "/support") return [{ kind: "message", chatId, text: await botText(tx, "supportPrompt", customer.locale) }];
    return [await greeting(tx, chatId, customer.locale)]; // /start and anything else
  }
  return [await supportMessage(tx, chatId, customer, text, msg.message_id)];
}

/** Webhook / polling entry point: dedupe by update_id, run DB effects, then send replies. */
export async function processClientUpdate(update: TelegramUpdate, api: TelegramBotApi): Promise<{ duplicate: boolean; sent: number }> {
  const res = await processInboundOnce("telegram:client", String(update.update_id), (tx) => handleClientUpdate(tx, update));
  if (res.duplicate) return { duplicate: true, sent: 0 };
  let sent = 0;
  for (const o of res.result) {
    try {
      if (o.kind === "answerCallback") await api.answerCallbackQuery(o.callbackId);
      else await api.sendMessage(o.chatId, o.text, o.replyMarkup ? { reply_markup: o.replyMarkup } : {});
      sent++;
    } catch (error) {
      // A reply that could not be delivered is not retried (the user can repeat the action).
      console.error("client bot reply failed", error instanceof TelegramApiError ? error.message : error);
    }
  }
  return { duplicate: false, sent };
}

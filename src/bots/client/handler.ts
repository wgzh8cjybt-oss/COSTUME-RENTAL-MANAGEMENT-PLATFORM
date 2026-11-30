import type { Customer } from "@/generated/prisma/client";
import { dbDateToLocal, formatDate, formatDateTime } from "@/lib/dates";
import { translate, type MessageKey } from "@/i18n/dictionaries";
import { getPrisma } from "@/server/db/client";
import type { Tx } from "@/server/db/tx";
import { localeFromTelegram } from "@/server/auth/customer-session";
import {
  escapeHtml,
  TelegramApiError,
  type InlineButton,
  type TelegramBotApi,
  type TelegramUpdate,
  type TelegramUser,
} from "@/server/integrations/telegram/bot-api";
import { DELETE_CLIENT_MESSAGE_JOB } from "@/server/jobs/handlers";
import { processInboundOnce } from "@/server/services/inbound-events";
import { notifyStaff, Template } from "@/server/services/notifications";
import { getSettings } from "@/server/services/settings";
import {
  answerQuestionnaire,
  askDelete,
  changeSubscription,
  clearDraft,
  deleteData,
  finishQuestionnaire,
  getDraft,
  handleBotStatus,
  handleMemberChange,
  isGroupChat,
  memberJoined,
  memberLeft,
  profileInvite,
  saveSharedPhone,
  showProfile,
  startQuestionnaire,
} from "./community";
import { fill } from "./messages";
import { botText, mainMenu, miniAppUrl } from "./render";
import type { Outgoing } from "./types";

export type { Outgoing } from "./types";

/**
 * Client bot (stage 6A, group + questionnaire — stage 6C). DB effects run inside the inbound-event
 * transaction (exactly once per update_id); replies are returned and sent after commit, so a retried
 * webhook never duplicates data. Conversations are private chats only; in groups the bot only follows
 * membership and greets newcomers — it never answers group messages.
 */
async function upsertCustomer(tx: Tx, user: TelegramUser): Promise<Customer> {
  const telegramId = BigInt(user.id);
  return tx.customer.upsert({
    where: { telegramId },
    create: {
      telegramId, firstName: user.first_name ?? null, lastName: user.last_name ?? null, username: user.username ?? null,
      locale: localeFromTelegram(user.language_code),
    },
    // Writing to the bot means messages can be delivered again. Telegram profile names are mirrored;
    // the questionnaire answers live in profileFirstName / profileLastName and are not overwritten.
    update: { firstName: user.first_name ?? null, lastName: user.last_name ?? null, username: user.username ?? null, botBlockedAt: null },
  });
}

async function greeting(tx: Tx, chatId: number, customer: Customer): Promise<Outgoing> {
  const settings = await getSettings(tx);
  let text = fill(await botText(tx, "greeting", customer.locale), { brand: escapeHtml(settings.brand.name) });
  if (!miniAppUrl("/")) text += `\n\n${await botText(tx, "catalogSoon", customer.locale)}`;
  return { kind: "message", chatId, text, replyMarkup: await mainMenu(tx, customer.locale) };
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
      name: [customer.profileFirstName ?? customer.firstName, customer.profileLastName ?? customer.lastName].filter(Boolean).join(" "),
      username: customer.username,
    },
  });
  return { kind: "message", chatId, text: await botText(tx, "supportReceived", customer.locale) };
}

async function handleCallback(tx: Tx, cb: NonNullable<TelegramUpdate["callback_query"]>): Promise<Outgoing[]> {
  const chatId = cb.message?.chat.id;
  if (!chatId || cb.message?.chat.type !== "private" || cb.from.is_bot) return [{ kind: "answerCallback", callbackId: cb.id }];
  const customer = await upsertCustomer(tx, cb.from);
  const out: Outgoing[] = [{ kind: "answerCallback", callbackId: cb.id }];
  const draft = await getDraft(tx, chatId);
  switch (cb.data) {
    case "rentals":
      return [...out, await rentals(tx, chatId, customer)];
    case "support":
      return [...out, { kind: "message", chatId, text: await botText(tx, "supportPrompt", customer.locale) }];
    case "profile":
      return [...out, ...(await showProfile(tx, chatId, customer))];
    case "pf:start":
      return [...out, ...(await startQuestionnaire(tx, chatId, customer))];
    case "pf:later":
      await clearDraft(tx, chatId);
      return [...out, { kind: "message", chatId, text: await botText(tx, "profileLater", customer.locale) }];
    case "pf:first":
    case "pf:last": {
      // «Use the name from your Telegram profile» buttons.
      const step = cb.data === "pf:first" ? "firstName" : "lastName";
      if (draft?.step !== step) return out;
      const value = step === "firstName" ? (customer.profileFirstName ?? customer.firstName) : (customer.profileLastName ?? customer.lastName);
      return [...out, ...(await answerQuestionnaire(tx, chatId, customer, draft, { text: value ?? "", fromId: cb.from.id }))];
    }
    case "mk:yes":
    case "mk:no":
      return [...out, ...(await finishQuestionnaire(tx, chatId, customer, cb.data === "mk:yes"))];
    case "sub":
      return [...out, ...(await changeSubscription(tx, chatId, customer, true, "profile"))];
    case "pf:unsub":
      return [...out, ...(await changeSubscription(tx, chatId, customer, false, "profile"))];
    case "unsub": // the button under every broadcast
      return [...out, ...(await changeSubscription(tx, chatId, customer, false, "broadcast_button"))];
    case "del":
      return [...out, ...(await askDelete(tx, chatId, customer.locale))];
    case "del:yes":
      return [...out, ...(await deleteData(tx, chatId, customer))];
    case "del:no":
      return out;
    default:
      return [...out, await greeting(tx, chatId, customer)];
  }
}

async function handleCommand(tx: Tx, chatId: number, customer: Customer, text: string): Promise<Outgoing[]> {
  const [head, payload] = text.split(/\s+/);
  const command = head!.split("@")[0]!.toLowerCase();
  // Any command ends an unfinished questionnaire (/profile starts it again).
  await clearDraft(tx, chatId);
  switch (command) {
    case "/rentals":
      return [await rentals(tx, chatId, customer)];
    case "/help":
    case "/support":
      return [{ kind: "message", chatId, text: await botText(tx, "supportPrompt", customer.locale) }];
    case "/profile":
      return showProfile(tx, chatId, customer);
    case "/unsubscribe":
      return changeSubscription(tx, chatId, customer, false, "command");
    case "/cancel":
      return [{ kind: "message", chatId, text: await botText(tx, "profileLater", customer.locale), replyMarkup: { remove_keyboard: true } }];
    default: {
      // /start (and anything unknown): greeting; people without a questionnaire are invited to fill it in.
      // Coming from the group (/start g) the questionnaire starts right away.
      const out = [await greeting(tx, chatId, customer)];
      if (!customer.profileCompletedAt) {
        out.push(...(command === "/start" && payload === "g"
          ? await startQuestionnaire(tx, chatId, customer)
          : [await profileInvite(tx, chatId, customer.locale)]));
      }
      return out;
    }
  }
}

export async function handleClientUpdate(tx: Tx, update: TelegramUpdate): Promise<Outgoing[]> {
  if (update.my_chat_member) return handleBotStatus(tx, update.my_chat_member);
  if (update.chat_member) return handleMemberChange(tx, update.chat_member);
  if (update.callback_query) return handleCallback(tx, update.callback_query);

  const msg = update.message;
  if (!msg) return [];
  if (isGroupChat(msg.chat)) {
    // Service messages work even when the bot is not an administrator (no chat_member updates then).
    const out: Outgoing[] = [];
    for (const u of msg.new_chat_members ?? []) if (!u.is_bot) out.push(...(await memberJoined(tx, msg.chat, u, "member")));
    if (msg.left_chat_member && !msg.left_chat_member.is_bot) await memberLeft(tx, msg.chat, msg.left_chat_member, "left");
    return out;
  }
  if (msg.chat.type !== "private" || !msg.from || msg.from.is_bot) return [];
  const customer = await upsertCustomer(tx, msg.from);
  const chatId = msg.chat.id;
  const draft = await getDraft(tx, chatId);
  if (msg.contact) {
    if (draft?.step === "phone") return answerQuestionnaire(tx, chatId, customer, draft, { contact: msg.contact, fromId: msg.from.id });
    return saveSharedPhone(tx, chatId, customer, msg.contact, msg.from.id);
  }
  const text = msg.text?.trim();
  if (!text) return [{ kind: "message", chatId, text: await botText(tx, "textOnly", customer.locale) }];
  if (text.startsWith("/")) return handleCommand(tx, chatId, customer, text);
  if (draft) return answerQuestionnaire(tx, chatId, customer, draft, { text, fromId: msg.from.id });
  return [await supportMessage(tx, chatId, customer, text, msg.message_id)];
}

async function sendOne(api: TelegramBotApi, o: Outgoing): Promise<void> {
  if (o.kind === "answerCallback") {
    await api.answerCallbackQuery(o.callbackId, o.text);
    return;
  }
  if (o.kind === "message") {
    await api.sendMessage(o.chatId, o.text, o.replyMarkup ? { reply_markup: o.replyMarkup } : {});
    return;
  }
  // Group greeting: deep link into the bot (/start g starts the questionnaire), deleted later.
  const username = await api.getUsername();
  const sent = await api.sendMessage(o.chatId, o.text, {
    reply_markup: { inline_keyboard: [[{ text: o.buttonText, url: `https://t.me/${username}?start=g` }]] },
    disable_notification: true,
  });
  if (o.deleteAfterMinutes > 0) {
    await getPrisma().job.create({
      data: {
        type: DELETE_CLIENT_MESSAGE_JOB,
        payload: { chatId: String(o.chatId), messageId: sent.message_id },
        runAt: new Date(Date.now() + o.deleteAfterMinutes * 60_000),
        maxAttempts: 3,
      },
    });
  }
}

/** Webhook / polling entry point: dedupe by update_id, run DB effects, then send replies. */
export async function processClientUpdate(update: TelegramUpdate, api: TelegramBotApi): Promise<{ duplicate: boolean; sent: number }> {
  const res = await processInboundOnce("telegram:client", String(update.update_id), (tx) => handleClientUpdate(tx, update));
  if (res.duplicate) return { duplicate: true, sent: 0 };
  let sent = 0;
  for (const o of res.result) {
    try {
      await sendOne(api, o);
      sent++;
    } catch (error) {
      // A reply that could not be delivered is not retried (the user can repeat the action).
      console.error("client bot reply failed", error instanceof TelegramApiError ? error.message : error);
    }
  }
  return { duplicate: false, sent };
}

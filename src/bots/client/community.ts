import type { Customer, Locale } from "@/generated/prisma/client";
import { normalizeUaPhone } from "@/lib/phone";
import { localeFromTelegram } from "@/server/auth/customer-session";
import type { Tx } from "@/server/db/tx";
import {
  escapeHtml,
  type AnyReplyMarkup,
  type ChatMember,
  type ChatMemberUpdated,
  type ReplyMarkup,
  type TelegramChat,
  type TelegramUser,
} from "@/server/integrations/telegram/bot-api";
import { anonymizeCustomer, saveProfile, setMarketingConsent } from "@/server/services/customers";
import { notifyStaff, Template } from "@/server/services/notifications";
import { getSettings } from "@/server/services/settings";
import { fill } from "./messages";
import { botText, mainMenu } from "./render";
import type { Outgoing } from "./types";

/**
 * Client bot community features (stage 6C, D-058):
 * - groups: the bot's own status (my_chat_member), members joining / leaving (chat_member or the
 *   service messages), a greeting with a button into the bot;
 * - private chat: a 3-step questionnaire (name, surname, phone) + consent to news and promotions,
 *   profile, unsubscribe, erasure of personal data on request.
 * Everything runs inside the update's transaction (exactly once per update_id).
 */

// ───────────────────────────── Groups ─────────────────────────────

const GROUP_TYPES = new Set(["group", "supergroup"]);
const MEMBER_STATUSES = new Set(["member", "administrator", "creator"]);

export const isGroupChat = (chat: TelegramChat) => GROUP_TYPES.has(chat.type);
const isMember = (m: ChatMember) => MEMBER_STATUSES.has(m.status) || (m.status === "restricted" && m.is_member === true);

/** The bot was added to / promoted in / removed from a group: remember it and tell the staff. */
export async function handleBotStatus(tx: Tx, upd: ChatMemberUpdated): Promise<Outgoing[]> {
  if (!isGroupChat(upd.chat)) return [];
  const chatId = BigInt(upd.chat.id);
  const status = upd.new_chat_member.status;
  const previous = await tx.telegramGroup.findUnique({ where: { chatId } });
  await tx.telegramGroup.upsert({
    where: { chatId },
    create: { chatId, title: upd.chat.title ?? null, botStatus: status },
    update: { title: upd.chat.title ?? previous?.title ?? null, botStatus: status },
  });
  if (previous?.botStatus !== status) {
    await notifyStaff(tx, {
      template: Template.ADMIN_GROUP_STATUS,
      eventKey: `${chatId}:${status}:${upd.date}`,
      payload: { title: upd.chat.title ?? "", status },
    });
  }
  return [];
}

/** chat_member update (the bot is an administrator): someone joined or left. */
export async function handleMemberChange(tx: Tx, upd: ChatMemberUpdated, now = new Date()): Promise<Outgoing[]> {
  if (!isGroupChat(upd.chat)) return [];
  const user = upd.new_chat_member.user;
  if (user.is_bot) return [];
  const was = isMember(upd.old_chat_member);
  const is = isMember(upd.new_chat_member);
  if (!was && is) return memberJoined(tx, upd.chat, user, upd.new_chat_member.status, now);
  if (was && !is) await memberLeft(tx, upd.chat, user, upd.new_chat_member.status, now);
  return [];
}

async function groupCustomer(tx: Tx, user: TelegramUser): Promise<Customer> {
  const telegramId = BigInt(user.id);
  return tx.customer.upsert({
    where: { telegramId },
    create: {
      telegramId, firstName: user.first_name ?? null, lastName: user.last_name ?? null, username: user.username ?? null,
      locale: localeFromTelegram(user.language_code), source: "GROUP",
    },
    update: { firstName: user.first_name ?? null, lastName: user.last_name ?? null, username: user.username ?? null },
  });
}

/**
 * Records the member and returns the greeting. The same join can arrive twice (chat_member and the
 * service message): the second one finds the person already a member and greets nobody.
 */
export async function memberJoined(tx: Tx, chat: TelegramChat, user: TelegramUser, status: string, now = new Date()): Promise<Outgoing[]> {
  const chatId = BigInt(chat.id);
  await tx.telegramGroup.upsert({
    where: { chatId },
    create: { chatId, title: chat.title ?? null, botStatus: "member" },
    update: chat.title ? { title: chat.title } : {},
  });
  const customer = await groupCustomer(tx, user);
  const key = { chatId_customerId: { chatId, customerId: customer.id } };
  const existing = await tx.groupMember.findUnique({ where: key });
  const already = existing !== null && MEMBER_STATUSES.has(existing.status);
  await tx.groupMember.upsert({
    where: key,
    create: { chatId, customerId: customer.id, status, joinedAt: now },
    update: already ? { status } : { status, joinedAt: now, leftAt: null },
  });
  if (already) return [];
  const settings = await getSettings(tx);
  if (!settings.community.welcomeEnabled) return [];
  const locale = customer.locale;
  return [{
    kind: "groupWelcome",
    chatId: chat.id,
    text: fill(await botText(tx, "groupWelcome", locale), {
      name: escapeHtml(user.first_name ?? ""),
      brand: escapeHtml(settings.brand.name),
    }),
    buttonText: await botText(tx, "btnOpenBot", locale),
    deleteAfterMinutes: settings.community.welcomeDeleteMinutes,
  }];
}

export async function memberLeft(tx: Tx, chat: TelegramChat, user: TelegramUser, status: string, now = new Date()): Promise<void> {
  if (!user.id) return;
  const customer = await tx.customer.findUnique({ where: { telegramId: BigInt(user.id) }, select: { id: true } });
  if (!customer) return;
  await tx.groupMember.updateMany({
    where: { chatId: BigInt(chat.id), customerId: customer.id },
    data: { status, leftAt: now },
  });
}

// ───────────────────────────── Questionnaire ─────────────────────────────

const BOT = "client";
const CONVERSATION_TTL_MS = 24 * 60 * 60_000;
type Step = "firstName" | "lastName" | "phone" | "consent";
export type Draft = { step: Step; firstName?: string; lastName?: string };

export async function getDraft(tx: Tx, chatId: number, now = new Date()): Promise<Draft | null> {
  const row = await tx.botConversation.findUnique({ where: { bot_chatId: { bot: BOT, chatId: BigInt(chatId) } } });
  if (!row || row.expiresAt < now) return null;
  return row.state as Draft;
}

async function setDraft(tx: Tx, chatId: number, state: Draft, now: Date) {
  const expiresAt = new Date(now.getTime() + CONVERSATION_TTL_MS);
  await tx.botConversation.upsert({
    where: { bot_chatId: { bot: BOT, chatId: BigInt(chatId) } },
    create: { bot: BOT, chatId: BigInt(chatId), state, expiresAt },
    update: { state, expiresAt },
  });
}

export async function clearDraft(tx: Tx, chatId: number) {
  await tx.botConversation.deleteMany({ where: { bot: BOT, chatId: BigInt(chatId) } });
}

/** Letters (any alphabet), apostrophes, hyphens and spaces; 1–60 characters. */
export function cleanName(value: string | null | undefined): string | null {
  const t = (value ?? "").trim().replace(/\s+/g, " ");
  return t.length >= 1 && t.length <= 60 && /^\p{L}[\p{L}\p{M}'’ʼ\- ]*$/u.test(t) ? t : null;
}

const msg = (chatId: number, text: string, replyMarkup?: AnyReplyMarkup): Outgoing =>
  ({ kind: "message", chatId, text, ...(replyMarkup ? { replyMarkup } : {}) });

async function suggestion(tx: Tx, locale: Locale, value: string | null, data: string): Promise<ReplyMarkup | undefined> {
  const name = cleanName(value);
  if (!name) return undefined;
  return { inline_keyboard: [[{ text: fill(await botText(tx, "btnUseValue", locale), { name: escapeHtml(name) }), callback_data: data }]] };
}

/** «Fill in the questionnaire» / «Later». */
export async function profileInvite(tx: Tx, chatId: number, locale: Locale): Promise<Outgoing> {
  return msg(chatId, await botText(tx, "profileInvite", locale), {
    inline_keyboard: [[
      { text: await botText(tx, "btnFillProfile", locale), callback_data: "pf:start" },
      { text: await botText(tx, "btnLater", locale), callback_data: "pf:later" },
    ]],
  });
}

export async function startQuestionnaire(tx: Tx, chatId: number, customer: Customer, now = new Date()): Promise<Outgoing[]> {
  await setDraft(tx, chatId, { step: "firstName" }, now);
  const locale = customer.locale;
  return [msg(chatId, await botText(tx, "askFirstName", locale), await suggestion(tx, locale, customer.profileFirstName ?? customer.firstName, "pf:first"))];
}

async function askPhone(tx: Tx, chatId: number, locale: Locale, text?: string): Promise<Outgoing> {
  return msg(chatId, text ?? (await botText(tx, "askPhone", locale)), {
    keyboard: [[{ text: await botText(tx, "btnSharePhone", locale), request_contact: true }]],
    resize_keyboard: true,
    one_time_keyboard: true,
  });
}

async function askConsent(tx: Tx, chatId: number, locale: Locale): Promise<Outgoing> {
  const settings = await getSettings(tx);
  return msg(chatId, fill(await botText(tx, "askConsent", locale), { brand: escapeHtml(settings.brand.name) }), {
    inline_keyboard: [[
      { text: await botText(tx, "btnConsentYes", locale), callback_data: "mk:yes" },
      { text: await botText(tx, "btnConsentNo", locale), callback_data: "mk:no" },
    ]],
  });
}

type Answer = { text?: string; contact?: { phone_number: string; user_id?: number }; fromId: number };

/** Next questionnaire step for a text / contact message (or a «use this value» button). */
export async function answerQuestionnaire(tx: Tx, chatId: number, customer: Customer, draft: Draft, answer: Answer, now = new Date()): Promise<Outgoing[]> {
  const locale = customer.locale;
  switch (draft.step) {
    case "firstName": {
      const firstName = cleanName(answer.text);
      if (!firstName) return [msg(chatId, await botText(tx, "badName", locale))];
      await setDraft(tx, chatId, { step: "lastName", firstName }, now);
      return [msg(chatId, await botText(tx, "askLastName", locale), await suggestion(tx, locale, customer.profileLastName ?? customer.lastName, "pf:last"))];
    }
    case "lastName": {
      const lastName = cleanName(answer.text);
      if (!lastName) return [msg(chatId, await botText(tx, "badName", locale))];
      await setDraft(tx, chatId, { ...draft, step: "phone", lastName }, now);
      return [await askPhone(tx, chatId, locale)];
    }
    case "phone": {
      const phone = normalizeUaPhone(answer.contact?.phone_number ?? answer.text ?? "");
      if (!phone) return [await askPhone(tx, chatId, locale, await botText(tx, "badPhone", locale))];
      await saveProfile(tx, customer.id, {
        firstName: draft.firstName!,
        lastName: draft.lastName!,
        phone,
        // Verified only when Telegram says it is the sender's own number.
        phoneVerified: answer.contact?.user_id === answer.fromId,
      }, now);
      await setDraft(tx, chatId, { ...draft, step: "consent" }, now);
      return [msg(chatId, await botText(tx, "phoneSaved", locale), { remove_keyboard: true }), await askConsent(tx, chatId, locale)];
    }
    case "consent":
      return [await askConsent(tx, chatId, locale)];
  }
}

/** Consent answer from the questionnaire (buttons «Yes» / «No thanks»). */
export async function finishQuestionnaire(tx: Tx, chatId: number, customer: Customer, consent: boolean, now = new Date()): Promise<Outgoing[]> {
  await setMarketingConsent(tx, customer.id, consent, "questionnaire", now);
  await clearDraft(tx, chatId);
  const fresh = await tx.customer.findUniqueOrThrow({ where: { id: customer.id } });
  const name = escapeHtml(fresh.profileFirstName ?? fresh.firstName ?? "");
  return [msg(chatId, fill(await botText(tx, "profileDone", fresh.locale), { name }), await mainMenu(tx, fresh.locale))];
}

/** A shared contact outside the questionnaire updates the phone. */
export async function saveSharedPhone(tx: Tx, chatId: number, customer: Customer, contact: { phone_number: string; user_id?: number }, fromId: number): Promise<Outgoing[]> {
  const phone = normalizeUaPhone(contact.phone_number);
  const locale = customer.locale;
  if (!phone) return [msg(chatId, await botText(tx, "badPhone", locale), { remove_keyboard: true })];
  await tx.customer.update({ where: { id: customer.id }, data: { phone, phoneVerified: contact.user_id === fromId } });
  return [msg(chatId, await botText(tx, "phoneSaved", locale), { remove_keyboard: true })];
}

// ───────────────────────────── Profile, consent, erasure ─────────────────────────────

export async function showProfile(tx: Tx, chatId: number, customer: Customer): Promise<Outgoing[]> {
  if (!customer.profileCompletedAt) return startQuestionnaire(tx, chatId, customer);
  const locale = customer.locale;
  const dash = "—";
  const text = fill(await botText(tx, "profileView", locale), {
    firstName: escapeHtml(customer.profileFirstName ?? dash),
    lastName: escapeHtml(customer.profileLastName ?? dash),
    phone: escapeHtml(customer.phone ?? dash),
    consent: await botText(tx, customer.marketingConsent ? "consentOn" : "consentOff", locale),
  });
  return [msg(chatId, text, {
    inline_keyboard: [
      [{ text: await botText(tx, "btnEditProfile", locale), callback_data: "pf:start" }],
      [customer.marketingConsent
        ? { text: await botText(tx, "btnUnsubscribe", locale), callback_data: "pf:unsub" }
        : { text: await botText(tx, "btnSubscribe", locale), callback_data: "sub" }],
      [{ text: await botText(tx, "btnDeleteData", locale), callback_data: "del" }],
    ],
  })];
}

export async function changeSubscription(
  tx: Tx, chatId: number, customer: Customer, consent: boolean, via: "command" | "profile" | "broadcast_button",
): Promise<Outgoing[]> {
  await setMarketingConsent(tx, customer.id, consent, via);
  return [msg(chatId, await botText(tx, consent ? "subscribed" : "unsubscribed", customer.locale))];
}

export async function askDelete(tx: Tx, chatId: number, locale: Locale): Promise<Outgoing[]> {
  return [msg(chatId, await botText(tx, "deleteConfirm", locale), {
    inline_keyboard: [[
      { text: await botText(tx, "btnDeleteYes", locale), callback_data: "del:yes" },
      { text: await botText(tx, "btnCancel", locale), callback_data: "del:no" },
    ]],
  })];
}

export async function deleteData(tx: Tx, chatId: number, customer: Customer): Promise<Outgoing[]> {
  const locale = customer.locale;
  const result = await anonymizeCustomer(tx, customer.id);
  return [msg(chatId, await botText(tx, result === "done" ? "deleted" : "deleteBlocked", locale), result === "done" ? { remove_keyboard: true } : undefined)];
}

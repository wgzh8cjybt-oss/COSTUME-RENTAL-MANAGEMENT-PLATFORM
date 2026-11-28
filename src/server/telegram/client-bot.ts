import type { Db } from "../db/types";
import { getRentalForTelegramUser, listRentalsForTelegramUser } from "../services/client-rentals";
import { getSetting } from "../services/settings";
import { setBotBlocked, upsertTelegramUser } from "../services/users";
import type { TelegramApi } from "./bot-api";
import { formatDate, formatUah } from "./format";
import {
  DEFAULT_TEMPLATES,
  DELIVERY_LABELS,
  DEPOSIT_STATUS_LABELS,
  PAYMENT_STATUS_LABELS,
  RENTAL_STATUS_LABELS,
  formatItemLines,
  renderTemplate,
  type TemplateVars,
} from "./messages.uk";
import type { InlineKeyboard, TgCallbackQuery, TgChatMemberUpdated, TgMessage, TgUpdate } from "./types";

export interface ClientBotDeps {
  db: Db;
  api: Pick<TelegramApi, "sendMessage" | "answerCallbackQuery">;
  /** HTTPS address of the Mini App, or null while it is not deployed: then no catalog button is shown. */
  miniAppUrl: string | null;
}

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const RENTALS_PER_PAGE = 5;
const TELEGRAM_TEXT_LIMIT = 4000;

/** Builds the update handler of the client bot. All data comes from the shared database and services. */
export function createClientBot(deps: ClientBotDeps): (update: TgUpdate) => Promise<void> {
  const { db, api, miniAppUrl } = deps;

  async function loadTemplates(): Promise<Record<string, string>> {
    const overrides = await getSetting(db, "client_messages");
    if (overrides && typeof overrides === "object" && !Array.isArray(overrides)) {
      const strings = Object.entries(overrides).filter((entry): entry is [string, string] => typeof entry[1] === "string");
      return { ...DEFAULT_TEMPLATES, ...Object.fromEntries(strings) };
    }
    return DEFAULT_TEMPLATES;
  }

  const text = (templates: Record<string, string>, key: string, vars: TemplateVars = {}) =>
    renderTemplate(templates[key] ?? DEFAULT_TEMPLATES[key] ?? "", vars);

  const html = (chatId: number, body: string, replyMarkup?: InlineKeyboard) =>
    api.sendMessage(chatId, body, { parse_mode: "HTML", ...(replyMarkup ? { reply_markup: replyMarkup } : {}) });

  const mainMenu = (): InlineKeyboard => ({
    inline_keyboard: [
      ...(miniAppUrl ? [[{ text: "🎭 Відкрити каталог", web_app: { url: miniAppUrl } }]] : []),
      [
        { text: "📋 Мої оренди", callback_data: "my_rentals" },
        { text: "📜 Умови оренди", callback_data: "terms" },
      ],
    ],
  });

  async function sendWelcome(chatId: number) {
    const t = await loadTemplates();
    const note = miniAppUrl ? "" : `\n\n${text(t, "client.catalog_unavailable")}`;
    await html(chatId, text(t, "client.welcome") + note, mainMenu());
  }

  async function sendRentals(chatId: number, telegramId: number) {
    const t = await loadTemplates();
    const rentals = await listRentalsForTelegramUser(db, telegramId, RENTALS_PER_PAGE);
    if (rentals.length === 0) {
      await html(chatId, text(t, "client.rentals_empty"), mainMenu());
      return;
    }
    await html(chatId, text(t, "client.rentals_header"), {
      inline_keyboard: rentals.map((r) => [
        { text: `${r.number} · ${RENTAL_STATUS_LABELS[r.status] ?? r.status}`, callback_data: `rental:${r.id}` },
      ]),
    });
  }

  async function sendRentalDetails(chatId: number, telegramId: number, rentalId: string) {
    const t = await loadTemplates();
    const back: InlineKeyboard = { inline_keyboard: [[{ text: "← До списку", callback_data: "my_rentals" }]] };
    const rental = UUID_RE.test(rentalId) ? await getRentalForTelegramUser(db, telegramId, rentalId) : null;
    if (!rental) {
      await html(chatId, text(t, "client.rental_not_found"), back);
      return;
    }
    await html(
      chatId,
      text(t, "client.rental_details", {
        number: rental.number,
        status: RENTAL_STATUS_LABELS[rental.status] ?? rental.status,
        pickupDate: formatDate(rental.pickupDate),
        returnDate: formatDate(rental.returnDate),
        delivery: DELIVERY_LABELS[rental.deliveryMethod] ?? rental.deliveryMethod,
        items: formatItemLines(rental.items.map((i) => ({ name: i.name, size: i.size, quantity: i.quantity }))),
        rentTotal: formatUah(rental.rentTotalMinor),
        deposit: formatUah(rental.depositMinor),
        depositStatus: DEPOSIT_STATUS_LABELS[rental.depositStatus] ?? rental.depositStatus,
        paymentStatus: PAYMENT_STATUS_LABELS[rental.paymentStatus] ?? rental.paymentStatus,
      }),
      back,
    );
  }

  async function sendTerms(chatId: number) {
    const terms = await getSetting(db, "rental_terms");
    if (typeof terms === "string" && terms.trim()) {
      // Admin-written text is sent as plain text, so stray angle brackets cannot break Telegram's HTML parser.
      const body = terms.length > TELEGRAM_TEXT_LIMIT ? `${terms.slice(0, TELEGRAM_TEXT_LIMIT)}…` : terms;
      await api.sendMessage(chatId, body, { reply_markup: mainMenu() });
      return;
    }
    await html(chatId, text(await loadTemplates(), "client.terms_missing"), mainMenu());
  }

  async function onMessage(message: TgMessage) {
    // Rental data is personal: only ever talk in private chats, never in groups, and never to other bots.
    if (message.chat.type !== "private" || !message.from || message.from.is_bot) return;
    await upsertTelegramUser(db, message.from);
    const chatId = message.chat.id;
    const command = /^\/([a-z_]+)(?:@\w+)?(?:\s|$)/i.exec(message.text?.trim() ?? "")?.[1]?.toLowerCase();
    switch (command) {
      case "start":
        return sendWelcome(chatId);
      case "help":
        return void (await html(chatId, text(await loadTemplates(), "client.help"), mainMenu()));
      case "rentals":
        return sendRentals(chatId, message.from.id);
      case "terms":
        return sendTerms(chatId);
      default:
        return void (await html(chatId, text(await loadTemplates(), "client.fallback"), mainMenu()));
    }
  }

  async function onCallback(query: TgCallbackQuery) {
    // Always stop the spinner on the user's button, even for things we then ignore. A stale query is not an error.
    await api.answerCallbackQuery(query.id).catch(() => undefined);
    if (query.from.is_bot || (query.message && query.message.chat.type !== "private")) return;
    await upsertTelegramUser(db, query.from);
    const chatId = query.message?.chat.id ?? query.from.id; // in a private chat the chat id is the user id
    const data = query.data ?? "";
    if (data === "menu") return sendWelcome(chatId);
    if (data === "my_rentals") return sendRentals(chatId, query.from.id);
    if (data === "terms") return sendTerms(chatId);
    if (data.startsWith("rental:")) return sendRentalDetails(chatId, query.from.id, data.slice("rental:".length));
    // Unknown callback data (an old button or a forged one) is ignored.
  }

  async function onMyChatMember(change: TgChatMemberUpdated) {
    if (change.chat.type !== "private") return;
    const status = change.new_chat_member.status;
    if (status === "kicked") await setBotBlocked(db, change.chat.id, true);
    else if (status === "member") await setBotBlocked(db, change.chat.id, false);
  }

  return async (update) => {
    if (update.my_chat_member) return onMyChatMember(update.my_chat_member);
    if (update.callback_query) return onCallback(update.callback_query);
    if (update.message) return onMessage(update.message);
  };
}

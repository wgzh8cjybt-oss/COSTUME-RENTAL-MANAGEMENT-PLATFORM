import { randomUUID } from "node:crypto";
import type { StaffUser } from "@/generated/prisma/client";
import { formatDateTime, isLocalDateTime, kyivLocalToInstant } from "@/lib/dates";
import { formatUAH } from "@/lib/money";
import { dobyUk } from "@/lib/plural";
import { translate, type MessageKey } from "@/i18n/dictionaries";
import { getPrisma } from "@/server/db/client";
import type { Actor } from "@/server/auth/actor";
import { hasPermission, Permission } from "@/server/auth/permissions";
import { DomainError } from "@/server/errors";
import type { ObjectStorage } from "@/server/integrations/storage";
import {
  escapeHtml,
  TelegramApiError,
  type InlineButton,
  type ReplyKeyboard,
  type ReplyMarkup,
  type TelegramBotApi,
  type TelegramUpdate,
} from "@/server/integrations/telegram/bot-api";
import {
  adminStats,
  getAdminBooking,
  listBookingsByGroup,
  listUnitsInMaintenance,
  searchBookings,
  type BookingGroup,
} from "@/server/services/admin-queries";
import { findCandidateUnitIds } from "@/server/services/availability";
import { cancelBooking, changeBookingDates, changeBookingItems, reassignUnit, transitionBooking } from "@/server/services/booking";
import { addWaybill, updatePickupDetails } from "@/server/services/delivery";
import { claimInboundEvent } from "@/server/services/inbound-events";
import { completeMaintenance } from "@/server/services/inventory";
import { recordDepositReceived, recordPayment, refundDeposit, withholdDeposit } from "@/server/services/ledger";
import { inspectUnit } from "@/server/services/returns";
import { bootstrapOwner, canDeleteStaff, createStaffAccount, deactivateStaff, deleteStaff, listStaff, loginStaff, rememberAdminBotContact, resetStaffPassword, welcomeNewStaff } from "@/server/services/staff";
import { replyToSupport } from "@/server/services/support";
import { bookingLine, cardButtons, renderCard, STATUS_CODES } from "./card";
import { isControlledTransition } from "@/server/services/booking/status";
import { miniAppUrl } from "@/bots/client/render";
import { staffActor } from "./render";
import { welcomeMarkup } from "./welcome";
import { clearState, getState, setState, type AdminState } from "./session";
import { applySetting, settingButtons, settingsMenu, SETTINGS_FIELDS } from "./settings";

/**
 * Admin bot (stage 5, SPEC §15). Access: active staff bound to Telegram via login + password
 * (D-048); the owner is bound from OWNER_TELEGRAM_ID. Every button calls a server service;
 * dangerous actions ask for confirmation; money actions use idempotency keys.
 */
export type AdminDeps = { api: TelegramBotApi; storage: ObjectStorage | null };

class Ui {
  private answered = false;
  constructor(
    private readonly api: TelegramBotApi,
    readonly chatId: number,
    private readonly sourceMessageId?: number,
    private readonly callbackId?: string,
  ) {}
  async send(text: string, markup?: ReplyMarkup | ReplyKeyboard) {
    await this.safe(() => this.api.sendMessage(this.chatId, text, markup ? { reply_markup: markup } : {}));
  }
  /** Like send, but a failure is thrown: the caller must know the message did not arrive (the staff welcome). */
  async sendStrict(text: string, markup?: ReplyMarkup) {
    await this.api.sendMessage(this.chatId, text, markup ? { reply_markup: markup } : {});
  }
  /** Replaces the message the button belongs to (falls back to a new message). */
  async show(text: string, markup?: ReplyMarkup) {
    if (this.sourceMessageId) {
      const ok = await this.safe(() => this.api.editMessageText(this.chatId, this.sourceMessageId!, text, markup));
      if (ok) return;
    }
    await this.send(text, markup);
  }
  async answer(text?: string) {
    if (!this.callbackId || this.answered) return;
    this.answered = true;
    await this.safe(() => this.api.answerCallbackQuery(this.callbackId!, text));
  }
  async remove(messageId: number) {
    await this.safe(() => this.api.deleteMessage(this.chatId, messageId));
  }
  private async safe(fn: () => Promise<unknown>): Promise<boolean> {
    try {
      await fn();
      return true;
    } catch (error) {
      if (!(error instanceof TelegramApiError && /not modified/i.test(error.description))) {
        console.error("admin bot send failed", error instanceof Error ? error.message : error);
      }
      return false;
    }
  }
}

const MENU = {
  new: "🆕 Нові",
  toShip: "📦 До видачі",
  active: "🎭 Активні",
  returns: "↩️ Повернення",
  overdue: "⚠️ Прострочені",
  inspection: "🔍 На перевірці",
  maintenance: "🧽 Чистка/ремонт",
  search: "🔎 Пошук",
  stats: "📊 Статистика",
  photos: "📷 Фото і ціни",
  settings: "⚙️ Налаштування",
  staff: "👥 Співробітники",
} as const;

const GROUP_TITLES: Record<BookingGroup, string> = {
  new: "🆕 Нові бронювання",
  toShip: "📦 До видачі / відправки",
  active: "🎭 Активні оренди",
  returns: "↩️ Очікуються повернення",
  overdue: "⚠️ Прострочені",
  inspection: "🔍 На перевірці",
};

function menuKeyboard(actor: Actor): ReplyKeyboard {
  const rows: string[][] = [
    [MENU.new, MENU.toShip],
    [MENU.active, MENU.returns],
    [MENU.overdue, MENU.inspection],
    [MENU.maintenance, MENU.search],
    [MENU.stats, MENU.photos],
  ];
  const owner: string[] = [];
  if (hasPermission(actor, Permission.SETTINGS_MANAGE)) owner.push(MENU.settings);
  if (hasPermission(actor, Permission.STAFF_MANAGE)) owner.push(MENU.staff);
  if (owner.length) rows.push(owner);
  return { keyboard: rows.map((r) => r.map((text) => ({ text }))), resize_keyboard: true, is_persistent: true };
}

const CANCEL_ROW: InlineButton[] = [{ text: "✖️ Скасувати", callback_data: "x" }];

const ADMIN_ERRORS: Partial<Record<string, string>> = {
  FORBIDDEN: "⛔ Недостатньо прав для цієї дії.",
  UNIT_NOT_READY: "Екземпляр ще не готовий до видачі (не на складі або на огляді/чистці). Переназначте екземпляр.",
  WAYBILL_REQUIRED: "Спочатку додайте ТТН.",
  AMOUNT_EXCEEDS_BALANCE: "Сума більша за доступний залишок.",
  INSPECTION_INCOMPLETE: "Спершу огляньте всі екземпляри.",
  NOT_ALLOWED_FOR_METHOD: "Для цього способу отримання дія недоступна.",
  CONFLICT: "Конфлікт: дію не виконано (дані змінилися або період зайнятий).",
  VALIDATION: "Перевірте введені дані.",
};

function errorText(error: DomainError): string {
  const own = ADMIN_ERRORS[error.code];
  if (own) return own;
  const shared = translate("uk", `error.${error.code}` as MessageKey);
  return shared ?? `Помилка: ${error.message}`;
}

/** UAH text → kopecks ("1 600", "1600,50"). */
export function parseAmount(text: string): number | null {
  const n = Number(text.replace(/\s|₴|грн\.?/gi, "").replace(",", "."));
  if (!Number.isFinite(n) || n <= 0 || n > 10_000_000) return null;
  return Math.round(n * 100);
}

const DT = /(\d{2})\.(\d{2})\.(\d{4})(?:\s+(\d{1,2}):(\d{2}))?/g;

/** "10.12.2026 10:00 - 12.12.2026 10:00" or "20.12.2026 - 22.12.2026"; one value = new end only. */
export function parseDates(text: string): Array<{ date: string; time?: string }> {
  const out: Array<{ date: string; time?: string }> = [];
  for (const m of text.matchAll(DT)) {
    const time = m[4] ? `${m[4].padStart(2, "0")}:${m[5]}` : undefined;
    out.push({ date: `${m[3]}-${m[2]}-${m[1]}`, time });
  }
  return out;
}

export async function processAdminUpdate(update: TelegramUpdate, deps: AdminDeps): Promise<{ duplicate: boolean }> {
  // Idempotent upsert: the owner from OWNER_TELEGRAM_ID always has access.
  await bootstrapOwner(process.env.OWNER_TELEGRAM_ID, "Власник");
  if (!(await claimInboundEvent("telegram:admin", String(update.update_id)))) return { duplicate: true };
  await handleAdminUpdate(update, deps);
  return { duplicate: false };
}

export async function handleAdminUpdate(update: TelegramUpdate, deps: AdminDeps): Promise<void> {
  const cb = update.callback_query;
  const msg = update.message;
  const from = msg?.from ?? cb?.from;
  const chat = msg?.chat ?? cb?.message?.chat;
  if (!from || !chat || chat.type !== "private" || from.is_bot) return;
  const ui = new Ui(deps.api, chat.id, cb?.message?.message_id, cb?.id);
  try {
    const staff = await getPrisma().staffUser.findUnique({ where: { telegramId: BigInt(from.id) } });
    if (!staff || !staff.isActive) {
      await loginFlow(update, ui, from.id);
      return;
    }
    const actor = staffActor(staff);
    if (cb) await onCallback(cb.data ?? "", actor, staff, ui);
    else if (msg) await onMessage(msg, actor, staff, ui);
  } catch (error) {
    if (error instanceof DomainError) await ui.send(errorText(error));
    else {
      console.error("admin bot error", error);
      await ui.send("Сталася помилка. Спробуйте ще раз.");
    }
  } finally {
    await ui.answer();
  }
}

// ───────────────────────────── Login ─────────────────────────────

async function loginFlow(update: TelegramUpdate, ui: Ui, telegramId: number) {
  // Remember the chat (D-094): when the owner adds this username, the welcome comes here at once.
  const who = update.message?.from ?? update.callback_query?.from;
  if (who) await rememberAdminBotContact(who).catch((error: unknown) => console.error("admin bot contact", error instanceof Error ? error.message : error));
  if (update.callback_query) {
    await getPrisma().auditLog.create({
      data: { actorType: "SYSTEM", action: "auth.staff_denied", success: false, data: { telegramId: String(telegramId), context: "admin_bot:callback" } },
    });
    await ui.answer("Немає доступу");
    return;
  }
  const msg = update.message!;
  const text = msg.text?.trim() ?? "";
  // A person the owner added by Telegram username writes for the first time: the welcome with the position, the
  // login and a new password, once (D-089). Telegram does not let a bot write first.
  // The welcome also opens the panel: the person can log in there with the same login and password.
  if (msg.from && (await welcomeNewStaff(msg.from, (welcome) => ui.sendStrict(welcome, welcomeMarkup())))) {
    await setState(ui.chatId, { step: "login" });
    await ui.send("Введіть логін:");
    return;
  }
  const state = await getState(ui.chatId);
  if (text.startsWith("/") || !state || (state.step !== "login" && state.step !== "password")) {
    await setState(ui.chatId, { step: "login" });
    await ui.send("🔐 <b>Вхід для співробітників</b>\nВведіть логін, який видав власник:");
    return;
  }
  if (state.step === "login") {
    await setState(ui.chatId, { step: "password", login: text.slice(0, 60) });
    await ui.send("Введіть пароль. Повідомлення з паролем буде одразу видалено.");
    return;
  }
  await ui.remove(msg.message_id);
  try {
    const actor = await loginStaff(BigInt(telegramId), state.login, text);
    await clearState(ui.chatId);
    const staff = await getPrisma().staffUser.findUniqueOrThrow({ where: { telegramId: BigInt(telegramId) } });
    const position = staff.position ? `\nВаша посада: ${escapeHtml(staff.position)}.` : "";
    await ui.send(`✅ Вітаємо, ${escapeHtml(staff.name)}! Ви увійшли в адмін-бот.${position}`, menuKeyboard(actor));
  } catch (error) {
    const locked = error instanceof DomainError && (error.details as { reason?: string } | undefined)?.reason === "locked";
    await setState(ui.chatId, { step: "login" });
    await ui.send(locked ? "⛔ Забагато невдалих спроб. Спробуйте через 15 хвилин." : "Невірний логін або пароль. Введіть логін:");
  }
}

// ───────────────────────────── Messages ─────────────────────────────

async function onMessage(msg: NonNullable<TelegramUpdate["message"]>, actor: Actor, staff: StaffUser, ui: Ui) {
  const state = await getState(ui.chatId);
  if (msg.photo || msg.document) return openCatalog(ui, "Фото костюмів додаються в панелі: Каталог → костюм → «📷 Додати фото».");
  const text = msg.text?.trim() ?? "";
  if (!text) return;

  if (text === "/start" || text === "/menu") {
    await clearState(ui.chatId);
    await ui.send(`Меню адміністратора. Ви: ${escapeHtml(staff.name)}.`, menuKeyboard(actor));
    const panel = miniAppUrl("/admin");
    if (panel) await ui.send("Панель із замовленнями та каталогом:", { inline_keyboard: [[{ text: "🛠 Відкрити панель", web_app: { url: panel } }]] });
    return;
  }
  if (text === "/logout") {
    await clearState(ui.chatId);
    await getPrisma().staffUser.update({ where: { id: staff.id }, data: { telegramId: null } });
    return ui.send("Ви вийшли. Щоб увійти знову, надішліть /start.", { keyboard: [[{ text: "/start" }]], resize_keyboard: true });
  }
  const menuAction = Object.entries(MENU).find(([, label]) => label === text)?.[0];
  if (menuAction) {
    await clearState(ui.chatId);
    return onMenu(menuAction as keyof typeof MENU, actor, ui);
  }
  if (!state) return showSearch(text, actor, ui);
  return onText(text, state, actor, ui);
}

async function onMenu(action: keyof typeof MENU, actor: Actor, ui: Ui) {
  if (action in GROUP_TITLES) return showGroup(action as BookingGroup, actor, ui);
  switch (action) {
    case "maintenance":
      return showMaintenance(actor, ui);
    case "search":
      await setState(ui.chatId, { step: "search" });
      return ui.send("Введіть номер бронювання, імʼя, телефон, SKU, інвентарний номер або ТТН:");
    case "stats":
      return showStats(actor, ui);
    case "photos":
      if (!hasPermission(actor, Permission.CATALOG_MANAGE)) throw new DomainError("FORBIDDEN", "catalog");
      return openCatalog(ui, "Фото, ціна за добу, завдаток і «Чим більше — тим вигідніше» — у панелі: Каталог → костюм.");
    case "settings":
      if (!hasPermission(actor, Permission.SETTINGS_MANAGE)) throw new DomainError("FORBIDDEN", "settings");
      return settingsMenu(ui);
    case "staff":
      return showStaff(actor, ui);
  }
}

async function onText(text: string, state: AdminState, actor: Actor, ui: Ui) {
  switch (state.step) {
    case "search":
      await clearState(ui.chatId);
      return showSearch(text, actor, ui);
    case "amount": {
      const amount = parseAmount(text);
      if (!amount) return ui.send("Вкажіть суму числом, наприклад 1600 або 1600,50:");
      return afterAmount(state, amount, ui);
    }
    case "withholdReason":
      await setState(ui.chatId, { step: "confirmWithhold", bookingId: state.bookingId, opId: state.opId, amount: state.amount, reason: text.slice(0, 500) });
      return ui.send(`Утримати із завдатку <b>${formatUAH(state.amount)}</b>?\nПричина: ${escapeHtml(text)}`, {
        inline_keyboard: [[{ text: "✋ Так, утримати", callback_data: "ok:withhold" }], CANCEL_ROW],
      });
    case "cancelReason":
      return askCancelConfirm(state.bookingId, text.slice(0, 500), ui);
    case "ttn":
      await addWaybill(actor, { bookingId: state.bookingId, direction: state.direction, number: text.replace(/\s/g, "") });
      await clearState(ui.chatId);
      await ui.send("🧾 ТТН збережено.");
      return showCard(state.bookingId, actor, ui, false);
    case "dates":
      return applyDates(text, state, actor, ui);
    case "address":
      await updatePickupDetails(actor, { bookingId: state.bookingId, address: text });
      await clearState(ui.chatId);
      await ui.send("📍 Адресу оновлено, клієнт отримає сповіщення.");
      return showCard(state.bookingId, actor, ui, false);
    case "itemsSku":
      return addItemBySku(text, state, ui);
    case "inspectDamage":
      return nextInspectionStep({ ...state, step: "inspect", answers: { ...state.answers, damage: text.slice(0, 2000) } }, actor, ui);
    case "inspectReady": {
      const [d] = parseDates(text);
      const local = d?.time ? `${d.date}T${d.time}` : "";
      if (!isLocalDateTime(local)) return ui.send("Формат: ДД.ММ.РРРР ГГ:ХХ, наприклад 15.12.2026 12:00");
      return finishInspection(state, state.outcome, kyivLocalToInstant(local), actor, ui);
    }
    case "supportReply":
      await replyToSupport(actor, { supportMessageId: state.supportMessageId, text });
      await clearState(ui.chatId);
      return ui.send("✅ Відповідь надіслано клієнту.");
    case "settingValue":
      await applySetting(actor, state.field, text);
      await clearState(ui.chatId);
      await ui.send("✅ Збережено.");
      return settingsMenu(ui);
    case "staffName":
      await setState(ui.chatId, { step: "staffRole", name: text.slice(0, 80) });
      return ui.send(`Роль для «${escapeHtml(text)}»:`, {
        inline_keyboard: [
          [{ text: "Співробітник", callback_data: "stf:role:STAFF" }],
          [{ text: "Співробітник + фінанси", callback_data: "stf:role:FIN" }],
          [{ text: "Власник (усі права)", callback_data: "stf:role:OWNER" }],
          CANCEL_ROW,
        ],
      });
    default:
      await clearState(ui.chatId);
      return showSearch(text, actor, ui);
  }
}

// ───────────────────────────── Callbacks ─────────────────────────────

async function onCallback(data: string, actor: Actor, staff: StaffUser, ui: Ui) {
  const [kind, a, b] = data.split(":");
  const state = await getState(ui.chatId);
  switch (kind) {
    case "x":
      await clearState(ui.chatId);
      return ui.show("Скасовано.");
    case "m":
      return showGroup(a as BookingGroup, actor, ui);
    case "bk":
      await clearState(ui.chatId);
      return showCard(a!, actor, ui, true);
    case "st": {
      const to = STATUS_CODES[a as keyof typeof STATUS_CODES];
      if (!to) return;
      // «Видано» / «Відправлено» only with the check in the panel (D-092): an old button cannot skip it.
      const current = await getPrisma().booking.findUnique({ where: { id: b! }, select: { status: true, deliveryMethod: true, kind: true } });
      if (current && isControlledTransition(current, to)) {
        const url = miniAppUrl(`/admin/orders/${b}`);
        return ui.send(
          "🔒 Видача й відправка — з перевіркою: відкрийте замовлення в панелі й введіть номери з бирок костюмів (для Нової Пошти — ще ТТН і 4 цифри телефону з наклейки).",
          url ? { inline_keyboard: [[{ text: "🔒 Відкрити перевірку", web_app: { url } }]] } : undefined,
        );
      }
      const res = await transitionBooking(actor, { bookingId: b!, to });
      if (res.penalty) await ui.send(`⚠️ Нараховано штраф за прострочення: ${formatUAH(res.penalty.amount)} (${res.penalty.lateDays} доб.)`);
      return showCard(b!, actor, ui, true);
    }
    case "a":
      return onAction(a!, b!, actor, ui);
    case "amt":
      if (state?.step === "amount") return afterAmount(state, Number(a), ui);
      return;
    case "pm":
      if (state?.step === "method") return executeMoney(state, a as "CASH" | "CARD_TRANSFER" | "OTHER", actor, ui);
      return;
    case "ok":
      if (a === "withhold" && state?.step === "confirmWithhold") {
        await withholdDeposit(actor, { bookingId: state.bookingId, amount: state.amount, reason: state.reason, idempotencyKey: state.opId });
        await clearState(ui.chatId);
        await ui.show(`✋ Утримано ${formatUAH(state.amount)} із завдатку.`);
        return showCard(state.bookingId, actor, ui, false);
      }
      if (a === "cancel" && state?.step === "confirmCancel") {
        await cancelBooking(actor, { bookingId: state.bookingId, reason: state.reason });
        await clearState(ui.chatId);
        await ui.show("❌ Бронювання скасовано. Клієнт отримає сповіщення.");
        return showCard(state.bookingId, actor, ui, false);
      }
      return;
    case "nr":
      if (state?.step === "cancelReason") return askCancelConfirm(state.bookingId, "Скасовано менеджером", ui);
      return;
    case "tt":
      if (state?.step === "ttnDirection") {
        await setState(ui.chatId, { step: "ttn", bookingId: state.bookingId, direction: a === "RET" ? "RETURN" : "OUTBOUND" });
        return ui.show(`Введіть номер ТТН (${a === "RET" ? "повернення" : "відправка клієнту"}):`, { inline_keyboard: [CANCEL_ROW] });
      }
      return;
    case "rs":
      if (state?.step === "reassignSlot") return chooseReplacement(state.bookingId, state.slotIds[Number(a)]!, ui);
      return;
    case "ru":
      if (state?.step === "reassignUnit") {
        const target = a === "auto" ? undefined : state.unitIds[Number(a)];
        const res = await reassignUnit(actor, { bookingItemUnitId: state.slotId, targetUnitId: target });
        await clearState(ui.chatId);
        const unit = await getPrisma().costumeUnit.findUniqueOrThrow({ where: { id: res.unitId } });
        await ui.show(`🔁 Закріплено екземпляр ${escapeHtml(unit.inventoryNumber)}.`);
        return showCard(state.bookingId, actor, ui, false);
      }
      return;
    case "ci":
      return onItemsEditor(a!, b, state, actor, ui);
    case "civ":
      if (state?.step === "itemsVariant") {
        const option = state.options[Number(a)];
        if (!option) return;
        const draft = mergeDraft(state.draft, option);
        await setState(ui.chatId, { step: "items", bookingId: state.bookingId, draft });
        return showItemsEditor(state.bookingId, draft, ui);
      }
      return;
    case "iu":
      if (state?.step === "inspectUnit") return startInspection(state.bookingId, state.unitIds[Number(a)]!, ui);
      return;
    case "in":
      if (state?.step === "inspect") {
        if (a === "g" && b === "1") {
          await setState(ui.chatId, { ...state, step: "inspectDamage", answers: { ...state.answers, g: true } });
          return ui.show("Опишіть пошкодження одним повідомленням:");
        }
        return nextInspectionStep({ ...state, answers: { ...state.answers, [a!]: b === "1" } }, actor, ui);
      }
      return;
    case "io":
      if (state?.step === "inspect") {
        const outcome = a as "READY" | "CLEANING" | "REPAIR" | "DAMAGED" | "RETIRED";
        if (outcome === "CLEANING" || outcome === "REPAIR") {
          await setState(ui.chatId, { ...state, step: "inspectReady", outcome });
          return ui.show("Коли екземпляр буде готовий? Формат ДД.ММ.РРРР ГГ:ХХ. Без дати — заблоковано до ручного завершення.", {
            inline_keyboard: [[{ text: "Без дати", callback_data: "ind" }], CANCEL_ROW],
          });
        }
        return finishInspection(state, outcome, undefined, actor, ui);
      }
      return;
    case "ind":
      if (state?.step === "inspectReady") return finishInspection(state, state.outcome, undefined, actor, ui);
      return;
    case "sr":
      await setState(ui.chatId, { step: "supportReply", supportMessageId: a! });
      return ui.send("Напишіть відповідь клієнту одним повідомленням:", { inline_keyboard: [CANCEL_ROW] });
    case "sf":
      if (!hasPermission(actor, Permission.SETTINGS_MANAGE)) throw new DomainError("FORBIDDEN", "settings");
      return settingButtons(a!, ui, async () => setState(ui.chatId, { step: "settingValue", field: a! }));
    case "sv":
      if (!hasPermission(actor, Permission.SETTINGS_MANAGE)) throw new DomainError("FORBIDDEN", "settings");
      await applySetting(actor, a!, b ?? "");
      return SETTINGS_FIELDS[a!]?.kind === "multi" ? settingButtons(a!, ui, async () => undefined) : settingsMenu(ui, true);
    case "ss":
      return settingsMenu(ui, true);
    case "stf":
      return onStaffAction(a!, b, state, actor, staff, ui);
    case "mt": {
      await completeMaintenance(actor, { taskId: a! });
      await ui.show("✅ Обслуговування завершено.");
      return showMaintenance(actor, ui);
    }
  }
}

async function onAction(action: string, bookingId: string, actor: Actor, ui: Ui) {
  const data = await getAdminBooking(actor, bookingId);
  if (!data) throw new DomainError("NOT_FOUND", "booking");
  const { booking, balances } = data;
  const opId = randomUUID();
  switch (action) {
    case "pay": {
      const suggested = Math.max(0, balances.charged - balances.netPaid);
      await setState(ui.chatId, { step: "amount", op: "pay", bookingId, opId, suggested });
      return askAmount(`💵 Оплата за <b>${escapeHtml(booking.number)}</b>. Вкажіть суму (грн):`, suggested, ui);
    }
    case "dep": {
      const suggested = Math.max(0, booking.depositAmount - balances.depositReceived);
      await setState(ui.chatId, { step: "amount", op: "dep", bookingId, opId, suggested });
      return askAmount(`🔒 Завдаток за <b>${escapeHtml(booking.number)}</b>. Вкажіть отриману суму (грн):`, suggested, ui);
    }
    case "depr":
    case "depw": {
      await setState(ui.chatId, { step: "amount", op: action, bookingId, opId, suggested: balances.depositHeld });
      const title = action === "depr" ? "💸 Повернення завдатку" : "✋ Утримання із завдатку";
      return askAmount(`${title} (на руках ${formatUAH(balances.depositHeld)}). Вкажіть суму (грн):`, balances.depositHeld, ui);
    }
    case "cncl":
      await setState(ui.chatId, { step: "cancelReason", bookingId });
      return ui.send(`Скасування <b>${escapeHtml(booking.number)}</b>. Напишіть причину або натисніть «Без причини».`, {
        inline_keyboard: [[{ text: "Без причини", callback_data: "nr" }], CANCEL_ROW],
      });
    case "ttn":
      await setState(ui.chatId, { step: "ttnDirection", bookingId });
      return ui.send("Яка ТТН?", {
        inline_keyboard: [[{ text: "🚚 Відправка клієнту", callback_data: "tt:OUT" }, { text: "📮 Повернення", callback_data: "tt:RET" }], CANCEL_ROW],
      });
    case "dates": {
      const pickup = booking.deliveryMethod === "PICKUP";
      await setState(ui.chatId, { step: "dates", bookingId, pickup });
      return ui.send(
        pickup
          ? "Нові дати: <code>ДД.ММ.РРРР ГГ:ХХ - ДД.ММ.РРРР ГГ:ХХ</code>\nЛише нове закінчення: <code>ДД.ММ.РРРР ГГ:ХХ</code>"
          : "Нові дати: <code>ДД.ММ.РРРР - ДД.ММ.РРРР</code>\nЛише нова дата закінчення: <code>ДД.ММ.РРРР</code>",
        { inline_keyboard: [CANCEL_ROW] },
      );
    }
    case "addr":
      await setState(ui.chatId, { step: "address", bookingId });
      return ui.send(`Нова адреса самовивозу для <b>${escapeHtml(booking.number)}</b>:`, { inline_keyboard: [CANCEL_ROW] });
    case "reas": {
      const slots = booking.items.flatMap((i) => i.units.map((u) => ({ id: u.id, label: `${(i.product.name as { uk?: string }).uk ?? i.product.sku} · ${u.unit.inventoryNumber}` })));
      if (slots.length === 1) return chooseReplacement(bookingId, slots[0]!.id, ui);
      await setState(ui.chatId, { step: "reassignSlot", bookingId, slotIds: slots.map((s) => s.id) });
      return ui.send("Який екземпляр замінити?", { inline_keyboard: [...slots.map((s, i) => [{ text: s.label, callback_data: `rs:${i}` }]), CANCEL_ROW] });
    }
    case "items": {
      const draft = booking.items.map((i) => ({ variantId: i.variantId, label: `${(i.product.name as { uk?: string }).uk ?? i.product.sku} · ${i.variant.sizeLabel}`, qty: i.quantity }));
      await setState(ui.chatId, { step: "items", bookingId, draft });
      return showItemsEditor(bookingId, draft, ui);
    }
    case "insp": {
      const done = new Set(booking.inspections.map((x) => x.unitId));
      const pending = booking.items.flatMap((i) => i.units.map((u) => ({ unitId: u.unit.id, label: u.unit.inventoryNumber }))).filter((u) => !done.has(u.unitId));
      if (pending.length === 0) return ui.send("Усі екземпляри вже оглянуто.");
      if (pending.length === 1) return startInspection(bookingId, pending[0]!.unitId, ui);
      await setState(ui.chatId, { step: "inspectUnit", bookingId, unitIds: pending.map((p) => p.unitId) });
      return ui.send("Який екземпляр оглядаємо?", { inline_keyboard: [...pending.map((p, i) => [{ text: p.label, callback_data: `iu:${i}` }]), CANCEL_ROW] });
    }
  }
}

// ───────────────────────────── Views ─────────────────────────────

async function showCard(bookingId: string, actor: Actor, ui: Ui, replace: boolean) {
  const data = await getAdminBooking(actor, bookingId);
  if (!data) throw new DomainError("NOT_FOUND", "booking");
  const text = renderCard(data);
  const markup = cardButtons(data, actor);
  return replace ? ui.show(text, markup) : ui.send(text, markup);
}

async function showGroup(group: BookingGroup, actor: Actor, ui: Ui) {
  if (!(group in GROUP_TITLES)) return;
  const rows = await listBookingsByGroup(actor, group);
  if (rows.length === 0) return ui.send(`${GROUP_TITLES[group]}: немає.`);
  return ui.send(`<b>${GROUP_TITLES[group]}</b>\n\n${rows.map(bookingLine).join("\n\n")}`, {
    inline_keyboard: rows.map((r) => [{ text: `${r.number} · ${r.contactName}`.slice(0, 60), callback_data: `bk:${r.id}` }]),
  });
}

async function showSearch(query: string, actor: Actor, ui: Ui) {
  const rows = await searchBookings(actor, query);
  if (rows.length === 0) return ui.send(`За запитом «${escapeHtml(query)}» нічого не знайдено.`);
  return ui.send(`🔎 Знайдено: ${rows.length}\n\n${rows.map(bookingLine).join("\n\n")}`, {
    inline_keyboard: rows.map((r) => [{ text: `${r.number} · ${r.contactName}`.slice(0, 60), callback_data: `bk:${r.id}` }]),
  });
}

async function showMaintenance(actor: Actor, ui: Ui) {
  const units = await listUnitsInMaintenance(actor);
  if (units.length === 0) return ui.send("🧽 Усі екземпляри доступні — на чистці чи ремонті нічого немає.");
  const STATE: Record<string, string> = { CLEANING: "чистка", REPAIR: "ремонт", DAMAGED: "пошкоджено", AWAITING_INSPECTION: "очікує огляду" };
  const lines = units.map((u) => {
    const name = (u.product.name as { uk?: string }).uk ?? u.product.sku;
    const until = u.readyAt ? ` до ${formatDateTime(u.readyAt)}` : u.state === "AWAITING_INSPECTION" ? "" : " (без дати)";
    return `• <b>${escapeHtml(u.inventoryNumber)}</b> ${escapeHtml(name)} — ${STATE[u.state] ?? u.state}${until}`;
  });
  const buttons = units.flatMap((u) => u.maintenanceTasks.map((t) => [{ text: `✅ ${u.inventoryNumber}: завершити`, callback_data: `mt:${t.id}` }]));
  return ui.send(`<b>🧽 Чистка / ремонт</b>\n\n${lines.join("\n")}`, buttons.length ? { inline_keyboard: buttons } : undefined);
}

async function showStats(actor: Actor, ui: Ui) {
  const s = await adminStats(actor);
  const lines = [
    "<b>📊 Статистика</b>",
    `Нові: ${s.newBookings} · До видачі: ${s.toShip} · Активні: ${s.active}`,
    `Повернення: ${s.returns} · Прострочені: ${s.overdue} · На перевірці: ${s.inspection}`,
    `Бронювань цього місяця: ${s.createdThisMonth}`,
    `Екземпляри: доступні ${s.unitsByState.AVAILABLE ?? 0}, в оренді ${s.unitsByState.RENTED ?? 0}, чистка ${s.unitsByState.CLEANING ?? 0}, ремонт ${(s.unitsByState.REPAIR ?? 0) + (s.unitsByState.DAMAGED ?? 0)}`,
  ];
  if (s.money) {
    lines.push(
      "",
      `Нараховано оренди за місяць: ${formatUAH(s.money.rentRevenueMonth)}`,
      `Продажі за місяць: ${formatUAH(s.money.saleRevenueMonth)}`,
      `Отримано оплат за місяць: ${formatUAH(s.money.paymentsMonth)}`,
      `Завдатки на руках зараз: ${formatUAH(s.money.depositsHeldNow)} (не дохід)`,
      `Утримано завдатків за місяць: ${formatUAH(s.money.depositsWithheldMonth)}`,
    );
  }
  return ui.send(lines.join("\n"));
}

async function showStaff(actor: Actor, ui: Ui) {
  const staff = await listStaff(actor);
  const ROLE: Record<string, string> = { OWNER: "власник", STAFF: "співробітник" };
  const lines = staff.map((s) => {
    const fin = s.permissions.includes(Permission.FINANCE) ? " + фінанси" : "";
    const tg = s.telegramId ? "Telegram підключено" : s.telegramUsername && !s.passwordHash ? `чекаємо, поки @${s.telegramUsername} напише боту` : "ще не входив";
    const position = s.position ? ` (${escapeHtml(s.position)})` : "";
    return `• <b>${escapeHtml(s.name)}</b>${position} — ${ROLE[s.role]}${fin}${s.login ? `, логін <code>${escapeHtml(s.login)}</code>` : ""}, ${tg}${s.isActive ? "" : ", ⛔ вимкнено"}`;
  });
  const own = actor.type === "STAFF" ? actor.staffId : "";
  const buttons: InlineButton[][] = [[{ text: "➕ Додати співробітника", callback_data: "stf:add" }]];
  for (const s of staff.filter((x) => x.id !== own)) {
    buttons.push([
      { text: `🔑 ${s.name}: новий пароль`.slice(0, 60), callback_data: `stf:reset:${s.id}` },
      ...(s.isActive ? [{ text: "⛔ Вимкнути", callback_data: `stf:off:${s.id}` }] : []),
      // Owner only (D-068): removed from the team for good, history is kept.
      ...(canDeleteStaff(actor, s) ? [{ text: "🗑", callback_data: `stf:del:${s.id}` }] : []),
    ]);
  }
  return ui.send(`<b>👥 Співробітники</b>\n\n${lines.join("\n")}`, { inline_keyboard: buttons });
}

// ───────────────────────────── Money ─────────────────────────────

async function askAmount(text: string, suggested: number, ui: Ui) {
  const rows: InlineButton[][] = [];
  if (suggested > 0) rows.push([{ text: `Уся сума: ${formatUAH(suggested)}`, callback_data: `amt:${suggested}` }]);
  rows.push(CANCEL_ROW);
  return ui.send(text, { inline_keyboard: rows });
}

async function afterAmount(state: Extract<AdminState, { step: "amount" }>, amount: number, ui: Ui) {
  if (state.op === "depw") {
    await setState(ui.chatId, { step: "withholdReason", bookingId: state.bookingId, opId: state.opId, amount });
    return ui.send(`Причина утримання ${formatUAH(amount)} (наприклад, «пошкоджено блискавку»):`, { inline_keyboard: [CANCEL_ROW] });
  }
  await setState(ui.chatId, { step: "method", op: state.op, bookingId: state.bookingId, opId: state.opId, amount });
  return ui.send(`Сума ${formatUAH(amount)}. Спосіб:`, {
    inline_keyboard: [
      [{ text: "💵 Готівка", callback_data: "pm:CASH" }, { text: "💳 Переказ на карту", callback_data: "pm:CARD_TRANSFER" }],
      [{ text: "Інше", callback_data: "pm:OTHER" }],
      CANCEL_ROW,
    ],
  });
}

async function executeMoney(state: Extract<AdminState, { step: "method" }>, method: "CASH" | "CARD_TRANSFER" | "OTHER", actor: Actor, ui: Ui) {
  const input = { bookingId: state.bookingId, amount: state.amount, method, idempotencyKey: state.opId };
  const label = { pay: "Оплату зафіксовано", dep: "Завдаток зафіксовано", depr: "Повернення завдатку зафіксовано" }[state.op];
  if (state.op === "pay") await recordPayment(actor, input);
  else if (state.op === "dep") await recordDepositReceived(actor, input);
  else await refundDeposit(actor, input);
  await clearState(ui.chatId);
  await ui.show(`✅ ${label}: ${formatUAH(state.amount)}.`);
  return showCard(state.bookingId, actor, ui, false);
}

/** Prices and photos are edited in the panel (Mini App), the bot only opens it (D-062). */
async function openCatalog(ui: Ui, text: string) {
  const url = miniAppUrl("/admin/catalog");
  if (!url) return ui.send(`${text}\nПанель ще не підключена (APP_BASE_URL).`);
  return ui.send(text, { inline_keyboard: [[{ text: "🛠 Відкрити каталог", web_app: { url } }]] });
}

async function askCancelConfirm(bookingId: string, reason: string, ui: Ui) {
  await setState(ui.chatId, { step: "confirmCancel", bookingId, reason });
  return ui.send(`Точно скасувати бронювання? Причина: ${escapeHtml(reason)}\nЕкземпляри звільняться, клієнт отримає сповіщення.`, {
    inline_keyboard: [[{ text: "❌ Так, скасувати", callback_data: "ok:cancel" }], [{ text: "Ні, залишити", callback_data: "x" }]],
  });
}

// ───────────────────────────── Dates, reassign, items ─────────────────────────────

async function applyDates(text: string, state: Extract<AdminState, { step: "dates" }>, actor: Actor, ui: Ui) {
  const parts = parseDates(text);
  if (parts.length === 0 || parts.length > 2 || (state.pickup && parts.some((p) => !p.time))) {
    return ui.send(state.pickup ? "Формат: ДД.ММ.РРРР ГГ:ХХ - ДД.ММ.РРРР ГГ:ХХ" : "Формат: ДД.ММ.РРРР - ДД.ММ.РРРР");
  }
  const [first, second] = parts as [{ date: string; time?: string }, { date: string; time?: string } | undefined];
  const end = second ?? first;
  const input = state.pickup
    ? { bookingId: state.bookingId, ...(second ? { pickupAt: `${first.date}T${first.time}` } : {}), returnAt: `${end.date}T${end.time}` }
    : { bookingId: state.bookingId, ...(second ? { startDate: first.date } : {}), endDate: end.date };
  const res = await changeBookingDates(actor, input);
  await clearState(ui.chatId);
  await ui.send(`🗓 Дати змінено: ${res.billableDays} ${dobyUk(res.billableDays)}, оренда ${formatUAH(res.rentAmount)} (${res.rentDiff >= 0 ? "+" : "−"}${formatUAH(Math.abs(res.rentDiff))}).`);
  return showCard(state.bookingId, actor, ui, false);
}

async function chooseReplacement(bookingId: string, slotId: string, ui: Ui) {
  const db = getPrisma();
  const slot = await db.bookingItemUnit.findUniqueOrThrow({
    where: { id: slotId },
    include: { allocations: { where: { active: true } }, bookingItem: { include: { product: true } }, unit: true },
  });
  const alloc = slot.allocations[0];
  if (!alloc) throw new DomainError("CONFLICT", "no allocation");
  const ids = await findCandidateUnitIds(db, {
    variantId: slot.bookingItem.variantId,
    occ: { startsAt: alloc.startsAt, endsAt: alloc.endsAt },
    isInflatable: slot.bookingItem.product.isInflatable,
    excludeUnitIds: [slot.unitId],
  });
  const units = await db.costumeUnit.findMany({ where: { id: { in: ids.slice(0, 8) } }, select: { id: true, inventoryNumber: true } });
  if (units.length === 0) {
    await clearState(ui.chatId);
    return ui.send(`Вільних екземплярів цього розміру на ці дати немає (зараз: ${escapeHtml(slot.unit.inventoryNumber)}).`);
  }
  await setState(ui.chatId, { step: "reassignUnit", bookingId, slotId, unitIds: units.map((u) => u.id) });
  return ui.send(`Замість ${escapeHtml(slot.unit.inventoryNumber)}:`, {
    inline_keyboard: [...units.map((u, i) => [{ text: u.inventoryNumber, callback_data: `ru:${i}` }]), [{ text: "Автопідбір", callback_data: "ru:auto" }], CANCEL_ROW],
  });
}

type Draft = Array<{ variantId: string; label: string; qty: number }>;

function mergeDraft(draft: Draft, option: { variantId: string; label: string }): Draft {
  const existing = draft.find((d) => d.variantId === option.variantId);
  return existing ? draft.map((d) => (d === existing ? { ...d, qty: d.qty + 1 } : d)) : [...draft, { ...option, qty: 1 }];
}

async function showItemsEditor(bookingId: string, draft: Draft, ui: Ui) {
  const rows: InlineButton[][] = draft.map((d, i) => [
    { text: "➖", callback_data: `ci:-:${i}` },
    { text: `${d.label} × ${d.qty}`.slice(0, 40), callback_data: "ci:noop" },
    { text: "➕", callback_data: `ci:+:${i}` },
  ]);
  rows.push([{ text: "➕ Додати за SKU", callback_data: "ci:add" }]);
  rows.push([{ text: "💾 Зберегти", callback_data: "ci:save" }, ...CANCEL_ROW]);
  void bookingId;
  return ui.show("🧺 Склад бронювання. Змініть кількість або додайте позицію:", { inline_keyboard: rows });
}

async function onItemsEditor(op: string, arg: string | undefined, state: AdminState | null, actor: Actor, ui: Ui) {
  if (state?.step !== "items") return;
  let draft = state.draft;
  if (op === "-" || op === "+") {
    const i = Number(arg);
    draft = draft.map((d, k) => (k === i ? { ...d, qty: Math.max(0, d.qty + (op === "+" ? 1 : -1)) } : d)).filter((d) => d.qty > 0);
    await setState(ui.chatId, { ...state, draft });
    return showItemsEditor(state.bookingId, draft, ui);
  }
  if (op === "add") {
    await setState(ui.chatId, { step: "itemsSku", bookingId: state.bookingId, draft });
    return ui.send("Введіть SKU костюма або аксесуара:");
  }
  if (op === "save") {
    if (draft.length === 0) return ui.send("Склад не може бути порожнім. Щоб прибрати все — скасуйте бронювання.");
    const res = await changeBookingItems(actor, { bookingId: state.bookingId, items: draft.map((d) => ({ variantId: d.variantId, quantity: d.qty })) });
    await clearState(ui.chatId);
    await ui.show(`✅ Склад змінено. Оренда ${formatUAH(res.rentAmount)}, завдаток ${formatUAH(res.depositAmount)}.`);
    return showCard(state.bookingId, actor, ui, false);
  }
}

async function addItemBySku(text: string, state: Extract<AdminState, { step: "itemsSku" }>, ui: Ui) {
  const product = await getPrisma().product.findUnique({
    where: { sku: text.trim().toUpperCase() },
    include: { variants: { where: { isActive: true }, orderBy: { sortOrder: "asc" } } },
  });
  if (!product || product.status === "ARCHIVED" || product.variants.length === 0) return ui.send("SKU не знайдено. Спробуйте ще раз:");
  const name = (product.name as { uk?: string }).uk ?? product.sku;
  const options = product.variants.map((v) => ({ variantId: v.id, label: `${name} · ${v.sizeLabel}` }));
  if (options.length === 1) {
    const draft = mergeDraft(state.draft, options[0]!);
    await setState(ui.chatId, { step: "items", bookingId: state.bookingId, draft });
    return showItemsEditor(state.bookingId, draft, ui);
  }
  await setState(ui.chatId, { step: "itemsVariant", bookingId: state.bookingId, draft: state.draft, options });
  return ui.send("Оберіть розмір:", { inline_keyboard: [...options.map((o, i) => [{ text: o.label.slice(0, 60), callback_data: `civ:${i}` }]), CANCEL_ROW] });
}

// ───────────────────────────── Inspection ─────────────────────────────

const QUESTIONS: Array<{ key: string; text: string; inflatableOnly?: boolean }> = [
  { key: "c", text: "Комплектність повна?" },
  { key: "d", text: "Є забруднення?" },
  { key: "g", text: "Є пошкодження?" },
  { key: "b", text: "Вентилятор (blower) працює?", inflatableOnly: true },
  { key: "t", text: "Батарейний блок працює?", inflatableOnly: true },
];

async function startInspection(bookingId: string, unitId: string, ui: Ui) {
  const unit = await getPrisma().costumeUnit.findUniqueOrThrow({ where: { id: unitId }, include: { product: true } });
  const state: Extract<AdminState, { step: "inspect" }> = { step: "inspect", bookingId, unitId, inflatable: unit.product.isInflatable, answers: {} };
  await ui.send(`🔍 Огляд екземпляра <b>${escapeHtml(unit.inventoryNumber)}</b>`);
  return nextInspectionStep(state, null, ui);
}

async function nextInspectionStep(state: Extract<AdminState, { step: "inspect" }>, _actor: Actor | null, ui: Ui) {
  await setState(ui.chatId, state);
  const next = QUESTIONS.find((q) => (!q.inflatableOnly || state.inflatable) && !(q.key in state.answers));
  if (next) {
    return ui.send(next.text, {
      inline_keyboard: [[{ text: "Так", callback_data: `in:${next.key}:1` }, { text: "Ні", callback_data: `in:${next.key}:0` }], CANCEL_ROW],
    });
  }
  const a = state.answers;
  const clean = a.c === true && a.d === false && a.g === false && a.b !== false && a.t !== false;
  const rows: InlineButton[][] = [];
  if (clean) rows.push([{ text: "✅ Готовий до оренди", callback_data: "io:READY" }]);
  rows.push([{ text: "🧽 На чистку", callback_data: "io:CLEANING" }, { text: "🛠 У ремонт", callback_data: "io:REPAIR" }]);
  rows.push([{ text: "⚠️ Пошкоджено", callback_data: "io:DAMAGED" }, { text: "🗑 Списати", callback_data: "io:RETIRED" }]);
  rows.push(CANCEL_ROW);
  return ui.send("Рішення щодо екземпляра:", { inline_keyboard: rows });
}

async function finishInspection(
  state: { bookingId: string; unitId: string; inflatable: boolean; answers: Record<string, boolean | string> },
  outcome: "READY" | "CLEANING" | "REPAIR" | "DAMAGED" | "RETIRED",
  expectedReadyAt: Date | undefined,
  actor: Actor,
  ui: Ui,
) {
  const a = state.answers;
  const damage = typeof a.damage === "string" ? a.damage : undefined;
  const res = await inspectUnit(actor, {
    bookingId: state.bookingId,
    unitId: state.unitId,
    completenessOk: a.c === true,
    isDirty: a.d === true,
    isDamaged: a.g === true,
    damageDescription: damage ?? (outcome === "DAMAGED" ? "пошкоджено (без опису)" : undefined),
    blowerOk: state.inflatable && typeof a.b === "boolean" ? a.b : undefined,
    batteryOk: state.inflatable && typeof a.t === "boolean" ? a.t : undefined,
    outcome,
    expectedReadyAt,
  });
  await clearState(ui.chatId);
  await ui.send(res.completed ? "✅ Огляд завершено. Бронювання закрито." : "✅ Огляд збережено.");
  return showCard(state.bookingId, actor, ui, false);
}

// ───────────────────────────── Staff, photos ─────────────────────────────

async function onStaffAction(op: string, arg: string | undefined, state: AdminState | null, actor: Actor, self: StaffUser, ui: Ui) {
  if (!hasPermission(actor, Permission.STAFF_MANAGE)) throw new DomainError("FORBIDDEN", "staff");
  switch (op) {
    case "add":
      await setState(ui.chatId, { step: "staffName" });
      return ui.send("Імʼя нового співробітника:", { inline_keyboard: [CANCEL_ROW] });
    case "role": {
      if (state?.step !== "staffRole") return;
      const role = arg === "OWNER" ? "OWNER" : "STAFF";
      const permissions = arg === "FIN" ? [Permission.FINANCE] : [];
      const res = await createStaffAccount(actor, { name: state.name, role, permissions });
      await clearState(ui.chatId);
      return ui.show(
        `✅ Обліковий запис створено для <b>${escapeHtml(state.name)}</b>.\n\nЛогін: <code>${res.login}</code>\nПароль: <code>${res.password}</code>\n\nПередайте особисто (не в загальні чати). Співробітник відкриває цей бот, натискає Start і вводить логін та пароль. Пароль показано один раз — після передачі видаліть це повідомлення.`,
      );
    }
    case "reset":
      return ui.send("Видати новий пароль? Старий перестане діяти, співробітника буде відʼєднано від Telegram.", {
        inline_keyboard: [[{ text: "🔑 Так, новий пароль", callback_data: `stf:resetok:${arg}` }], CANCEL_ROW],
      });
    case "resetok": {
      const res = await resetStaffPassword(actor, { staffId: arg! });
      return ui.show(`🔑 Новий пароль.\nЛогін: <code>${res.login}</code>\nПароль: <code>${res.password}</code>\n\nПередайте особисто й видаліть це повідомлення.`);
    }
    case "off":
      if (arg === self.id) return;
      return ui.send("Вимкнути доступ цього співробітника? Він одразу втратить доступ до бота.", {
        inline_keyboard: [[{ text: "⛔ Так, вимкнути", callback_data: `stf:offok:${arg}` }], CANCEL_ROW],
      });
    case "offok":
      await deactivateStaff(actor, { staffId: arg! });
      await ui.show("⛔ Доступ вимкнено.");
      return showStaff(actor, ui);
    case "del":
      if (arg === self.id) return;
      return ui.send(
        "Видалити цього співробітника з команди назавжди? Доступ зникне одразу, логін звільниться. Історія замовлень і дій збережеться. Повернути можна лише новим обліковим записом.",
        { inline_keyboard: [[{ text: "🗑 Так, видалити", callback_data: `stf:delok:${arg}` }], CANCEL_ROW] },
      );
    case "delok":
      await deleteStaff(actor, { staffId: arg! });
      await ui.show("🗑 Співробітника видалено з команди.");
      return showStaff(actor, ui);
  }
}


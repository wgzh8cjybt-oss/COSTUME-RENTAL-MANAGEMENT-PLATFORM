import type { AnyReplyMarkup } from "@/server/integrations/telegram/bot-api";

/** What the client bot sends after the update's DB transaction has committed. */
export type Outgoing =
  | { kind: "message"; chatId: number; text: string; replyMarkup?: AnyReplyMarkup }
  | { kind: "answerCallback"; callbackId: string; text?: string }
  /** Greeting in a group: a button into the bot (deep link) and optional deletion after N minutes. */
  | { kind: "groupWelcome"; chatId: number; text: string; buttonText: string; deleteAfterMinutes: number };

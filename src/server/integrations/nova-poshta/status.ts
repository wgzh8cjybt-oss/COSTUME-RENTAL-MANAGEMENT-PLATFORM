import type { BusinessSettings } from "@/server/services/settings";

/**
 * Nova Poshta API connection (SPEC §12, D-078). The key lives only in the server environment
 * (`NOVA_POSHTA_API_KEY`, Railway Variables) and never reaches the browser. Waybills are created through
 * the API only when everything is in place; otherwise the panel says what is missing:
 * - NO_KEY — no key in the environment (TTN by hand, as before);
 * - NOT_CHECKED — the key is there, the owner has not pressed «Перевірити ключ» yet;
 * - ERROR — the last check failed (the answer of Nova Poshta is in the settings);
 * - SENDER_INCOMPLETE — checked, but the sender city / branch is not chosen from the Nova Poshta list;
 * - READY — waybills can be created by the button.
 */
export type NovaPoshtaApiStatus = "NO_KEY" | "NOT_CHECKED" | "ERROR" | "SENDER_INCOMPLETE" | "READY";

export function novaPoshtaApiStatus(np: BusinessSettings["novaPoshta"]): NovaPoshtaApiStatus {
  if (!process.env.NOVA_POSHTA_API_KEY?.trim()) return "NO_KEY";
  if (np.apiCheckError) return "ERROR";
  if (!np.apiCheckedAt || !np.senderCounterpartyRef || !np.senderContactRef) return "NOT_CHECKED";
  if (!np.senderCityRef || !np.senderWarehouseRef) return "SENDER_INCOMPLETE";
  return "READY";
}

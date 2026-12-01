/**
 * Nova Poshta API connection (SPEC §12, stage 7). The key lives only in the server environment
 * (`NOVA_POSHTA_API_KEY`, Railway Variables) and never reaches the browser. Creating waybills
 * through the API is not written yet: we wait for the owner's documentation pages (STAGES), so
 * even with a key the panel honestly says «підключення в роботі» instead of pretending.
 */
export type NovaPoshtaApiStatus = "NO_KEY" | "KEY_SET_NOT_CONNECTED";

export function novaPoshtaApiStatus(): NovaPoshtaApiStatus {
  // TODO(D-069): "CONNECTED" once NovaPoshtaService creates waybills from the draft.
  return process.env.NOVA_POSHTA_API_KEY?.trim() ? "KEY_SET_NOT_CONNECTED" : "NO_KEY";
}

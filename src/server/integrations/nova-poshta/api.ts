import { NovaPoshtaError, npCall } from "./client";

/**
 * Typed Nova Poshta calls (D-078), by the commonly known JSON API 2.0 format. TODO(D-078): check the field
 * names against the official documentation on the first real key. Values Nova Poshta returns are taken
 * as they are; nothing is filled in here.
 */
type Row = Record<string, unknown>;
const text = (v: unknown) => (v === undefined || v === null ? "" : String(v));

export type NpCity = { ref: string; name: string; area: string | null; warehouses: number | null };

/** Address.searchSettlements: the city reference for waybills is `DeliveryCity`. */
export async function searchCities(query: string, limit = 20): Promise<NpCity[]> {
  const data = await npCall<{ Addresses?: Row[] }>("Address", "searchSettlements", { CityName: query, Limit: String(limit), Page: "1" });
  return (data[0]?.Addresses ?? [])
    .map((a) => ({
      ref: text(a.DeliveryCity),
      name: text(a.Present) || text(a.MainDescription),
      area: text(a.Area) || null,
      warehouses: Number.isFinite(Number(a.Warehouses)) ? Number(a.Warehouses) : null,
    }))
    .filter((c) => c.ref && c.name);
}

export type NpWarehouse = { ref: string; name: string; number: string | null; kind: "BRANCH" | "POSTOMAT" | "OTHER" };

/** Address.getWarehouses: branches and parcel lockers (поштомати) of a city. */
export async function getWarehouses(cityRef: string, query: string, limit = 50): Promise<NpWarehouse[]> {
  const data = await npCall<Row>("Address", "getWarehouses", { CityRef: cityRef, FindByString: query, Limit: String(limit), Page: "1", Language: "UA" });
  return data
    .map((w) => ({
      ref: text(w.Ref),
      name: text(w.Description),
      number: text(w.Number) || null,
      kind: w.CategoryOfWarehouse === "Postomat" ? ("POSTOMAT" as const) : w.CategoryOfWarehouse === "Branch" ? ("BRANCH" as const) : ("OTHER" as const),
    }))
    .filter((w) => w.ref && w.name);
}

export type NpSenderAccount = { counterparty: { ref: string; name: string }; contacts: Array<{ ref: string; name: string; phones: string }> };

/** Counterparty.getCounterparties (Sender) + getCounterpartyContactPersons: whose key this is. */
export async function getSenderAccount(): Promise<NpSenderAccount> {
  const parties = await npCall<Row>("Counterparty", "getCounterparties", { CounterpartyProperty: "Sender", Page: "1" });
  const first = parties[0];
  if (!first?.Ref) throw new NovaPoshtaError("There is no sender in this Nova Poshta account", false);
  const contacts = await npCall<Row>("Counterparty", "getCounterpartyContactPersons", { Ref: text(first.Ref), Page: "1" });
  return {
    counterparty: { ref: text(first.Ref), name: text(first.Description) },
    contacts: contacts.map((c) => ({ ref: text(c.Ref), name: text(c.Description), phones: text(c.Phones) })).filter((c) => c.ref),
  };
}

export type NpPerson = { lastName: string; firstName: string; middleName: string; phone: string };

/** Counterparty.save: a private person as a recipient; returns it and its contact person. */
export async function createRecipient(p: NpPerson): Promise<{ counterpartyRef: string; contactRef: string }> {
  const data = await npCall<{ Ref?: string; ContactPerson?: { data?: Array<{ Ref?: string }> } }>("Counterparty", "save", {
    FirstName: p.firstName, MiddleName: p.middleName, LastName: p.lastName, Phone: p.phone, Email: "",
    CounterpartyType: "PrivatePerson", CounterpartyProperty: "Recipient",
  });
  const counterpartyRef = data[0]?.Ref;
  const contactRef = data[0]?.ContactPerson?.data?.[0]?.Ref;
  if (!counterpartyRef || !contactRef) throw new NovaPoshtaError("Nova Poshta did not return the recipient", true);
  return { counterpartyRef, contactRef };
}

export type NpCreated = { ref: string; number: string; costOnSite: number | null; estimatedDeliveryDate: string | null };

/** InternetDocument.save: creates the waybill; `IntDocNumber` is the TTN number. Cost comes in UAH. */
export async function saveInternetDocument(props: Record<string, unknown>): Promise<NpCreated> {
  const data = await npCall<Row>("InternetDocument", "save", props);
  const d = data[0];
  if (!d?.Ref || !d.IntDocNumber) throw new NovaPoshtaError("Nova Poshta did not return the waybill number", true);
  const cost = Number(d.CostOnSite);
  return {
    ref: text(d.Ref),
    number: text(d.IntDocNumber),
    costOnSite: d.CostOnSite !== undefined && Number.isFinite(cost) ? Math.round(cost * 100) : null,
    estimatedDeliveryDate: text(d.EstimatedDeliveryDate) || null,
  };
}

/** InternetDocument.getDocumentList: a waybill of ours found by the order number we put in it (after a failure). */
export async function findDocumentByClientNumber(clientNumber: string, from: string, to: string): Promise<{ ref: string; number: string } | null> {
  const data = await npCall<Row>("InternetDocument", "getDocumentList", { DateTimeFrom: from, DateTimeTo: to, GetFullList: "1" });
  const d = data.find((x) => text(x.InfoRegClientBarcodes) === clientNumber);
  return d?.Ref && d.IntDocNumber ? { ref: text(d.Ref), number: text(d.IntDocNumber) } : null;
}

/** InternetDocument.delete: cancels a waybill that was not handed in yet. */
export async function deleteInternetDocument(ref: string): Promise<void> {
  await npCall("InternetDocument", "delete", { DocumentRefs: ref });
}

export type NpTracking = { number: string; statusCode: string; status: string };

/** TrackingDocument.getStatusDocuments: up to 100 waybills per call; with a phone the status is complete. */
export async function trackDocuments(items: Array<{ number: string; phone: string | null }>): Promise<NpTracking[]> {
  const data = await npCall<Row>("TrackingDocument", "getStatusDocuments", {
    Documents: items.map((i) => ({ DocumentNumber: i.number, Phone: i.phone ?? "" })),
  });
  return data.map((d) => ({ number: text(d.Number), statusCode: text(d.StatusCode), status: text(d.Status) })).filter((t) => t.number);
}

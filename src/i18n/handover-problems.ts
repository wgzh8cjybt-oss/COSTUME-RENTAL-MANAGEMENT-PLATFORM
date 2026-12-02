/**
 * What a hand-over / shipment check found (D-092), in Ukrainian for staff and the owner — the same words in the
 * panel and in the admin bot. Pure: used on the server and in the browser.
 */
export type HandoverProblem =
  | { code: "UNIT_MISSING"; expected: string }
  | { code: "UNIT_WRONG"; entered: string }
  | { code: "UNIT_REPEATED"; entered: string }
  | { code: "WAYBILL_EMPTY" }
  | { code: "WAYBILL_WRONG"; entered: string; expected: string }
  | { code: "PHONE_EMPTY" }
  | { code: "PHONE_WRONG"; entered: string }
  | { code: "CUSTOMER_EMPTY" }
  | { code: "CUSTOMER_WRONG"; entered: string };

export function handoverProblemText(p: HandoverProblem): string {
  switch (p.code) {
    case "UNIT_MISSING": return `штуку ${p.expected} не перевірено — номера з її бирки немає`;
    case "UNIT_WRONG": return `${p.entered} — не з цього замовлення (не той костюм?)`;
    case "UNIT_REPEATED": return `${p.entered} введено двічі`;
    case "WAYBILL_EMPTY": return "не введено номер ТТН з наклейки на посилці";
    case "WAYBILL_WRONG": return `ТТН на посилці ${p.entered}, а в замовленні ${p.expected} — не та наклейка?`;
    case "PHONE_EMPTY": return "не введено 4 останні цифри телефону отримувача з наклейки";
    case "PHONE_WRONG": return `телефон на наклейці закінчується на ${p.entered} — не той отримувач`;
    case "CUSTOMER_EMPTY": return "не введено номер замовлення (або 4 цифри телефону), який назвав клієнт";
    case "CUSTOMER_WRONG": return `клієнт назвав ${p.entered} — це не номер цього замовлення і не його телефон (не той клієнт?)`;
  }
}

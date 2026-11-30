import { getPrisma } from "@/server/db/client";
import { withTransaction } from "@/server/db/tx";
import { notifyCustomer, Template } from "../notifications";
import { getSettings } from "../settings";

/**
 * Return reminders: the owner chooses any of 24 / 12 / 8 / 4 hours before the deadline.
 * Each threshold is sent at most once per booking (dedupe key). If several thresholds have
 * already passed (e.g. a short rental), only the latest one is sent — never a burst.
 */
const REMIND_STATUSES = ["SHIPPED_TO_CUSTOMER", "DELIVERED_TO_CUSTOMER", "RENTAL_ACTIVE", "RETURN_EXPECTED"] as const;

export async function enqueueReturnReminders(opts: { now?: Date } = {}): Promise<number> {
  const now = opts.now ?? new Date();
  const settings = await getSettings();
  const hours = settings.notifications.returnReminderHours;
  if (hours.length === 0) return 0;
  const maxAhead = new Date(now.getTime() + Math.max(...hours) * 3_600_000);
  const due = await getPrisma().booking.findMany({
    where: { status: { in: [...REMIND_STATUSES] }, returnDeadline: { gt: now, lte: maxAhead } },
    select: { id: true, number: true, customerId: true, returnDeadline: true },
  });
  let queued = 0;
  for (const b of due) {
    // Only rentals have a return deadline (a purchase never comes back, D-066).
    const deadline = b.returnDeadline;
    if (!deadline) continue;
    const passed = hours.filter((h) => deadline.getTime() - h * 3_600_000 <= now.getTime());
    if (passed.length === 0) continue;
    const h = Math.min(...passed);
    await withTransaction(async (tx) => {
      const before = await tx.notification.count({ where: { dedupeKey: `${Template.RETURN_REMINDER}:${b.id}:${h}h` } });
      await notifyCustomer(tx, {
        customerId: b.customerId, bookingId: b.id, template: Template.RETURN_REMINDER, eventKey: `${b.id}:${h}h`,
        payload: { number: b.number, hoursBefore: h },
      });
      if (before === 0) queued++;
    });
  }
  return queued;
}

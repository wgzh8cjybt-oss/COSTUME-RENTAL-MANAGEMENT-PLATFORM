import { z } from "zod";
import { withTransaction } from "@/server/db/tx";
import type { Actor } from "@/server/auth/actor";
import { authorize, Permission } from "@/server/auth/permissions";
import { DomainError } from "@/server/errors";
import { parseInput } from "@/server/validation";
import { audit } from "./audit";
import { notifyCustomer, Template } from "./notifications";

export const replyInput = z.object({
  supportMessageId: z.uuid(),
  text: z.string().trim().min(1).max(3500),
});

/**
 * Staff answer to a customer's «Підтримка» message (D-045). Stored in the append-only
 * conversation and delivered by the client bot through the notification outbox (with retries).
 */
export async function replyToSupport(actor: Actor, raw: z.input<typeof replyInput>) {
  const input = parseInput(replyInput, raw);
  await authorize(actor, Permission.BOOKINGS_MANAGE, "support.reply");
  return withTransaction(async (tx) => {
    const question = await tx.supportMessage.findUnique({ where: { id: input.supportMessageId } });
    if (!question || question.direction !== "IN") throw new DomainError("NOT_FOUND", "Customer message not found");
    const answer = await tx.supportMessage.create({
      data: {
        customerId: question.customerId, direction: "OUT", text: input.text,
        staffUserId: actor.type === "STAFF" ? actor.staffId : null,
      },
    });
    await notifyCustomer(tx, {
      customerId: question.customerId, template: Template.SUPPORT_REPLY, eventKey: answer.id, payload: { text: input.text },
    });
    await audit(tx, actor, "support.reply", { type: "SupportMessage", id: answer.id }, { questionId: question.id });
    return { messageId: answer.id };
  });
}

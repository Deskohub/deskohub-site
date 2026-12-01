import { Schema } from "effect";
import { workspaceReservationIdSchema } from "@/features/reservation/persistence-contracts";
import type { EmailKind } from "@/shared/backend/email/email-kind";

export const paidFulfillmentSource = "workspace-paid-fulfillment" as const;

const CustomerAccessEmailMetadata = Schema.Struct({
  source: Schema.Literal(paidFulfillmentSource),
  workspaceReservationId: workspaceReservationIdSchema,
});

/**
 * The customer confirmation. Its delivery reports settle the reservation's
 * fulfillment, and its idempotency keys derive from its category.
 */
export const customerAccessEmailKind: EmailKind<
  typeof CustomerAccessEmailMetadata.Type
> = {
  category: "workspace-paid-reservation-access",
  metadata: Schema.toStandardSchemaV1(CustomerAccessEmailMetadata),
};

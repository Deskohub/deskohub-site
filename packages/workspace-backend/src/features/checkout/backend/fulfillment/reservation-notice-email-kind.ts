import { workspaceReservationIdSchema } from "@deskohub/workspace-domain/features/reservation/persistence-contracts";
import type { EmailKind } from "@deskohub/workspace-domain/shared/email/email-kind";
import { Schema } from "effect";

const ReservationNoticeEmailMetadata = Schema.Struct({
  workspaceReservationId: workspaceReservationIdSchema,
  /**
   * The cancellation the email is about, as a tag can carry it: epoch
   * microseconds, the precision the database stores.
   */
  cancelledAtMicroseconds: Schema.String.check(Schema.isPattern(/^\d{1,17}$/)),
});

/**
 * The email telling a customer their cancelled reservation is restored. Its
 * delivery reports settle an email still recorded as owed.
 */
export const reservationRestorationEmailKind: EmailKind<
  typeof ReservationNoticeEmailMetadata.Type
> = {
  category: "workspace-reservation-restoration",
  metadata: Schema.toStandardSchemaV1(ReservationNoticeEmailMetadata),
};

export const toCancelledAtMicroseconds = (cancelledAt: Temporal.Instant) =>
  (cancelledAt.epochNanoseconds / 1000n).toString();

export const fromCancelledAtMicroseconds = (microseconds: string) =>
  Temporal.Instant.fromEpochNanoseconds(BigInt(microseconds) * 1000n);

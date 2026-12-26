import { and, eq, max } from "drizzle-orm";
import { Effect, Option } from "effect";
import { WorkspaceDatabase } from "../../../db/database.service";
import { customerEvents, workspaceReservations } from "../../../db/schema";
import {
  DeliveryReportError,
  deliveryReportHandler,
  ignoredDeliveryReport,
  processedDeliveryReport,
} from "../../../shared/backend/email/delivery-reports";
import {
  fromCancelledAtMicroseconds,
  reservationRestorationEmailKind,
} from "../../checkout/backend/fulfillment/reservation-notice-email-kind";
import { restorationEmailOwedCondition } from "../owed-restoration-email";

/**
 * A delivered restoration email is owed no more. The restore records it as it
 * sends, so this only settles one whose record was lost: the provider drops a
 * repeated email for a day only, and staff may send an owed one later. The
 * email has to be about the latest cancellation, since a later restore owes
 * its own.
 */
export const restorationEmailDeliveryReports = deliveryReportHandler(
  reservationRestorationEmailKind,
  ["email.delivered"],
  Effect.fnUntraced(function* (report) {
    if (Option.isNone(report.metadata)) {
      return ignoredDeliveryReport("metadata_missing");
    }
    const { cancelledAtMicroseconds, workspaceReservationId } =
      report.metadata.value;
    const { db } = yield* WorkspaceDatabase;
    const settled = yield* db
      .update(workspaceReservations)
      // Bookkeeping: the row's revision stays as it is.
      .set({ cancellationEmailSentAt: null })
      .where(
        and(
          eq(workspaceReservations.id, workspaceReservationId),
          restorationEmailOwedCondition,
          eq(
            db
              .select({ latest: max(customerEvents.occurredAt) })
              .from(customerEvents)
              .where(
                and(
                  eq(customerEvents.kind, "reservation-cancelled"),
                  eq(
                    customerEvents.workspaceReservationId,
                    workspaceReservationId
                  )
                )
              ),
            fromCancelledAtMicroseconds(cancelledAtMicroseconds)
          )
        )
      )
      .returning({ id: workspaceReservations.id })
      .pipe(
        Effect.mapError(
          (cause) =>
            new DeliveryReportError({
              errorCode: "restoration_email_delivery_record_failed",
              message: "Could not record the restoration email's delivery.",
              details: { workspaceReservationId },
              cause,
            })
        )
      );
    return settled.length > 0
      ? processedDeliveryReport
      : ignoredDeliveryReport("restoration_email_not_owed");
  })
);

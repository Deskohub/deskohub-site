import { Schema } from "effect";

export const uuidSchema = Schema.String.check(
  Schema.isPattern(
    /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/
  )
);

/**
 * A Workspace account id, as Better Auth assigns it. It carries the
 * Workspace's `CustomerAccountId` brand, so either side's ids pass unchanged.
 */
export const AdministrationAccountId = Schema.Trim.check(
  Schema.isNonEmpty(),
  Schema.isMaxLength(255)
)
  .pipe(Schema.brand("CustomerAccountId"))
  .annotate({
    identifier: "AdministrationAccountId",
    description: "Opaque Workspace account identifier.",
  });
export type AdministrationAccountId = typeof AdministrationAccountId.Type;

export const AdministrationWorkspaceReservationId = Schema.NonEmptyString.pipe(
  Schema.brand("WorkspaceReservationId")
).annotate({
  identifier: "WorkspaceReservationId",
  description: "Opaque identifier for a persisted Workspace reservation.",
});
export type AdministrationWorkspaceReservationId =
  typeof AdministrationWorkspaceReservationId.Type;

export const AdministrationPaymentAttemptId = Schema.NonEmptyString.pipe(
  Schema.brand("PaymentAttemptId")
).annotate({
  identifier: "PaymentAttemptId",
  description: "Opaque identifier for a persisted payment attempt.",
});
export type AdministrationPaymentAttemptId =
  typeof AdministrationPaymentAttemptId.Type;

export const AdministrationPassId = Schema.String.check(Schema.isUUID())
  .pipe(Schema.brand("OrderId"))
  .annotate({
    identifier: "AdministrationPassId",
    description: "Identifier of a pass and of the order that bought it.",
  });
export type AdministrationPassId = typeof AdministrationPassId.Type;

export const AdministrationNexiOrderId = Schema.NonEmptyString.pipe(
  Schema.brand("NexiOrderId")
).annotate({
  identifier: "NexiOrderId",
  description: "Opaque order identifier assigned by Nexi.",
});
export type AdministrationNexiOrderId = typeof AdministrationNexiOrderId.Type;

export const AdministrationNexiOperationId = Schema.NonEmptyString.pipe(
  Schema.brand("NexiOperationId")
).annotate({
  identifier: "NexiOperationId",
  description: "Opaque payment-operation identifier assigned by Nexi.",
});
export type AdministrationNexiOperationId =
  typeof AdministrationNexiOperationId.Type;

export const AdministrationDotyposCustomerId = Schema.NonEmptyString.pipe(
  Schema.brand("DotyposCustomerId")
).annotate({
  identifier: "DotyposCustomerId",
  description: "Opaque customer identifier assigned by Dotypos.",
});
export type AdministrationDotyposCustomerId =
  typeof AdministrationDotyposCustomerId.Type;

/**
 * `AdministrationDotyposCustomerId` as the website's pass contract reads it:
 * it trims the ID and refuses a blank one. The other contracts keep the ID as
 * sent, and released `dhw` binaries hold their schema.
 */
export const AdministrationTrimmedDotyposCustomerId = Schema.Trim.check(
  Schema.isNonEmpty()
)
  .pipe(Schema.brand("DotyposCustomerId"))
  .annotate({ identifier: "DotyposCustomerId" });

export const AdministrationDotyposReservationId = Schema.NonEmptyString.pipe(
  Schema.brand("DotyposReservationId")
).annotate({
  identifier: "DotyposReservationId",
  description: "Opaque reservation identifier assigned by Dotypos.",
});
export type AdministrationDotyposReservationId =
  typeof AdministrationDotyposReservationId.Type;

export const AdministrationDotyposTableId = Schema.NonEmptyString.pipe(
  Schema.brand("DotyposTableId")
).annotate({
  identifier: "DotyposTableId",
  description: "Opaque table identifier assigned by Dotypos.",
});
export type AdministrationDotyposTableId =
  typeof AdministrationDotyposTableId.Type;

/** `AdministrationDotyposTableId`, trimmed for the website's pass contract. */
export const AdministrationTrimmedDotyposTableId = Schema.Trim.check(
  Schema.isNonEmpty()
)
  .pipe(Schema.brand("DotyposTableId"))
  .annotate({ identifier: "DotyposTableId" });

export const AdministrationDotyposDiscountGroupId = Schema.NonEmptyString.pipe(
  Schema.brand("DotyposDiscountGroupId")
).annotate({
  identifier: "DotyposDiscountGroupId",
  description: "Opaque discount-group identifier assigned by Dotypos.",
});
export type AdministrationDotyposDiscountGroupId =
  typeof AdministrationDotyposDiscountGroupId.Type;

export const AdministrationDiscountApplicationId = Schema.NonEmptyString.pipe(
  Schema.brand("DiscountApplicationId")
).annotate({
  identifier: "DiscountApplicationId",
  description: "Opaque identifier for an immutable discount application.",
});
export type AdministrationDiscountApplicationId =
  typeof AdministrationDiscountApplicationId.Type;

export const AdministrationDiscountCodeClaimId = Schema.NonEmptyString.pipe(
  Schema.brand("DiscountCodeClaimId")
).annotate({
  identifier: "DiscountCodeClaimId",
  description: "Opaque identifier for a discount-code claim lifecycle.",
});
export type AdministrationDiscountCodeClaimId =
  typeof AdministrationDiscountCodeClaimId.Type;

export const AdministrationStoredDiscountId = uuidSchema
  .pipe(Schema.brand("DiscountId"))
  .pipe(Schema.brand("StoredDiscountId"))
  .annotate({ identifier: "StoredDiscountId" });
export type AdministrationStoredDiscountId =
  typeof AdministrationStoredDiscountId.Type;

export const AdministrationDiscountCodeId = Schema.NonEmptyString.pipe(
  Schema.brand("DiscountCodeId")
).annotate({ identifier: "DiscountCodeId" });
export type AdministrationDiscountCodeId =
  typeof AdministrationDiscountCodeId.Type;

export const AdministrationVoucherId = Schema.NonEmptyString.pipe(
  Schema.brand("VoucherId")
).annotate({ identifier: "VoucherId" });
export type AdministrationVoucherId = typeof AdministrationVoucherId.Type;

export const AdministrationVoucherClaimId = Schema.NonEmptyString.pipe(
  Schema.brand("VoucherClaimId")
).annotate({ identifier: "VoucherClaimId" });
export type AdministrationVoucherClaimId =
  typeof AdministrationVoucherClaimId.Type;

export const AdministrationGoogleCalendarEventId = Schema.NonEmptyString.pipe(
  Schema.brand("GoogleCalendarEventId")
).annotate({
  identifier: "GoogleCalendarEventId",
  description: "Opaque event identifier assigned by Google Calendar.",
});
export type AdministrationGoogleCalendarEventId =
  typeof AdministrationGoogleCalendarEventId.Type;

export const AdministrationGoogleCalendarICalUid = Schema.NonEmptyString.pipe(
  Schema.brand("GoogleCalendarICalUid")
).annotate({
  identifier: "GoogleCalendarICalUid",
  description: "iCalendar UID assigned to a Google Calendar event.",
});
export type AdministrationGoogleCalendarICalUid =
  typeof AdministrationGoogleCalendarICalUid.Type;

export const AdministrationInvoiceId = Schema.String.check(Schema.isUUID())
  .pipe(Schema.brand("AdministrationInvoiceId"))
  .annotate({ identifier: "AdministrationInvoiceId" });
export type AdministrationInvoiceId = typeof AdministrationInvoiceId.Type;

export const AdministrationCorrectiveDocumentId = Schema.String.check(
  Schema.isUUID()
)
  .pipe(Schema.brand("AdministrationCorrectiveDocumentId"))
  .annotate({ identifier: "AdministrationCorrectiveDocumentId" });
export type AdministrationCorrectiveDocumentId =
  typeof AdministrationCorrectiveDocumentId.Type;

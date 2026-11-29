import { Schema } from "effect";
import { workspaceSiteConstants } from "../../shared/utils/site-constants";
import {
  instantStringSchema,
  plainDateStringSchema,
} from "../../shared/utils/temporal";
import { getCurrentWorkspaceDate } from "./reservation-date";
import type { ReservationInterval } from "./reservation-interval-domain";
import { officeReservationKind } from "./reservation-kind";

export const makeOfficeSeatsSchema = (message?: string) =>
  Schema.Int.check(
    Schema.isGreaterThanOrEqualTo(
      1,
      message === undefined ? undefined : { message }
    )
  ).annotate({
    identifier: "OfficeSeats",
    description: "Total number of seats reserved in the office.",
  });

export const officeReservationDayCountSchema = Schema.Int.check(
  Schema.isGreaterThan(0)
).annotate({
  identifier: "OfficeReservationDayCount",
  description: "Inclusive number of whole calendar days reserved.",
});

export const workspaceOfficeProductIdentitySchema = Schema.Struct({
  kind: Schema.Literal(officeReservationKind),
  seats: makeOfficeSeatsSchema(),
  dayCount: officeReservationDayCountSchema,
});

export const workspaceOfficeProductTargetSchema = Schema.Struct({
  kind: workspaceOfficeProductIdentitySchema.fields.kind,
});

export const getOfficeReservationMaximumEndsOn = (
  today = getCurrentWorkspaceDate()
) => today.add({ months: 1 });

export type WorkspaceOfficeProductTarget =
  typeof workspaceOfficeProductTargetSchema.Type;

const decodeInstant = Schema.decodeSync(instantStringSchema);

export const getOfficeReservationIntervalInput = (reservation: {
  readonly startsOn: string;
  readonly endsOn: string;
}): ReservationInterval => ({
  startsAt: decodeInstant(
    Temporal.PlainDate.from(reservation.startsOn)
      .toZonedDateTime(workspaceSiteConstants.location.timeZone)
      .toInstant()
      .toString()
  ),
  endsAt: decodeInstant(
    Temporal.PlainDate.from(reservation.endsOn)
      .add({ days: 1 })
      .toZonedDateTime(workspaceSiteConstants.location.timeZone)
      .toInstant()
      .toString()
  ),
});

export const storedOfficeReservationDetailsSchema = Schema.Struct({
  kind: workspaceOfficeProductIdentitySchema.fields.kind,
  // Rows written before snapshots recorded the product, and rows the backfill
  // couldn't resolve, have neither field.
  seats: Schema.optionalKey(workspaceOfficeProductIdentitySchema.fields.seats),
  dayCount: Schema.optionalKey(
    workspaceOfficeProductIdentitySchema.fields.dayCount
  ),
}).annotate({
  identifier: "StoredOfficeReservationDetails",
  description:
    "App-owned office product identity without Dotypos-owned reservation facts.",
});

export type StoredOfficeReservationDetails =
  typeof storedOfficeReservationDetailsSchema.Type;

export const makeOfficeReservationRangeCheck = (
  message = "End date precedes the start date."
) =>
  Schema.makeFilter<{ readonly startsOn: string; readonly endsOn: string }>(
    ({ endsOn, startsOn }) =>
      startsOn === "" ||
      endsOn === "" ||
      endsOn >= startsOn || { path: ["endsOn"], issue: message }
  );

export const makeOfficeReservationDetailsSchema = (messages?: {
  readonly seats: string;
  readonly endBeforeStart: string;
}) =>
  Schema.Struct({
    kind: Schema.Literal(officeReservationKind),
    startsOn: plainDateStringSchema,
    endsOn: plainDateStringSchema,
    seats: makeOfficeSeatsSchema(messages?.seats),
  })
    .check(makeOfficeReservationRangeCheck(messages?.endBeforeStart))
    .annotate({
      identifier: "OfficeReservationDetails",
      description:
        "PII-free office reservation projection for external consumers.",
    });

type WorkspaceOfficeProductIdentity =
  typeof workspaceOfficeProductIdentitySchema.Type;

export const workspaceOfficeProductKeySchema = Schema.TemplateLiteral([
  workspaceOfficeProductIdentitySchema.fields.kind,
  ":",
  workspaceOfficeProductIdentitySchema.fields.seats,
  ":",
  workspaceOfficeProductIdentitySchema.fields.dayCount,
]);

export type WorkspaceOfficeProductKey =
  typeof workspaceOfficeProductKeySchema.Type;

export const getWorkspaceOfficeProductKey = (
  product: WorkspaceOfficeProductIdentity
): WorkspaceOfficeProductKey =>
  `${product.kind}:${product.seats}:${product.dayCount}`;

export const getWorkspaceOfficeProductIdentity = (
  product: Pick<WorkspaceOfficeProductIdentity, "seats" | "dayCount">
): WorkspaceOfficeProductIdentity =>
  workspaceOfficeProductIdentitySchema.make({
    kind: officeReservationKind,
    seats: product.seats,
    dayCount: product.dayCount,
  });

export const hasOfficeReservationEnded = (
  reservation: { readonly endsOn: string },
  now = Temporal.Now.instant()
) =>
  Temporal.Instant.compare(
    Temporal.PlainDate.from(reservation.endsOn)
      .add({ days: 1 })
      .toZonedDateTime(workspaceSiteConstants.location.timeZone)
      .toInstant(),
    now
  ) < 0;

import { Schema } from "effect";
import { workspaceSiteConstants } from "../../shared/utils/site-constants";
import { instantStringSchema } from "../../shared/utils/temporal";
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

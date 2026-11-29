import type { DotyposTableId } from "@deskohub/dotypos";
import {
  type DotyposCustomerId,
  type DotyposReservationId,
  type DotyposReservationStatus,
  DotyposService,
} from "@deskohub/dotypos";
import type { OrderId } from "@deskohub/workspace-domain/features/order/order";
import {
  formatPassDayMarker,
  readPassDayMarkers,
} from "@deskohub/workspace-domain/features/passes/pass-day-marker";
import { unlimitedPassDays } from "@deskohub/workspace-domain/features/passes/pass-offer";
import type { ReservationInterval } from "@deskohub/workspace-domain/features/reservation/reservation-interval";
import { workspaceSiteConstants } from "@deskohub/workspace-domain/shared/utils/site-constants";
import {
  getPlainDatesBetween,
  temporalInstantToDate,
} from "@deskohub/workspace-domain/shared/utils/temporal";
import { Effect } from "effect";
import { workspaceBookingSeatCount } from "../../checkout/backend/reservation/workspace-table-occupancy";

type UnlimitedPassDay = {
  readonly serviceDate: Temporal.PlainDate;
  readonly tableId: DotyposTableId;
  readonly interval: ReservationInterval;
};

type PassDayHold = {
  readonly passId: OrderId;
  readonly customerId: DotyposCustomerId;
  readonly day: UnlimitedPassDay;
  readonly generation: string | null;
};

/** Creates one NEW hold. The caller journals intent before sending it. */
export const createUnlimitedPassDayHold = Effect.fn(
  "createUnlimitedPassDayHold"
)(function* ({
  passId,
  customerId,
  day,
  generation,
  coffee,
  singleAttempt,
}: Omit<PassDayHold, "generation"> & {
  readonly generation: string;
  readonly coffee?: boolean;
  readonly singleAttempt?: true;
}) {
  const dotypos = yield* DotyposService;
  return yield* dotypos.createReservation({
    customerId,
    tableId: day.tableId,
    startDate: temporalInstantToDate(
      Temporal.Instant.from(day.interval.startsAt)
    ),
    endDate: temporalInstantToDate(Temporal.Instant.from(day.interval.endsAt)),
    seats: workspaceBookingSeatCount,
    status: "NEW",
    ...(singleAttempt && { singleAttempt }),
    note: [
      formatPassDayMarker(passId, day.serviceDate, generation),
      `Káva: ${coffee ? "ano" : "ne"}`,
    ].join("\n"),
  });
});

/** Changes status only while the provider version still names this exact pass-day booking. */
export const setUnlimitedPassDayHoldStatus = Effect.fn(
  "setUnlimitedPassDayHoldStatus"
)(function* (
  reservationId: DotyposReservationId,
  { customerId, day, generation, passId }: PassDayHold,
  status: "CONFIRMED" | "CANCELLED",
  expectedCurrentStatus?: DotyposReservationStatus
) {
  const dotypos = yield* DotyposService;
  const transition = {
    reservationId,
    status,
    expectedBooking: {
      customerId,
      tableId: day.tableId,
      seats: workspaceBookingSeatCount,
      startDate: temporalInstantToDate(
        Temporal.Instant.from(day.interval.startsAt)
      ),
      endDate: temporalInstantToDate(
        Temporal.Instant.from(day.interval.endsAt)
      ),
    },
    expectedNoteLine: formatPassDayMarker(passId, day.serviceDate, generation),
  };
  return yield* dotypos.setReservationStatusIfMatches(
    expectedCurrentStatus === undefined
      ? transition
      : { ...transition, expectedCurrentStatus }
  );
});

/** Lists the pass's marked records, including cancelled holds for settlement. */
export const listUnlimitedPassDayHolds = Effect.fn("listUnlimitedPassDayHolds")(
  function* (input: {
    readonly passId: OrderId;
    readonly customerId: DotyposCustomerId;
    readonly startDate: Temporal.PlainDate;
    readonly endsBefore?: Temporal.PlainDate;
  }) {
    const dotypos = yield* DotyposService;
    const timeZone = workspaceSiteConstants.location.timeZone;
    const endsBefore =
      input.endsBefore ?? input.startDate.add({ days: unlimitedPassDays });
    const records = yield* dotypos.listReservations({
      customerId: input.customerId,
      startsAtOrAfter: input.startDate
        .toZonedDateTime(timeZone)
        .toInstant()
        .toString(),
      startsBefore: endsBefore.toZonedDateTime(timeZone).toInstant().toString(),
    });
    const markers = new Set(
      getPlainDatesBetween(
        input.startDate,
        endsBefore.subtract({ days: 1 })
      ).map((date) => formatPassDayMarker(input.passId, date, null))
    );
    return records.filter(
      (record) =>
        record._customerId === input.customerId &&
        readPassDayMarkers(record.note).some((marker) => {
          const [pass, date] = marker.split("/");
          return markers.has(`${pass}/${date}`);
        })
    );
  }
);

export {
  hasUnlimitedPassDayMarker,
  matchesUnlimitedPassDayHold,
} from "@deskohub/workspace-backend/features/passes/backend/match-unlimited-pass-day-hold";

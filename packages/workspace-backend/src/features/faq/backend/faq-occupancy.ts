import {
  type DotyposReservation,
  type DotyposReservationId,
  DotyposService,
  type DotyposTable,
  type DotyposTableId,
} from "@deskohub/dotypos";
import { workspaceSiteConstants } from "@deskohub/workspace-domain/shared/utils/site-constants";
import { currentInstant } from "@deskohub/workspace-domain/shared/utils/temporal";
import { Data, Duration, Effect, Option, Schema } from "effect";
import { decodeBookedReservation } from "../../reservation/backend/booked-reservation";

const coworkTableTagPrefix = "cowork:";

const positiveIntegerSeatCountSchema = Schema.FiniteFromString.pipe(
  Schema.check(Schema.isInt(), Schema.isGreaterThan(0))
);

const decodeSeatCount = Schema.decodeUnknownEffect(
  positiveIntegerSeatCountSchema
);

interface PreviousCompleteMonth {
  readonly startsAt: Temporal.Instant;
  readonly endsAt: Temporal.Instant;
  readonly days: number;
}

interface FaqOccupancyStatsInput {
  readonly reservations: readonly DotyposReservation[];
  readonly tables: readonly DotyposTable[];
  readonly now?: Temporal.Instant;
}

/** Last complete month's cowork occupancy, as the FAQ quotes it. */
export interface FaqOccupancyStats {
  readonly averageReservationsPerDay: number;
  readonly coworkSeatCapacity: number;
}

class FaqOccupancyError extends Data.TaggedError("FaqOccupancyError")<{
  readonly message: string;
  readonly cause?: unknown;
}> {}

export const getFaqOccupancyStats = Effect.fn("getFaqOccupancyStats")(
  function* ({
    reservations,
    tables,
    now = Temporal.Now.instant(),
  }: FaqOccupancyStatsInput) {
    const month = getPreviousCompleteMonth(now);
    const coworkTableIds = getCoworkTableIds(tables);
    const coworkSeatCapacity = yield* getCoworkSeatCapacity(tables);
    const reservationIds = new Set<DotyposReservationId>();

    for (const reservation of reservations) {
      if (reservation.status !== "CONFIRMED") continue;

      const tableId = reservation._tableId;
      if (!tableId || !coworkTableIds.has(tableId)) continue;

      const startsAt = yield* getConfirmedCoworkReservationStart(reservation);
      if (
        Temporal.Instant.compare(startsAt, month.startsAt) < 0 ||
        Temporal.Instant.compare(startsAt, month.endsAt) >= 0
      ) {
        continue;
      }

      reservationIds.add(reservation.id);
    }

    return {
      averageReservationsPerDay:
        Math.round((reservationIds.size / month.days) * 10) / 10,
      coworkSeatCapacity,
    };
  }
);

/**
 * How long the Dotypos reads may run: a month of reservations pages through
 * Dotypos with only a per-page timeout, and the FAQ page stops waiting at 15
 * seconds, so the read gives up just before that.
 */
const faqOccupancyReadDeadline = Duration.seconds(12);

/**
 * Reads Dotypos tables and the reservations starting in the last complete
 * Prague month, and derives the FAQ's occupancy stats from them.
 */
export const readFaqOccupancyStats = Effect.fn("FaqOccupancy.read")(
  function* () {
    const now = yield* currentInstant;
    const month = getPreviousCompleteMonth(now);
    const dotypos = yield* DotyposService;
    const [tables, reservations] = yield* Effect.all(
      [
        dotypos.getTables(),
        dotypos.listReservations({
          startsAtOrAfter: month.startsAt.toString(),
          startsBefore: month.endsAt.toString(),
        }),
      ],
      { concurrency: "unbounded" }
    ).pipe(
      Effect.timeoutOrElse({
        duration: faqOccupancyReadDeadline,
        orElse: () =>
          Effect.fail(
            new FaqOccupancyError({
              message:
                "Dotypos reads for the FAQ occupancy outlasted their deadline.",
            })
          ),
      })
    );

    return yield* getFaqOccupancyStats({ now, reservations, tables });
  }
);

const getPreviousCompleteMonth = (
  now: Temporal.Instant
): PreviousCompleteMonth => {
  const timeZone = workspaceSiteConstants.location.timeZone;
  const localNow = now.toZonedDateTimeISO(timeZone);
  const currentMonthStart = Temporal.PlainDate.from({
    year: localNow.year,
    month: localNow.month,
    day: 1,
  });
  const previousMonthStart = currentMonthStart.subtract({ months: 1 });

  return {
    startsAt: previousMonthStart.toZonedDateTime({ timeZone }).toInstant(),
    endsAt: currentMonthStart.toZonedDateTime({ timeZone }).toInstant(),
    days: previousMonthStart.daysInMonth,
  };
};

const getCoworkTableIds = (tables: readonly DotyposTable[]) =>
  new Set(tables.filter(hasCoworkTableTag).map((table) => table.id));

const getCoworkSeatCapacity = Effect.fn("getCoworkSeatCapacity")(function* (
  tables: readonly DotyposTable[]
) {
  const seatsByTableId = new Map<DotyposTableId, number>();
  let capacity = 0;

  for (const table of tables) {
    if (!hasCoworkTableTag(table)) continue;

    const tableId = table.id;
    const seats = yield* decodeRelevantTableSeats(table);
    const existingSeats = seatsByTableId.get(tableId);

    if (existingSeats !== undefined) {
      if (existingSeats !== seats) {
        return yield* new FaqOccupancyError({
          message:
            "Cowork-tagged Dotypos tables with the same ID have conflicting seat capacities.",
        });
      }
      continue;
    }

    const nextCapacity = capacity + seats;
    if (!Number.isSafeInteger(nextCapacity)) {
      return yield* new FaqOccupancyError({
        message: "Cowork-tagged Dotypos table capacity is too large.",
      });
    }

    seatsByTableId.set(tableId, seats);
    capacity = nextCapacity;
  }

  return capacity;
});

const hasCoworkTableTag = (table: DotyposTable) =>
  table.tags?.some((tag) => tag.startsWith(coworkTableTagPrefix)) ?? false;

const decodeRelevantTableSeats = (table: DotyposTable) =>
  decodeSeatCount(table.seats).pipe(
    Effect.mapError(
      (cause) =>
        new FaqOccupancyError({
          message: "Cowork-tagged Dotypos table has an invalid seat capacity.",
          cause,
        })
    ),
    Effect.flatMap((seats) =>
      Number.isSafeInteger(seats)
        ? Effect.succeed(seats)
        : Effect.fail(
            new FaqOccupancyError({
              message:
                "Cowork-tagged Dotypos table has an invalid seat capacity.",
            })
          )
    )
  );

/** A confirmed cowork reservation without a readable interval fails the stats. */
const getConfirmedCoworkReservationStart = Effect.fn(
  "getConfirmedCoworkReservationStart"
)(function* (reservation: DotyposReservation) {
  const interval = decodeBookedReservation(reservation).interval;
  if (Option.isNone(interval)) {
    return yield* new FaqOccupancyError({
      message: "Confirmed cowork Dotypos reservation has an invalid interval.",
    });
  }

  return interval.value.startsAt;
});

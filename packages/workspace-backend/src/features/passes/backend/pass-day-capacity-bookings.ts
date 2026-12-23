import type {
  DotyposReservation,
  DotyposReservationId,
  DotyposService,
} from "@deskohub/dotypos";
import type { ReservationRecord } from "@deskohub/workspace-backend/features/reservation/backend/reservation-record";
import type { OrderId } from "@deskohub/workspace-domain/features/order/order";
import { readPassDayMarkers } from "@deskohub/workspace-domain/features/passes/pass-day-marker";
import { getCoworkReservationInterval } from "@deskohub/workspace-domain/features/reservation/cowork-reservation-time";
import { Effect, Array as EffectArray, Option } from "effect";
import {
  getOccupancyWindow,
  type TableBooking,
  toTableBookings,
  workspaceBookingSeatCount,
} from "../../checkout/backend/reservation/workspace-table-occupancy";
import { decodeBookedReservation } from "../../reservation/backend/booked-reservation";
import {
  getUnobservedOpenSpaceMoveBookings,
  isTeamTableCapacityClaim,
  type LocalTableCapacityClaim,
} from "../../reservation/backend/open-space-move-capacity";
import { matchesUnlimitedPassDayHold } from "./match-unlimited-pass-day-hold";
import type {
  recordAmbiguousPassDayHolds,
  UnboundPassDayHold,
} from "./pass-day-hold-ownership";
import type { PendingPassDayCapacity } from "./pending-pass-day-capacity";

type CapacityReservation = ReservationRecord &
  Pick<DotyposReservation, "_customerId" | "note">;

/**
 * Dotypos says where an attached booking sits. A local claim stands in for a
 * booking that isn't attached yet, for a pass day the records omit, and for the
 * table of a pass day staff left without one. Read the claims before the
 * records, then pass both through `locateOmittedPassDays`.
 */
export const getCapacityInventory = (
  records: readonly CapacityReservation[],
  claims: {
    readonly passDayIntents: readonly PendingPassDayCapacity[];
    readonly localTableClaims: readonly LocalTableCapacityClaim[];
    /** Which of the records are attached Team Tables. */
    readonly teamTableReservationIds: ReadonlySet<DotyposReservationId>;
  },
  supersededOrderIds?: ReadonlySet<OrderId>
) => {
  const passDays = getPassDayCapacityInventory(
    records,
    claims.passDayIntents,
    supersededOrderIds
  );
  return {
    records: passDays.records,
    exclusiveBookings: [
      ...claims.localTableClaims.filter(isTeamTableCapacityClaim),
      ...toTableBookings(
        records.filter(({ id }) => claims.teamTableReservationIds.has(id))
      ).map((booking) => ({ ...booking, exclusive: true as const })),
    ],
    unobservedBookings: [
      ...passDays.unobservedBookings,
      ...getUnobservedOpenSpaceMoveBookings(
        claims.localTableClaims.filter(
          (claim) => !isTeamTableCapacityClaim(claim)
        ),
        records
      ),
    ],
  };
};

export const getBookingsWithCapacityClaims = (
  ...input: Parameters<typeof getCapacityInventory>
): readonly TableBooking[] => {
  const { records, unobservedBookings, exclusiveBookings } =
    getCapacityInventory(...input);
  return [
    ...toTableBookings(records),
    ...unobservedBookings,
    ...exclusiveBookings,
  ];
};

const providerHold = ({
  passId,
  serviceDate,
  tableId,
  customerId,
  tier,
  holdGeneration,
}: PendingPassDayCapacity) => ({
  passId,
  customerId,
  generation: holdGeneration,
  day: {
    serviceDate: Temporal.PlainDate.from(serviceDate),
    tableId,
    interval: getCoworkReservationInterval(
      tier === "open-space" ? tier : "reserved-desk",
      serviceDate
    ),
  },
});

const matchingProviderHolds = (
  reservations: readonly CapacityReservation[],
  intent: PendingPassDayCapacity,
  hold: ReturnType<typeof providerHold>
) =>
  EffectArray.dedupeWith(
    reservations.filter(
      (record) =>
        (record.status === "NEW" || record.status === "CONFIRMED") &&
        (intent.providerReservationId === null
          ? matchesUnlimitedPassDayHold(record, hold)
          : intent.providerReservationId === record.id)
    ),
    (left, right) => left.id === right.id
  );

/**
 * An attached pass day the listed records omit may have been moved or
 * cancelled by staff, or the list may be wrong. Reads those days by number and
 * drops the claim only of a day that is really elsewhere, so a day Dotypos
 * can't account for keeps its seat.
 */
export const locateOmittedPassDays = Effect.fnUntraced(function* <
  Reservation extends CapacityReservation,
>(
  readByIds: DotyposService["Service"]["getReservationsByIds"],
  records: readonly Reservation[],
  intents: readonly PendingPassDayCapacity[]
) {
  const listed = new Set(
    records.flatMap(({ id, status }) =>
      status === "NEW" || status === "CONFIRMED" ? [id] : []
    )
  );
  const omitted = intents.flatMap(({ moveClaim, providerReservationId: id }) =>
    // A move keeps its seat until it settles.
    !moveClaim && id && !listed.has(id) ? [id] : []
  );
  if (omitted.length === 0) return { records, intents };
  const located = yield* readByIds(omitted, { concurrency: 1 }).pipe(
    Effect.catch((error) =>
      Effect.logWarning("Omitted pass days could not be read", {
        error,
      }).pipe(Effect.as(new Map<DotyposReservationId, DotyposReservation>()))
    )
  );
  const departed = new Set<DotyposReservationId | null>();
  const present: DotyposReservation[] = [];
  for (const intent of intents) {
    const record =
      intent.providerReservationId &&
      !listed.has(intent.providerReservationId) &&
      located.get(intent.providerReservationId);
    if (!record || intent.moveClaim) continue;
    const day = getOccupancyWindow(providerHold(intent).day.interval);
    const { start, end } = decodeBookedReservation(record);
    const isElsewhere =
      record.status === "CANCELLED" ||
      Option.exists(
        Option.all({ start, end }),
        (booked) =>
          booked.start.epochMilliseconds >= day.endsAt ||
          booked.end.epochMilliseconds <= day.startsAt
      );
    if (isElsewhere) departed.add(record.id);
    else present.push(record);
  }
  return {
    records: [...records, ...present],
    intents: intents.filter(
      ({ moveClaim, providerReservationId }) =>
        moveClaim || !departed.has(providerReservationId)
    ),
  };
});

/**
 * Reads the bookings and which of them are attached pass days and Team Tables.
 * Preserves an observed ambiguity even if a sibling lookup fails.
 */
export const observeCapacityInventory = <
  Reservation extends CapacityReservation,
  E,
  R,
  TeamTableError,
>(
  repository: {
    readonly selectTeamTableDotyposReservationIds: (
      ids: readonly DotyposReservationId[]
    ) => Effect.Effect<readonly DotyposReservationId[], TeamTableError>;
    readonly recordAmbiguousPassDayHolds: (
      holds: readonly UnboundPassDayHold[]
    ) => ReturnType<typeof recordAmbiguousPassDayHolds>;
  },
  readReservationsByIds: DotyposService["Service"]["getReservationsByIds"],
  readReservations: Effect.Effect<readonly Reservation[], E, R>,
  claimedDays: readonly PendingPassDayCapacity[]
) =>
  Effect.uninterruptibleMask(
    Effect.fnUntraced(function* (restore) {
      const { records: reservations, intents } = yield* restore(
        Effect.flatMap(readReservations, (records) =>
          locateOmittedPassDays(readReservationsByIds, records, claimedDays)
        )
      );
      const ambiguous: UnboundPassDayHold[] = [];
      const passDayIntents = intents.map((intent) => {
        const { passId, serviceDate, holdGeneration, holdRequestedAt } = intent;
        if (
          intent.moveClaim ||
          !holdRequestedAt ||
          intent.providerReservationId ||
          intent.holdAmbiguous ||
          matchingProviderHolds(reservations, intent, providerHold(intent))
            .length < 2
        ) {
          return intent;
        }
        ambiguous.push({
          passId,
          serviceDate,
          holdGeneration,
          holdRequestedAt,
        });
        return { ...intent, holdAmbiguous: true };
      });
      if (ambiguous.length > 0) {
        yield* repository.recordAmbiguousPassDayHolds(ambiguous);
      }
      const teamTableReservationIds = new Set(
        yield* restore(
          repository.selectTeamTableDotyposReservationIds(
            reservations.map(({ id }) => id)
          )
        )
      );
      return { reservations, passDayIntents, teamTableReservationIds };
    })
  );

/** A creating pass day already holds capacity, even before Dotypos lists it. */
const getPassDayCapacityInventory = (
  reservations: readonly CapacityReservation[],
  intents: readonly PendingPassDayCapacity[],
  supersededOrderIds?: ReadonlySet<OrderId>
) => {
  const attachedIds = new Set(
    intents.map(({ providerReservationId }) => providerReservationId)
  );
  const passDayIds = new Set(
    reservations.flatMap((record) =>
      record.unlimitedPassDay ||
      attachedIds.has(record.id) ||
      readPassDayMarkers(record.note).length > 0
        ? [record.id]
        : []
    )
  );
  const countedPassDayIds = new Set<CapacityReservation["id"]>();
  // Match local claims against the same provider records counted in occupancy.
  const activeReservations = reservations.filter((record) => {
    if (record.status !== "NEW" && record.status !== "CONFIRMED") return false;
    if (!passDayIds.has(record.id)) return true;
    if (countedPassDayIds.has(record.id)) return false;
    countedPassDayIds.add(record.id);
    return true;
  });
  const claims = intents.map((intent) => {
    const hold = providerHold(intent);
    const requested =
      intent.holdRequestedAt !== null || intent.providerReservationId !== null;
    const matches =
      !intent.holdAmbiguous && requested
        ? matchingProviderHolds(activeReservations, intent, hold)
        : [];
    const visible = matches.length === 1 ? matches[0] : undefined;
    // The member can still enter after staff clear the day's table, so it
    // keeps its last known table until staff set another.
    const [tableless] =
      visible && !visible._tableId
        ? toTableBookings([{ ...visible, _tableId: intent.tableId }])
        : [];
    return {
      passId: intent.passId,
      tableless,
      canSupersede:
        !intent.moveClaim &&
        !intent.holdAmbiguous &&
        (!requested || intent.providerReservationId !== null),
      visible,
      booking: {
        ...getOccupancyWindow(hold.day.interval),
        tableId: intent.tableId,
        seats: workspaceBookingSeatCount,
      },
    };
  });
  const excluded = new Set(
    claims.flatMap((claim) =>
      supersededOrderIds?.has(claim.passId) &&
      claim.canSupersede &&
      claim.visible
        ? [claim.visible.id]
        : []
    )
  );
  const localBookings = claims.flatMap((claim) => {
    if (supersededOrderIds?.has(claim.passId) && claim.canSupersede) return [];
    if (!claim.visible) return [claim.booking];
    return claim.tableless ? [claim.tableless] : [];
  });
  return {
    records: activeReservations.filter((record) => !excluded.has(record.id)),
    unobservedBookings: localBookings,
  };
};

export const getBookingsWithPassDayIntents = (
  ...input: Parameters<typeof getPassDayCapacityInventory>
): readonly TableBooking[] => {
  const { records, unobservedBookings } = getPassDayCapacityInventory(...input);
  return [...toTableBookings(records), ...unobservedBookings];
};

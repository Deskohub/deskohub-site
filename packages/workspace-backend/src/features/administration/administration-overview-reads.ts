import {
  type DotyposCustomer,
  type DotyposCustomerId,
  type DotyposReservation,
  type DotyposReservationId,
  DotyposService,
} from "@deskohub/dotypos";
import {
  type AdministrationReservationDateRange,
  getAdministrationOverviewDateRanges,
} from "@deskohub/workspace-domain/features/administration/reservation-date-range";
import { getCurrentWorkspaceDate } from "@deskohub/workspace-domain/features/reservation/reservation-date";
import { passControlFlowThrough } from "@deskohub/workspace-domain/shared/backend/control-flow-passthrough";
import { workspaceSiteConstants } from "@deskohub/workspace-domain/shared/utils/site-constants";
import { instantStringSchema } from "@deskohub/workspace-domain/shared/utils/temporal";
import { isNotNull } from "drizzle-orm";
import { DateTime, Effect, Option, Schema } from "effect";
import { WorkspaceDatabase } from "../../db/database.service";
import {
  type WorkspaceReservationRow,
  workspaceReservations,
} from "../../db/schema";
import { loadEarlySetupDetails } from "../reservation/backend/early-setup-details";
import {
  type AdministrationCustomerSummary,
  type AdministrationReservationActivity,
  getReservationActivityRange,
} from "./administration-read-core";
import { AdministrationCustomerDirectory } from "./customer-directory.service";
import { describeAdministrationCustomer } from "./customer-identity";
import {
  type EarlySetupDetailsById,
  getAdministrationReservationHeldRangeBounds,
  getBookedStart,
  getEarlySetupDetails,
  getReservationDate,
  isAdministrationDateInRange,
} from "./reservation-booked-date";
import { isCompletedReservation } from "./reservation-status";
import { reservationRecordFactsSelection } from "./reservation-status-facts";

export type AdministrationOverviewMetric = {
  readonly completed: number;
  readonly unavailable: boolean;
  readonly value: number;
};

type AdministrationCustomerOverviewMetric = {
  readonly customers: readonly Pick<
    AdministrationCustomerSummary,
    "customer" | "customerId"
  >[];
  readonly unavailable: boolean;
  readonly value: number;
};

type AdministrationReservationOverview = {
  readonly ranges: ReturnType<typeof getAdministrationOverviewDateRanges>;
  readonly today: AdministrationOverviewMetric;
  readonly upcoming: AdministrationOverviewMetric;
  readonly lastSevenDays: AdministrationOverviewMetric;
};

export type AdministrationOverview = AdministrationReservationOverview & {
  readonly uniqueCustomers: AdministrationCustomerOverviewMetric;
  readonly newCustomers: AdministrationCustomerOverviewMetric;
};

type AdministrationOverviewRow = Pick<
  WorkspaceReservationRow,
  | "failureCode"
  | "fulfilledAt"
  | "fulfillmentState"
  | "paymentState"
  | "reservationState"
> & {
  readonly id: DotyposReservationId | null;
  readonly customerId: DotyposCustomerId;
  readonly withdrawn: boolean;
};

/**
 * Linked Dotypos bookings booked in a range, with the stored details of the
 * early-setup meeting rooms among them.
 */
type AdministrationLinkedBookings = {
  readonly items: readonly DotyposReservation[];
  readonly earlySetupDetails: EarlySetupDetailsById;
};

export type AdministrationOverviewSource = {
  readonly currentDate: Temporal.PlainDate;
  readonly ranges: ReturnType<typeof getAdministrationOverviewDateRanges>;
  readonly reservations:
    | ({ readonly kind: "available" } & AdministrationLinkedBookings)
    | { readonly kind: "unavailable" };
  readonly rows: readonly AdministrationOverviewRow[];
};

const decodeInstantString = Schema.decodeUnknownOption(instantStringSchema);

const isReservationInRange = (
  reservation: DotyposReservation,
  range: AdministrationReservationDateRange,
  earlySetupDetails: EarlySetupDetailsById
) =>
  isAdministrationDateInRange(
    getReservationDate(
      reservation,
      getEarlySetupDetails(reservation, earlySetupDetails)
    ),
    range
  );

const countLinkedReservations = (input: {
  readonly linkedReservationIds: ReadonlySet<DotyposReservationId>;
  readonly range: AdministrationReservationDateRange;
  readonly reservations: readonly DotyposReservation[];
  readonly earlySetupDetails: EarlySetupDetailsById;
  readonly status?: DotyposReservation["status"];
}) =>
  new Set(
    input.reservations.flatMap((reservation) => {
      const id = reservation.id;
      return input.linkedReservationIds.has(id) &&
        isReservationInRange(
          reservation,
          input.range,
          input.earlySetupDetails
        ) &&
        (!input.status || reservation.status === input.status)
        ? [id]
        : [];
    })
  ).size;

const getDateRangeBounds = (startDate: string, endDate: string) => {
  const start = Temporal.PlainDate.from(startDate).toZonedDateTime({
    plainTime: Temporal.PlainTime.from("00:00"),
    timeZone: workspaceSiteConstants.location.timeZone,
  });
  const end = Temporal.PlainDate.from(endDate).toZonedDateTime({
    plainTime: Temporal.PlainTime.from("00:00"),
    timeZone: workspaceSiteConstants.location.timeZone,
  });
  return {
    startsAtOrAfter: start.toInstant().toString(),
    startsBefore: end.toInstant().toString(),
  };
};

export const makeAdministrationOverviewReads = Effect.gen(function* () {
  const { db } = yield* WorkspaceDatabase;
  const dotypos = yield* DotyposService;
  const customerDirectory = yield* AdministrationCustomerDirectory;

  /**
   * Counts every live booking in the activity range that a Workspace
   * reservation links, whatever its Dotypos status or Workspace lifecycle,
   * as the Overview reservation total does.
   */
  const loadReservationActivity = Effect.fn(
    "AdministrationService.loadReservationActivity"
  )(function* () {
    const { from, to } = getReservationActivityRange();
    const range = { from: from.toString(), to: to.toString() };
    const linkedRows = yield* db
      .select({ id: workspaceReservations.dotyposReservationId })
      .from(workspaceReservations)
      .where(isNotNull(workspaceReservations.dotyposReservationId))
      .pipe(
        Effect.tap((rows) =>
          Effect.annotateCurrentSpan({ linkedRowCount: rows.length })
        ),
        Effect.withSpan(
          "AdministrationService.loadReservationActivity.databaseLinkage"
        )
      );
    const reservations = yield* listLinkedBookings(
      linkedRows.flatMap(({ id }) => (id ? [id] : [])),
      range
    ).pipe(
      Effect.catch(
        passControlFlowThrough((cause) => {
          return Effect.logWarning("Reservation activity unavailable", {
            cause,
            ...range,
          }).pipe(Effect.as(null));
        })
      ),
      Effect.tap((bookings) =>
        Effect.annotateCurrentSpan({
          reservationCount: bookings?.items.length ?? 0,
          unavailable: bookings === null,
        })
      ),
      Effect.withSpan(
        "AdministrationService.loadReservationActivity.reservationProvider"
      )
    );

    if (!reservations) {
      return {
        ...range,
        dates: null,
      } satisfies AdministrationReservationActivity;
    }

    const countByDate = new Map<string, number>();
    for (const reservation of reservations.items) {
      const date = getReservationDate(
        reservation,
        getEarlySetupDetails(reservation, reservations.earlySetupDetails)
      );
      countByDate.set(date, (countByDate.get(date) ?? 0) + 1);
    }

    return {
      ...range,
      dates: [...countByDate]
        .map(([date, count]) => ({ date, count }))
        .toSorted((left, right) => left.date.localeCompare(right.date)),
    } satisfies AdministrationReservationActivity;
  });

  const loadOverviewSource = Effect.fn(
    "AdministrationService.loadOverviewSource"
  )(function* () {
    const currentDate = getCurrentWorkspaceDate();
    const ranges = getAdministrationOverviewDateRanges(currentDate);
    const overviewRange = {
      from: ranges.lastSevenDays.from,
      to: ranges.upcoming.to,
    };
    const linkedRows: readonly AdministrationOverviewRow[] = yield* db
      .select({
        id: workspaceReservations.dotyposReservationId,
        customerId: workspaceReservations.dotyposCustomerId,
        failureCode: workspaceReservations.failureCode,
        fulfillmentState: workspaceReservations.fulfillmentState,
        fulfilledAt: workspaceReservations.fulfilledAt,
        paymentState: workspaceReservations.paymentState,
        reservationState: workspaceReservations.reservationState,
        withdrawn: reservationRecordFactsSelection.withdrawn,
      })
      .from(workspaceReservations)
      .where(isNotNull(workspaceReservations.dotyposReservationId))
      .pipe(
        Effect.tap((rows) =>
          Effect.annotateCurrentSpan({ linkedRowCount: rows.length })
        ),
        Effect.withSpan(
          "AdministrationService.loadOverviewSource.databaseLinkage"
        )
      );
    const reservations = yield* listLinkedBookings(
      linkedRows.flatMap(({ id }) => (id ? [id] : [])),
      overviewRange
    ).pipe(
      Effect.map((bookings) => ({
        kind: "available" as const,
        ...bookings,
      })),
      Effect.catch(
        passControlFlowThrough((cause) => {
          return Effect.logWarning("Reservation overview unavailable", {
            cause,
            ...overviewRange,
          }).pipe(Effect.as({ kind: "unavailable" as const }));
        })
      ),
      Effect.tap((result) =>
        Effect.annotateCurrentSpan({
          reservationCount:
            result.kind === "available" ? result.items.length : 0,
          unavailable: result.kind === "unavailable",
        })
      ),
      Effect.withSpan(
        "AdministrationService.loadOverviewSource.reservationProvider"
      )
    );
    const listedIds = new Set(
      reservations.kind === "available"
        ? reservations.items.map(({ id }) => id)
        : []
    );
    const rows = linkedRows.filter(({ id }) => id && listedIds.has(id));
    return { currentDate, ranges, reservations, rows };
  });

  /**
   * Reads the linked bookings booked in the range, in id filter batches.
   * Listing every Dotypos booking in a range instead costs hundreds of
   * sequential pages on a busy cloud. Dotypos holds an early-setup
   * meeting room from before its booked start, so the read starts that
   * much earlier and the bookings' stored details decide what stays.
   * The Overview ranks customers by their latest booked start, so every
   * booking reads its details, in one query.
   */
  const listLinkedBookings = Effect.fn(
    "AdministrationService.listLinkedBookings"
  )(function* (
    ids: readonly DotyposReservationId[],
    range: AdministrationReservationDateRange
  ) {
    const bounds = getAdministrationReservationHeldRangeBounds(range);
    const held = [
      ...(yield* dotypos.getReservationsByIds(ids.toSorted(), {
        ...bounds,
        order: "startDateAscending",
        concurrency: 3,
      })).values(),
    ];
    const earlySetupDetails = yield* loadEarlySetupDetails(
      db,
      held.map((reservation) => reservation.id)
    );
    return {
      items: held.filter((reservation) =>
        isReservationInRange(reservation, range, earlySetupDetails)
      ),
      earlySetupDetails,
    } satisfies AdministrationLinkedBookings;
  });

  const loadOverview = Effect.fn("AdministrationService.loadOverview")(
    function* (source: AdministrationOverviewSource) {
      const { currentDate, ranges, reservations, rows } = source;
      const customerIdsByReservationId = new Map(
        rows.flatMap(({ customerId, id }) =>
          id ? ([[id, customerId]] as const) : []
        )
      );
      const customerActivityBounds = getDateRangeBounds(
        ranges.lastSevenDays.from,
        currentDate.add({ days: 1 }).toString()
      );
      const customerActivityStartsAt = Temporal.Instant.from(
        customerActivityBounds.startsAtOrAfter
      );
      const customerActivityEndsBefore = Temporal.Instant.from(
        customerActivityBounds.startsBefore
      );
      const qualifyingReservationIds = getCompletedReservationIds(rows);
      const uniqueCustomerIds =
        reservations.kind === "available"
          ? getUniqueCustomerIds({
              customerIdsByReservationId,
              qualifyingReservationIds,
              range: ranges.lastSevenDays,
              reservations: reservations.items,
              earlySetupDetails: reservations.earlySetupDetails,
            })
          : [];
      const customersById =
        yield* customerDirectory.findMany(uniqueCustomerIds);
      const now = yield* DateTime.nowAsDate;
      const newCustomerIds =
        reservations.kind === "available"
          ? getNewCustomerIds({
              candidateIds: uniqueCustomerIds,
              customersById,
              endsBefore: customerActivityEndsBefore,
              startsAt: customerActivityStartsAt,
            })
          : { ids: [], unavailable: true, value: 0 };
      const toCustomerMetric = (
        metric: {
          readonly ids: readonly DotyposCustomerId[];
          readonly unavailable: boolean;
          readonly value: number;
        },
        customersById: ReadonlyMap<DotyposCustomerId, DotyposCustomer>
      ): AdministrationCustomerOverviewMetric => ({
        customers: metric.ids.slice(0, 3).map((customerId) => {
          const customer = customersById.get(customerId);
          return {
            customer: customer
              ? describeAdministrationCustomer(customer, now)
              : null,
            customerId,
          };
        }),
        unavailable: metric.unavailable,
        value: metric.value,
      });
      const uniqueCustomers = toCustomerMetric(
        {
          ids: uniqueCustomerIds,
          unavailable: reservations.kind === "unavailable",
          value:
            reservations.kind === "available" ? uniqueCustomerIds.length : 0,
        },
        customersById
      );
      const newCustomers = toCustomerMetric(newCustomerIds, customersById);
      return {
        ...getAdministrationReservationOverview(source),
        uniqueCustomers,
        newCustomers,
      };
    }
  );

  return { loadOverviewSource, loadOverview, loadReservationActivity };
});

const getCompletedReservationIds = (
  rows: readonly AdministrationOverviewRow[]
) =>
  new Set(
    rows.flatMap((row) =>
      row.id && isCompletedReservation(row) ? [row.id] : []
    )
  );

export function getAdministrationReservationOverview({
  ranges,
  reservations,
  rows,
}: AdministrationOverviewSource) {
  if (reservations.kind === "unavailable") {
    const unavailable = {
      completed: 0,
      unavailable: true,
      value: 0,
    } as const;
    return {
      ranges,
      today: unavailable,
      upcoming: unavailable,
      lastSevenDays: unavailable,
    } satisfies AdministrationReservationOverview;
  }

  const linkedReservationIds = new Set(
    rows.flatMap(({ id }) => (id ? [id] : []))
  );
  const completedReservationIds = getCompletedReservationIds(rows);
  const getMetric = (range: AdministrationReservationDateRange) => ({
    completed: countLinkedReservations({
      linkedReservationIds: completedReservationIds,
      range,
      reservations: reservations.items,
      earlySetupDetails: reservations.earlySetupDetails,
      status: "CONFIRMED",
    }),
    unavailable: false,
    value: countLinkedReservations({
      linkedReservationIds,
      range,
      reservations: reservations.items,
      earlySetupDetails: reservations.earlySetupDetails,
    }),
  });
  return {
    ranges,
    today: getMetric(ranges.today),
    upcoming: getMetric(ranges.upcoming),
    lastSevenDays: getMetric(ranges.lastSevenDays),
  } satisfies AdministrationReservationOverview;
}

type CustomerBookingCandidates = {
  readonly customerIdsByReservationId: ReadonlyMap<
    DotyposReservationId,
    DotyposCustomerId
  >;
  readonly qualifyingReservationIds: ReadonlySet<DotyposReservationId>;
  readonly range: AdministrationReservationDateRange;
  readonly earlySetupDetails: EarlySetupDetailsById;
};

/**
 * The customer and booked start of a confirmed, qualifying booking in the
 * range. A booking without a Workspace customer doesn't count; one Dotypos
 * names no customer for keeps the Workspace customer.
 */
const getQualifyingCustomerBooking = (
  reservation: DotyposReservation,
  input: CustomerBookingCandidates
) => {
  const reservationId = reservation.id;
  const fallbackCustomerId =
    input.customerIdsByReservationId.get(reservationId);
  if (
    !fallbackCustomerId ||
    reservation.status !== "CONFIRMED" ||
    !input.qualifyingReservationIds.has(reservationId) ||
    !isReservationInRange(reservation, input.range, input.earlySetupDetails)
  )
    return undefined;

  return {
    customerId: reservation._customerId ?? fallbackCustomerId,
    startsAt: getBookedStart(
      reservation,
      input.earlySetupDetails.get(reservationId)
    ),
  };
};

/** Customer ids, latest instant first and then by id. */
const orderCustomerIdsByLatest = (
  entries: Iterable<readonly [DotyposCustomerId, Temporal.Instant]>
) =>
  [...entries]
    .toSorted(
      ([leftId, left], [rightId, right]) =>
        Temporal.Instant.compare(right, left) || leftId.localeCompare(rightId)
    )
    .map(([customerId]) => customerId);

function getUniqueCustomerIds(
  input: CustomerBookingCandidates & {
    readonly reservations: readonly DotyposReservation[];
  }
) {
  const latestBookingByCustomerId = new Map<
    DotyposCustomerId,
    Temporal.Instant
  >();
  for (const reservation of input.reservations) {
    const booking = getQualifyingCustomerBooking(reservation, input);
    if (!booking) continue;
    const latestBooking = latestBookingByCustomerId.get(booking.customerId);
    if (
      !latestBooking ||
      Temporal.Instant.compare(booking.startsAt, latestBooking) > 0
    )
      latestBookingByCustomerId.set(booking.customerId, booking.startsAt);
  }
  return orderCustomerIdsByLatest(latestBookingByCustomerId);
}

function getNewCustomerIds(input: {
  readonly candidateIds: readonly DotyposCustomerId[];
  readonly customersById: ReadonlyMap<DotyposCustomerId, DotyposCustomer>;
  readonly endsBefore: Temporal.Instant;
  readonly startsAt: Temporal.Instant;
}) {
  const newCustomers: [DotyposCustomerId, Temporal.Instant][] = [];
  for (const customerId of input.candidateIds) {
    const created = input.customersById.get(customerId)?.created;
    const createdAt = Option.getOrUndefined(
      decodeInstantString(created).pipe(
        Option.map((value) => Temporal.Instant.from(value))
      )
    );
    if (!createdAt) return { ids: [], unavailable: true, value: 0 } as const;
    if (
      Temporal.Instant.compare(createdAt, input.startsAt) >= 0 &&
      Temporal.Instant.compare(createdAt, input.endsBefore) < 0
    ) {
      newCustomers.push([customerId, createdAt]);
    }
  }
  const ids = orderCustomerIdsByLatest(newCustomers);
  return { ids, unavailable: false, value: ids.length } as const;
}

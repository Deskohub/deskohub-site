import {
  type DotyposCustomerId,
  DotyposCustomerIdSchema,
  type DotyposDiscountGroupId,
  DotyposDiscountGroupIdSchema,
  type DotyposReadFailure,
  type DotyposReservation,
  type DotyposReservationId,
  DotyposReservationIdSchema,
  DotyposRuntimeConfig,
  DotyposService,
  type DotyposTable,
  type DotyposVersionConflict,
  type DotyposWriteFailure,
} from "@deskohub/dotypos";
import type {
  Customer,
  DiscountGroup,
  Reservation,
} from "@deskohub/dotypos/generated";
import { baseLocale } from "@deskohub/i18n/locale-registry";
import { parsePhoneNumber } from "@deskohub/phone-number";
import { getOfficeReservationSeatCapacity } from "@deskohub/workspace-backend/features/office/backend/office-reservation-capacity";
import { Effect, Layer, Logger, Option, Schedule, Schema } from "effect";
import { HttpClient } from "effect/http";
import { splitCustomerName } from "@/features/checkout/backend/reservation/dotypos-customer-policy";
import {
  workspaceCoworkOpenSpaceTableTag,
  workspaceMeetingRoomReservationTableTag,
  workspaceOfficeReservationTableTag,
  workspaceTableReservationTableTag,
} from "@/features/checkout/backend/reservation/workspace-table-selection";
import { defaultPhoneRegion } from "@/features/i18n/phone-region";
import { decodeTeamTableCandidates } from "@/features/team-table/backend/team-table-capacity";
import type { DatasourceConfig } from "../config";
import {
  toWorkspaceE2EError,
  tryWorkspaceE2ESync,
  type WorkspaceE2EError,
  workspaceE2EError,
} from "../errors";
import { pollUntil } from "../polling";
import { assert, log } from "../runtime";
import {
  reconcileStaleWorkspaceE2EReservations,
  type WorkspaceE2EStaleReservationReport,
} from "../stale-reservations";
import { workspaceE2EPollIntervalMs, workspaceE2ETimeouts } from "../timeouts";
import type { CheckoutData, CheckoutRow } from "../types";

export interface E2EDotyposDiscountGroup {
  readonly basisPoints: number;
  readonly id: DotyposDiscountGroupId;
}

export interface ValidatedDotyposReservation {
  readonly assignedTableName?: string;
  readonly customer: Customer;
  readonly reservedFrom: Temporal.Instant;
  readonly reservedUntil: Temporal.Instant;
}

const maximumE2ECustomerDiscountBasisPoints = 9000;
const decodeDotyposCustomerId = Schema.decodeUnknownSync(
  DotyposCustomerIdSchema
);
const decodeDotyposDiscountGroupId = Schema.decodeUnknownOption(
  DotyposDiscountGroupIdSchema
);
const decodeDotyposReservationId = Schema.decodeUnknownOption(
  DotyposReservationIdSchema
);

export const resolveE2EDotyposDiscountGroup = (
  config: DatasourceConfig
): Effect.Effect<E2EDotyposDiscountGroup, WorkspaceE2EError> =>
  Effect.gen(function* () {
    const dotypos = yield* DotyposService;
    const groups = yield* dotypos.getDiscountGroups();
    const group = yield* tryWorkspaceE2ESync(
      "resolve Dotypos discount group",
      () => selectE2EDotyposDiscountGroup(groups)
    );
    log("Dotypos customer-discount fixtures resolved");
    return group;
  }).pipe(
    Effect.provide(getDotyposLayer(config)),
    Effect.mapError((cause) =>
      toWorkspaceE2EError("resolve Dotypos discount fixtures", cause)
    )
  );

export const selectE2EDotyposDiscountGroup = (
  groups: readonly DiscountGroup[]
): E2EDotyposDiscountGroup => {
  const selected = groups
    .flatMap((group) => {
      const id = Option.getOrUndefined(
        decodeDotyposDiscountGroupId(group.id?.trim())
      );
      const basisPoints = toPartialDiscountBasisPoints(group.discountPercent);

      return id &&
        !group.deleted &&
        basisPoints &&
        basisPoints <= maximumE2ECustomerDiscountBasisPoints
        ? [{ basisPoints, id }]
        : [];
    })
    .toSorted(
      (left, right) =>
        left.basisPoints - right.basisPoints || left.id.localeCompare(right.id)
    )[0];

  assert(
    selected,
    "the E2E Dotypos cloud must contain an active percentage discount group from 0.01% through 90%"
  );
  return selected;
};

const toPartialDiscountBasisPoints = (
  discountPercent: DiscountGroup["discountPercent"]
) => {
  const normalized = discountPercent?.trim();
  if (!normalized || !/^\d+(?:\.\d+)?$/.test(normalized)) return undefined;

  const [whole = "", decimal = ""] = normalized.split(".");
  const significantDecimal = decimal.replace(/0+$/, "");
  if (significantDecimal.length > 2) return undefined;

  const wholePercentage = Number(whole);
  const fractionalBasisPoints = Number(significantDecimal.padEnd(2, "0"));
  const basisPoints = wholePercentage * 100 + fractionalBasisPoints;
  return Number.isSafeInteger(basisPoints) &&
    basisPoints >= 1 &&
    basisPoints < 10_000
    ? basisPoints
    : undefined;
};

export const validateDotypos = (
  config: DatasourceConfig,
  data: CheckoutData,
  row: CheckoutRow
): Effect.Effect<ValidatedDotyposReservation, WorkspaceE2EError> =>
  Effect.gen(function* () {
    const dotyposReservationId = yield* tryWorkspaceE2ESync(
      "assert Dotypos validation row",
      () => {
        assert(
          row.dotypos_reservation_id,
          "Dotypos reservation id missing before validation"
        );
        assert(
          row.dotypos_customer_id,
          "Dotypos customer id missing before validation"
        );
        return row.dotypos_reservation_id;
      }
    );

    const result = yield* waitForConfirmedDotyposReservation(
      Effect.gen(function* () {
        const dotypos = yield* DotyposService;
        return yield* dotypos
          .getReservation(dotyposReservationId)
          .pipe(Effect.flatMap(Effect.fromOption));
      }).pipe(
        Effect.provide(getDotyposLayer(config)),
        Effect.mapError((cause) =>
          toWorkspaceE2EError("validate Dotypos reservation", cause)
        )
      ),
      {
        intervalMs: workspaceE2EPollIntervalMs.datasource,
        timeoutMs: config.timeouts.datasource,
      }
    );
    const exclusiveReservationTables =
      data.meetingRoom || data.office || data.table
        ? yield* Effect.gen(function* () {
            const dotypos = yield* DotyposService;
            return yield* dotypos.getTables();
          }).pipe(
            Effect.provide(getDotyposLayer(config)),
            Effect.mapError((cause) =>
              toWorkspaceE2EError(
                "validate Dotypos exclusive reservation table",
                cause
              )
            )
          )
        : [];

    const assignedTableName = yield* tryWorkspaceE2ESync(
      "assert Dotypos reservation state",
      () => {
        assert(
          result.reservation.status === "CONFIRMED",
          "Dotypos reservation is not confirmed"
        );
        assert(
          result.reservation._customerId === row.dotypos_customer_id,
          "Dotypos customer mismatch"
        );
        assert(result.reservation._tableId, "Dotypos table id missing");
        const expectedSeats = data.office?.seats ?? data.table?.seats ?? 1;
        assert(
          result.reservation.seats === String(expectedSeats),
          "Dotypos reservation seats do not match the checkout"
        );
        assert(
          result.reservation.note?.includes(row.reservation_id),
          "Dotypos note missing workspace order id"
        );
        if (data.office) {
          assert(
            dotyposTimestampMatches(
              result.reservation.startDate,
              data.office.startsAt
            ),
            "Dotypos office start does not match the selected first day"
          );
          assert(
            dotyposTimestampMatches(
              result.reservation.endDate,
              data.office.endsAt
            ),
            "Dotypos office end does not match the selected last day"
          );
          const assignedTable = exclusiveReservationTables.find(
            (table) => table.id === result.reservation._tableId
          );
          assert(
            assignedTable?.enabled === true && assignedTable.display === true,
            "Dotypos office table is not active and visible"
          );
          assert(
            assignedTable.tags?.includes(workspaceOfficeReservationTableTag),
            "Dotypos reservation is not assigned to an office table"
          );
          return assignedTable.name?.trim() || undefined;
        }
        if (data.table) {
          assert(
            dotyposTimestampMatches(
              result.reservation.startDate,
              data.table.startsAt
            ),
            "Dotypos Team Table start does not match the selected time"
          );
          assert(
            dotyposTimestampMatches(
              result.reservation.endDate,
              data.table.endsAt
            ),
            "Dotypos Team Table end does not match the selected time"
          );
          const assignedTable = exclusiveReservationTables.find(
            (table) => table.id === result.reservation._tableId
          );
          assert(
            assignedTable?.enabled === true && assignedTable.display === true,
            "Dotypos Team Table is not active and visible"
          );
          assert(
            assignedTable.tags?.includes(workspaceCoworkOpenSpaceTableTag) &&
              assignedTable.tags?.includes(workspaceTableReservationTableTag),
            "Dotypos reservation is not assigned to a Team Table"
          );
          assert(
            Number(assignedTable.seats) >= data.table.seats,
            "Dotypos Team Table seat capacity does not fit the booked party"
          );
          return assignedTable.name?.trim() || undefined;
        }
        if (data.meetingRoom) {
          assert(
            dotyposTimestampMatches(
              result.reservation.startDate,
              data.meetingRoom.startsAt
            ),
            "Dotypos meeting-room start does not match the selected time"
          );
          assert(
            dotyposTimestampMatches(
              result.reservation.endDate,
              data.meetingRoom.endsAt
            ),
            "Dotypos meeting-room end does not match the selected time"
          );
          const assignedTable = exclusiveReservationTables.find(
            (table) => table.id === result.reservation._tableId
          );
          assert(
            assignedTable?.enabled === true && assignedTable.display === true,
            "Dotypos meeting-room table is not active and visible"
          );
          assert(
            assignedTable.tags?.includes(
              workspaceMeetingRoomReservationTableTag
            ),
            "Dotypos reservation is not assigned to a meeting-room table"
          );
          return assignedTable.name?.trim() || undefined;
        }
        assert(
          dotyposDateCovers(
            result.reservation.startDate,
            result.reservation.endDate,
            data.date
          ),
          "Dotypos date does not cover selected checkout date"
        );
        return undefined;
      }
    );
    log("Dotypos reservation state validated");

    return yield* tryWorkspaceE2ESync(
      "read validated Dotypos reservation details",
      () => ({
        ...(assignedTableName ? { assignedTableName } : {}),
        customer: result.customer,
        reservedFrom: parseDotyposInstant(result.reservation.startDate),
        reservedUntil: parseDotyposInstant(result.reservation.endDate),
      })
    );
  });

const waitForConfirmedDotyposReservation = <
  A extends {
    readonly reservation: {
      readonly status?: string | null;
    };
  },
  E,
  R,
>(
  readReservation: Effect.Effect<A, E, R>,
  options: {
    readonly intervalMs: number;
    readonly timeoutMs: number;
  }
): Effect.Effect<A, E | WorkspaceE2EError, R> =>
  pollUntil(
    readReservation.pipe(
      Effect.map((result) =>
        result.reservation.status === "CONFIRMED" ? result : undefined
      )
    ),
    {
      intervalMs: options.intervalMs,
      label: "confirmed Dotypos reservation",
      timeoutMs: options.timeoutMs,
    }
  );

type DotyposCleanupWriteFailure = DotyposWriteFailure | DotyposVersionConflict;

type DotyposCleanupAttemptFailure<E> =
  | { readonly _tag: "Retry"; readonly error: E }
  | { readonly _tag: "Stop"; readonly error: E };

/**
 * Runs a Dotypos cleanup write, retrying while Dotypos can't be reached and
 * checking provider state on an uncertain outcome before trying again.
 *
 * `DotyposUnavailable` means nothing was applied, so repeating is safe.
 * `DotyposUncertain` means the write may have landed: `isSettled` reads the
 * current record, finishing without another write if the target state already
 * holds, trying again within the same attempt limit if it doesn't, and
 * stopping without repeating the write if the read itself fails. Any other
 * failure stops at once.
 */
export const settleDotyposCleanupWrite = <
  A,
  E extends DotyposCleanupWriteFailure,
  R1,
  R2,
>({
  isSettled,
  write,
}: {
  readonly isSettled: Effect.Effect<boolean, DotyposReadFailure, R2>;
  readonly write: Effect.Effect<A, E, R1>;
}): Effect.Effect<void, E, R1 | R2> =>
  write.pipe(
    Effect.asVoid,
    Effect.catch(
      (error): Effect.Effect<void, DotyposCleanupAttemptFailure<E>, R2> => {
        if (error._tag === "DotyposUnavailable") {
          return Effect.fail({ _tag: "Retry", error });
        }
        if (error._tag !== "DotyposUncertain") {
          return Effect.fail({ _tag: "Stop", error });
        }
        return isSettled.pipe(
          Effect.matchEffect({
            onFailure: () => Effect.fail({ _tag: "Stop", error }),
            onSuccess: (settled) =>
              settled ? Effect.void : Effect.fail({ _tag: "Retry", error }),
          })
        );
      }
    ),
    Effect.retry({
      schedule: Schedule.spaced("2 seconds"),
      times: 3,
      while: ({ _tag }) => _tag === "Retry",
    }),
    Effect.mapError(({ error }) => error)
  );

const cancelReservationPatiently = (
  {
    cancelReservation,
    getReservationStatus,
  }: Pick<
    DotyposService["Service"],
    "cancelReservation" | "getReservationStatus"
  >,
  reservationId: DotyposReservationId
) =>
  settleDotyposCleanupWrite({
    isSettled: getReservationStatus(reservationId).pipe(
      Effect.map((status) => status === "CANCELLED")
    ),
    write: cancelReservation(reservationId),
  });

export const cancelDotyposReservation = (
  config: DatasourceConfig,
  dotyposReservationId: DotyposReservationId
): Effect.Effect<void, WorkspaceE2EError> =>
  Effect.gen(function* () {
    const dotypos = yield* DotyposService;
    yield* cancelReservationPatiently(dotypos, dotyposReservationId);
    log("Dotypos reservation cancelled after validation");
  }).pipe(
    Effect.provide(getDotyposLayer(config)),
    Effect.mapError((cause) =>
      toWorkspaceE2EError("cancel Dotypos reservation", cause)
    )
  );

export const waitForCancelledDotyposReservations = (
  config: DatasourceConfig,
  dotyposReservationIds: readonly DotyposReservationId[],
  interval: { readonly endDate: Date; readonly startDate: Date }
): Effect.Effect<void, WorkspaceE2EError> =>
  Effect.gen(function* () {
    const dotypos = yield* DotyposService;
    yield* waitForDotyposCancellationConvergence(
      dotypos.listActiveReservationsOverlapping(interval),
      dotyposReservationIds,
      {
        intervalMs: workspaceE2EPollIntervalMs.datasource,
        timeoutMs: config.timeouts.datasource,
      }
    );
    log("Dotypos reservation cancellations converged");
  }).pipe(
    Effect.provide(getDotyposLayer(config)),
    Effect.mapError((cause) =>
      toWorkspaceE2EError("wait for Dotypos cancellation convergence", cause)
    )
  );

export const waitForDotyposCancellationConvergence = <E, R>(
  readReservations: Effect.Effect<readonly Reservation[], E, R>,
  dotyposReservationIds: readonly DotyposReservationId[],
  options: {
    readonly intervalMs: number;
    readonly timeoutMs: number;
  }
): Effect.Effect<void, E | WorkspaceE2EError, R> => {
  const reservationIds = new Set(dotyposReservationIds);
  let pendingStatuses: readonly Reservation["status"][] = [];

  return pollUntil(
    readReservations.pipe(
      Effect.map((reservations) => {
        pendingStatuses = reservations
          .filter((reservation) => {
            const reservationId = Option.getOrUndefined(
              decodeDotyposReservationId(reservation.id)
            );
            return (
              reservationId !== undefined &&
              reservationIds.has(reservationId) &&
              reservation.status !== "CANCELLED"
            );
          })
          .map((reservation) => reservation.status);
        return pendingStatuses.length > 0 ? undefined : true;
      })
    ),
    {
      describePending: () =>
        describePendingCancellations(pendingStatuses, reservationIds.size),
      intervalMs: options.intervalMs,
      label: "cancelled Dotypos reservations to leave active inventory",
      timeoutMs: options.timeoutMs,
    }
  ).pipe(Effect.asVoid);
};

const describePendingCancellations = (
  statuses: readonly Reservation["status"][],
  trackedCount: number
) => {
  const counts = new Map<Reservation["status"], number>();
  for (const status of statuses) {
    counts.set(status, (counts.get(status) ?? 0) + 1);
  }
  const byStatus = [...counts]
    .sort(([left], [right]) => left.localeCompare(right))
    .map(([status, count]) => `${status}: ${count}`)
    .join(", ");
  return `${statuses.length} of ${trackedCount} cancelled reservations still active (${byStatus})`;
};

export const reconcileStaleDotyposReservations = (
  config: DatasourceConfig,
  interval: { readonly endDate: Date; readonly startDate: Date },
  apply: boolean
): Effect.Effect<WorkspaceE2EStaleReservationReport, WorkspaceE2EError> =>
  Effect.gen(function* () {
    const dotypos = yield* DotyposService;
    return yield* reconcileStaleWorkspaceE2EReservations<
      DotyposWriteFailure | WorkspaceE2EError,
      never
    >(interval, apply, {
      cancelReservation: (reservationId) =>
        cancelReservationPatiently(dotypos, reservationId),
      listActiveReservations: dotypos.listActiveReservationsOverlapping,
      loadReservation: (reservationId) =>
        dotypos.getReservation(reservationId).pipe(
          Effect.flatMap(
            Option.match({
              onNone: () =>
                Effect.fail(
                  workspaceE2EError("Dotypos reservation does not exist", {
                    operation: "load stale Dotypos reservation",
                  })
                ),
              onSome: Effect.succeed,
            })
          )
        ),
      waitForCancellationConvergence: (reservationIds) =>
        waitForDotyposCancellationConvergence(
          dotypos.listActiveReservationsOverlapping(interval),
          reservationIds,
          {
            intervalMs: workspaceE2EPollIntervalMs.datasource,
            timeoutMs: config.timeouts.datasource,
          }
        ),
    });
  }).pipe(
    Effect.provide(getDotyposLayer(config)),
    Effect.mapError((cause) =>
      toWorkspaceE2EError("reconcile stale Dotypos reservations", cause)
    )
  );

export const readDotyposReservationStatus = (
  config: DatasourceConfig,
  dotyposReservationId: DotyposReservationId
) =>
  Effect.flatMap(DotyposService, (dotypos) =>
    dotypos.getReservationStatus(dotyposReservationId)
  ).pipe(
    Effect.provide(getDotyposLayer(config)),
    Effect.mapError((cause) =>
      toWorkspaceE2EError("read Dotypos reservation status", cause)
    )
  );

export const waitForCancelledDotyposReservationStatuses = (
  config: DatasourceConfig,
  dotyposReservationIds: readonly DotyposReservationId[]
) =>
  pollUntil(
    Effect.forEach(dotyposReservationIds, (reservationId) =>
      readDotyposReservationStatus(config, reservationId)
    ).pipe(
      Effect.map((statuses) =>
        statuses.every((status) => status === "CANCELLED")
          ? statuses
          : undefined
      )
    ),
    {
      intervalMs: workspaceE2EPollIntervalMs.datasource,
      label: "exact Dotypos reservation statuses to be CANCELLED",
      timeoutMs: config.timeouts.datasource,
    }
  );

export const prepareDotyposCustomerDiscount = (
  config: DatasourceConfig,
  data: CheckoutData,
  discountGroupId: DotyposDiscountGroupId
): Effect.Effect<void, WorkspaceE2EError> =>
  Effect.gen(function* () {
    const dotypos = yield* DotyposService;
    const customerName = splitCustomerName(data.name);
    const customer = yield* dotypos.findOrCreateCustomer(
      {
        ...customerName,
        email: data.email,
        phone: Option.getOrUndefined(
          parsePhoneNumber(data.phone, defaultPhoneRegion(baseLocale))
        ),
      },
      { lookupFields: ["email"] }
    );
    const customerId = yield* tryWorkspaceE2ESync(
      "assert prepared Dotypos customer",
      () => {
        assert(customer.id, "prepared Dotypos customer ID missing");
        return decodeDotyposCustomerId(customer.id);
      }
    );
    yield* dotypos.setCustomerDiscountGroup(customerId, discountGroupId);
    yield* waitForDotyposCustomerDiscountGroup(
      dotypos.getCustomer(customerId).pipe(Effect.flatMap(Effect.fromOption)),
      discountGroupId,
      {
        intervalMs: workspaceE2EPollIntervalMs.datasource,
        timeoutMs: workspaceE2ETimeouts.datasource,
      }
    );
    log("Dotypos customer discount fixture prepared");
  }).pipe(
    Effect.provide(getDotyposLayer(config)),
    Effect.mapError((cause) =>
      toWorkspaceE2EError("prepare Dotypos customer discount", cause)
    )
  );

export const changeDotyposCustomerDiscount = (
  config: DatasourceConfig,
  customerId: DotyposCustomerId,
  discountGroupId: DotyposDiscountGroupId | null
): Effect.Effect<void, WorkspaceE2EError> =>
  Effect.gen(function* () {
    const dotypos = yield* DotyposService;
    yield* dotypos.setCustomerDiscountGroup(customerId, discountGroupId);
    yield* waitForDotyposCustomerDiscountGroup(
      dotypos.getCustomer(customerId).pipe(Effect.flatMap(Effect.fromOption)),
      discountGroupId,
      {
        intervalMs: workspaceE2EPollIntervalMs.datasource,
        timeoutMs: workspaceE2ETimeouts.datasource,
      }
    );
    log("Dotypos customer discount fixture changed");
  }).pipe(
    Effect.provide(getDotyposLayer(config)),
    Effect.mapError((cause) =>
      toWorkspaceE2EError("change Dotypos customer discount", cause)
    )
  );

const waitForDotyposCustomerDiscountGroup = <
  A extends { readonly _discountGroupId?: string | null },
  E,
  R,
>(
  readCustomer: Effect.Effect<A, E, R>,
  discountGroupId: DotyposDiscountGroupId | null,
  options: {
    readonly intervalMs: number;
    readonly timeoutMs: number;
  }
): Effect.Effect<A, E | WorkspaceE2EError, R> =>
  pollUntil(
    readCustomer.pipe(
      Effect.map((customer) =>
        (Option.getOrUndefined(
          decodeDotyposDiscountGroupId(customer._discountGroupId?.trim())
        ) ?? null) === discountGroupId
          ? customer
          : undefined
      )
    ),
    {
      intervalMs: options.intervalMs,
      label: "Dotypos customer discount-group change",
      timeoutMs: options.timeoutMs,
    }
  );

export const loadDotyposCapacityInventory = (
  config: DatasourceConfig,
  interval: { readonly endDate: Date; readonly startDate: Date }
): Effect.Effect<
  {
    readonly reservations: readonly DotyposReservation[];
    readonly tables: readonly DotyposTable[];
  },
  WorkspaceE2EError
> =>
  Effect.gen(function* () {
    const dotypos = yield* DotyposService;
    return yield* Effect.all(
      {
        reservations: dotypos.listActiveReservationsOverlapping(interval),
        tables: dotypos.getTables(),
      },
      { concurrency: "unbounded" }
    );
  }).pipe(
    Effect.provide(getDotyposLayer(config)),
    Effect.mapError((cause) =>
      toWorkspaceE2EError("load aggregate Dotypos capacity inventory", cause)
    )
  );

/**
 * The office seat capacity the reservation page offers: the seats of the one
 * assignable office table, read the way the page's capacity loader reads them.
 */
export const loadDotyposOfficeSeatCapacity = (
  config: DatasourceConfig
): Effect.Effect<number, WorkspaceE2EError> =>
  Effect.gen(function* () {
    const dotypos = yield* DotyposService;
    return yield* getOfficeReservationSeatCapacity(yield* dotypos.getTables());
  }).pipe(
    Effect.provide(getDotyposLayer(config)),
    Effect.mapError((cause) =>
      toWorkspaceE2EError("load Dotypos office seat capacity", cause)
    )
  );

export interface E2EDotyposTableSeatInventory {
  readonly capacities: readonly number[];
  readonly tableCountBySeats: Readonly<Record<number, number>>;
}

/**
 * The Team Table seat sizes and per-size table counts the reservation page
 * offers, read through the same candidate decoder the page loader uses.
 */
export const loadDotyposTableSeatInventory = (
  config: DatasourceConfig
): Effect.Effect<E2EDotyposTableSeatInventory, WorkspaceE2EError> =>
  Effect.gen(function* () {
    const dotypos = yield* DotyposService;
    const candidates = yield* Effect.fromResult(
      decodeTeamTableCandidates(yield* dotypos.getTables())
    );
    const tableCountBySeats: Record<number, number> = {};
    for (const { seatCapacity } of candidates) {
      tableCountBySeats[seatCapacity] =
        (tableCountBySeats[seatCapacity] ?? 0) + 1;
    }
    const capacities = Object.keys(tableCountBySeats)
      .map(Number)
      .sort((left, right) => left - right);
    return { capacities, tableCountBySeats };
  }).pipe(
    Effect.provide(getDotyposLayer(config)),
    Effect.mapError((cause) =>
      toWorkspaceE2EError("load Dotypos Team Table seat capacities", cause)
    )
  );

/**
 * Provides the Dotypos service to an E2E operation without its Effect logs or
 * HTTP client spans. The service annotates its logs with customer, table, and
 * reservation IDs for production diagnostics, and its request URLs carry the
 * same IDs, while E2E logs land in CI output and E2E spans in shared traces.
 * The runner reports Dotypos work through its own redacted messages instead.
 */
export const getDotyposLayer = (config: DatasourceConfig) =>
  Layer.mergeAll(
    dotyposServiceLayer(config),
    Logger.layer([]),
    Layer.succeed(HttpClient.TracerDisabledWhen, () => true)
  );

const dotyposServiceLayer = (config: DatasourceConfig) =>
  DotyposService.Live.pipe(
    Layer.provide(
      Layer.succeed(DotyposRuntimeConfig, {
        apiTimeout: config.dotypos.apiTimeout,
        apiUrl: config.dotypos.apiUrl,
        branchId: config.dotypos.branchId,
        clientId: config.dotypos.clientId,
        clientSecret: config.dotypos.clientSecret,
        cloudId: config.dotypos.cloudId,
        employeeId: config.dotypos.employeeId,
        refreshToken: config.dotypos.refreshToken,
        reservationTableIds: [],
      })
    )
  );

const dotyposDateCovers = (
  start: string,
  end: string,
  expectedDate: string
) => {
  const selected = new Date(`${expectedDate}T12:00:00.000Z`).getTime();
  return (
    parseDotyposTimestamp(start) <= selected &&
    selected <= parseDotyposTimestamp(end)
  );
};

const parseDotyposTimestamp = (value: string) =>
  /^\d+$/.test(value) ? Number(value) : new Date(value).getTime();

export const parseDotyposInstant = (value: string) => {
  const epochMilliseconds = parseDotyposTimestamp(value);
  assert(Number.isSafeInteger(epochMilliseconds), "invalid Dotypos timestamp");
  return Temporal.Instant.fromEpochMilliseconds(epochMilliseconds);
};

export const dotyposTimestampMatches = (actual: string, expected: string) =>
  parseDotyposTimestamp(actual) === new Date(expected).getTime();

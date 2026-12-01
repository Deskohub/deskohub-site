import {
  type DotyposCustomerId,
  type DotyposReservation,
  type DotyposReservationId,
  DotyposService,
  type DotyposTableId,
} from "@deskohub/dotypos";
import { getCoworkReservationInterval } from "@deskohub/workspace-domain/features/reservation/cowork-reservation-time";
import type { WorkspaceReservationId } from "@deskohub/workspace-domain/features/reservation/persistence-contracts";
import { getWorkspaceDate } from "@deskohub/workspace-domain/features/reservation/reservation-date";
import {
  instantStringSchema,
  temporalInstantToDate,
} from "@deskohub/workspace-domain/shared/utils/temporal";
import { and, eq, isNotNull, sql } from "drizzle-orm";
import type { EffectDrizzleQueryError } from "drizzle-orm/effect-core";
import { Context, Effect, Layer, Option, Result } from "effect";
import { WorkspaceDatabase } from "../../../db/database.service";
import { workspaceReservations } from "../../../db/schema";
import {
  excludeDotyposReservationsById,
  getOccupancyWindow,
  getTableBookingOccupancyById,
  toTableBookings,
} from "../../checkout/backend/reservation/workspace-table-occupancy";
import {
  decodeTableCandidates,
  getWorkspaceTableCandidatesByPredicate,
  hasCandidateCapacity,
  isWorkspaceCoworkTableCandidate,
  selectWorkspaceTableFromCandidates,
} from "../../checkout/backend/reservation/workspace-table-selection";
import { ReservationAccessService } from "../../reservation-access/backend/reservation-access.service";
import { decodeBookedReservation } from "./booked-reservation";
import { StoredReservationDetails } from "./stored-reservation-details";

/**
 * Extends Open Space bookings made while Open Space closed at 17:00 to the
 * 24/7 day that ends at the next Prague midnight. Run it again safely: a
 * booking that already ends there is reported `already-extended`.
 */

type OpenSpaceExtensionOutcome =
  | "already-extended"
  | "would-extend-in-place"
  | "extended-in-place"
  | "would-reseat-and-extend"
  | "reseated-and-extended"
  | "would-reissue-pin-only"
  | "reissued-pin-only"
  | "skipped-not-confirmed"
  | "skipped-conflict"
  | "failed";

export interface OpenSpaceExtensionItem {
  readonly reservationId: WorkspaceReservationId;
  readonly passId: string | null;
  readonly date: string;
  readonly dotyposReservationId: DotyposReservationId;
  readonly outcome: OpenSpaceExtensionOutcome;
  readonly fromTableId?: DotyposTableId | null;
  readonly toTableId?: DotyposTableId;
  readonly pinNeedsReissue?: boolean;
  readonly pinReissued?: boolean;
  /** The failed write's error tag, for a `failed` item. */
  readonly failure?: string;
}

export interface OpenSpaceExtensionReport {
  readonly apply: boolean;
  readonly fromDate: string;
  readonly inspectedCount: number;
  readonly items: readonly OpenSpaceExtensionItem[];
  readonly skippedConflicts: readonly OpenSpaceExtensionItem[];
}

export interface OpenSpaceExtensionRow {
  readonly id: WorkspaceReservationId;
  readonly passId: string | null;
  readonly serviceDate: string | null;
  readonly passDayTableId: DotyposTableId | null;
  readonly dotyposCustomerId: DotyposCustomerId;
  readonly dotyposReservationId: DotyposReservationId | null;
}

interface ReseatedReservation {
  readonly reservationId: WorkspaceReservationId;
  readonly dotyposReservationId: DotyposReservationId;
  readonly passDayTableId?: DotyposTableId;
}

export class OpenSpaceExtensionStore extends Context.Service<
  OpenSpaceExtensionStore,
  {
    readonly selectConfirmedOpenSpaceReservations: () => Effect.Effect<
      readonly OpenSpaceExtensionRow[],
      EffectDrizzleQueryError
    >;
    readonly updateReseatedReservation: (
      input: ReseatedReservation
    ) => Effect.Effect<void, EffectDrizzleQueryError>;
  }
>()("@deskohub-workspace/reservation/OpenSpaceExtensionStore") {
  static Default = Layer.effect(
    this,
    Effect.gen(function* () {
      const { db } = yield* WorkspaceDatabase;

      return {
        selectConfirmedOpenSpaceReservations: () =>
          db
            .select({
              id: workspaceReservations.id,
              passId: workspaceReservations.passId,
              serviceDate: workspaceReservations.serviceDate,
              passDayTableId: workspaceReservations.passDayTableId,
              dotyposCustomerId: workspaceReservations.dotyposCustomerId,
              dotyposReservationId: workspaceReservations.dotyposReservationId,
            })
            .from(workspaceReservations)
            .where(
              and(
                eq(workspaceReservations.reservationState, "confirmed"),
                isNotNull(workspaceReservations.dotyposReservationId),
                sql`${StoredReservationDetails.kind} = 'cowork'`,
                sql`${StoredReservationDetails.property("cowork", "tier")} = 'open-space'`
              )
            ),
        updateReseatedReservation: (input: ReseatedReservation) =>
          db
            .update(workspaceReservations)
            .set({
              dotyposReservationId: input.dotyposReservationId,
              ...(input.passDayTableId !== undefined && {
                passDayTableId: input.passDayTableId,
              }),
            })
            .where(eq(workspaceReservations.id, input.reservationId))
            .pipe(Effect.asVoid),
      };
    })
  );
}

const failedItem = (
  base: Pick<
    OpenSpaceExtensionItem,
    "reservationId" | "passId" | "date" | "dotyposReservationId"
  >,
  error: unknown,
  pinNeedsReissue: boolean
): OpenSpaceExtensionItem => ({
  ...base,
  outcome: "failed",
  pinNeedsReissue,
  failure:
    typeof error === "object" && error !== null && "_tag" in error
      ? String(error._tag)
      : "UnknownError",
});

export const extendOpenSpaceReservations = Effect.fn(
  "reservation.extendOpenSpaceReservations"
)(function* ({
  apply,
  fromDate,
}: {
  readonly apply: boolean;
  readonly fromDate: string;
}) {
  const store = yield* OpenSpaceExtensionStore;
  const dotypos = yield* DotyposService;
  const reservationAccess = yield* ReservationAccessService;

  const emptyReport: OpenSpaceExtensionReport = {
    apply,
    fromDate,
    inspectedCount: 0,
    items: [],
    skippedConflicts: [],
  };

  const rows = (yield* store.selectConfirmedOpenSpaceReservations()).flatMap(
    (row) =>
      row.dotyposReservationId === null
        ? []
        : [{ ...row, dotyposReservationId: row.dotyposReservationId }]
  );
  if (rows.length === 0) return emptyReport;

  const byId = yield* dotypos.getReservationsByIds(
    rows.map(({ dotyposReservationId }) => dotyposReservationId)
  );

  const targets = rows.flatMap((row) => {
    const record = byId.get(row.dotyposReservationId);
    if (!record) return [];
    const bookedReservation = decodeBookedReservation(record);
    const booked = Option.getOrUndefined(bookedReservation.interval);
    if (!booked) return [];
    const date =
      row.serviceDate ?? getWorkspaceDate(booked.startsAt).toString();
    if (date < fromDate) return [];
    return [
      {
        row,
        record,
        date,
        bookedStartsAt: booked.startsAt,
        bookedEndsAt: booked.endsAt,
        seats: Option.getOrElse(bookedReservation.seats, () => 1),
      },
    ];
  });
  if (targets.length === 0) return emptyReport;

  const dates = targets.map(({ date }) => date).sort();
  const loadStart = getCoworkReservationInterval(
    "open-space",
    dates[0] ?? fromDate
  ).startsAt;
  const loadEnd = getCoworkReservationInterval(
    "open-space",
    dates[dates.length - 1] ?? fromDate
  ).endsAt;

  const [tables, initialActive] = yield* Effect.all([
    dotypos.getTables(),
    dotypos.listActiveReservationsOverlapping({
      startDate: temporalInstantToDate(Temporal.Instant.from(loadStart)),
      endDate: temporalInstantToDate(Temporal.Instant.from(loadEnd)),
    }),
  ]);

  const openSpaceTables = yield* Effect.fromResult(
    decodeTableCandidates(
      getWorkspaceTableCandidatesByPredicate(tables, (tags) =>
        isWorkspaceCoworkTableCandidate(tags, { entryTier: "open-space" })
      )
    )
  );

  // Later bookings on the same date see earlier extensions and re-seats.
  let activeRecords: readonly DotyposReservation[] = initialActive;
  const items: OpenSpaceExtensionItem[] = [];

  for (const {
    row,
    record,
    date,
    bookedStartsAt,
    bookedEndsAt,
    seats,
  } of targets) {
    const base = {
      reservationId: row.id,
      passId: row.passId,
      date,
      dotyposReservationId: record.id,
    };

    if (record.status !== "CONFIRMED") {
      items.push({ ...base, outcome: "skipped-not-confirmed" });
      continue;
    }

    const targetInterval = getCoworkReservationInterval("open-space", date);
    const targetStartsAt = Temporal.Instant.from(targetInterval.startsAt);
    const targetEndsAt = Temporal.Instant.from(targetInterval.endsAt);

    const grant = yield* reservationAccess.loadGrant(row.id);
    const pinNeedsReissue =
      grant?.state === "issued" &&
      Temporal.Instant.compare(grant.accessEndsAt, targetEndsAt) < 0;
    const reissuePin = pinNeedsReissue
      ? reservationAccess
          .issueForReservation({
            reservationId: row.id,
            reservedFrom: targetStartsAt,
            reservedUntil: targetEndsAt,
          })
          .pipe(Effect.asVoid)
      : Effect.void;

    if (Temporal.Instant.compare(bookedEndsAt, targetEndsAt) >= 0) {
      if (!pinNeedsReissue) {
        items.push({ ...base, outcome: "already-extended" });
        continue;
      }
      if (apply) {
        const reissued = yield* Effect.result(reissuePin);
        if (Result.isFailure(reissued)) {
          items.push(failedItem(base, reissued.failure, pinNeedsReissue));
          continue;
        }
      }
      items.push({
        ...base,
        outcome: apply ? "reissued-pin-only" : "would-reissue-pin-only",
        pinNeedsReissue,
        pinReissued: apply,
      });
      continue;
    }

    const others = excludeDotyposReservationsById(activeRecords, [record.id]);
    const otherBookings = toTableBookings(others);
    const currentTable = openSpaceTables.find(
      ({ table }) => table.id === record._tableId
    );
    const tailOccupancy = getTableBookingOccupancyById(
      otherBookings,
      getOccupancyWindow({
        startsAt: instantStringSchema.make(bookedEndsAt.toString()),
        endsAt: targetInterval.endsAt,
      })
    );

    if (
      currentTable !== undefined &&
      hasCandidateCapacity([currentTable], tailOccupancy, seats)
    ) {
      let endDate = targetEndsAt.toString();
      if (apply) {
        const updated = yield* Effect.result(
          dotypos.updateReservation({
            reservationId: record.id,
            endDate: temporalInstantToDate(targetEndsAt),
          })
        );
        if (Result.isFailure(updated)) {
          items.push(failedItem(base, updated.failure, pinNeedsReissue));
          continue;
        }
        endDate = updated.success.endDate ?? endDate;
        activeRecords = [...others, { ...record, endDate }];
        const reissued = yield* Effect.result(reissuePin);
        if (Result.isFailure(reissued)) {
          items.push(failedItem(base, reissued.failure, pinNeedsReissue));
          continue;
        }
      }
      activeRecords = [...others, { ...record, endDate }];
      items.push({
        ...base,
        fromTableId: record._tableId ?? null,
        toTableId: currentTable.table.id,
        outcome: apply ? "extended-in-place" : "would-extend-in-place",
        pinNeedsReissue,
        pinReissued: apply && pinNeedsReissue,
      });
      continue;
    }

    const fullOccupancy = getTableBookingOccupancyById(
      otherBookings,
      getOccupancyWindow(targetInterval)
    );
    const freeTables = openSpaceTables
      .filter((candidate) =>
        hasCandidateCapacity([candidate], fullOccupancy, seats)
      )
      .map(({ table }) => table);
    const selected = yield* Effect.result(
      selectWorkspaceTableFromCandidates(freeTables, tables, fullOccupancy)
    );
    const replacementTable = Result.isSuccess(selected)
      ? selected.success
      : undefined;

    if (!replacementTable) {
      items.push({
        ...base,
        fromTableId: record._tableId ?? null,
        outcome: "skipped-conflict",
        pinNeedsReissue,
      });
      continue;
    }

    if (!apply) {
      activeRecords = [
        ...others,
        {
          ...record,
          _tableId: replacementTable.id,
          endDate: targetEndsAt.toString(),
        },
      ];
      items.push({
        ...base,
        fromTableId: record._tableId ?? null,
        toTableId: replacementTable.id,
        outcome: "would-reseat-and-extend",
        pinNeedsReissue,
        pinReissued: false,
      });
      continue;
    }

    // Until the Workspace row points at the new booking, a failure cancels
    // the new booking so a rerun starts from the original one again.
    const reseated = yield* Effect.result(
      dotypos
        .createReservation({
          customerId: record._customerId ?? row.dotyposCustomerId,
          tableId: replacementTable.id,
          startDate: temporalInstantToDate(bookedStartsAt),
          endDate: temporalInstantToDate(targetEndsAt),
          seats,
          status: "NEW",
          note: record.note ?? "",
        })
        .pipe(
          Effect.flatMap((created) =>
            dotypos.confirmReservation(created.id).pipe(
              Effect.tap(() =>
                store.updateReseatedReservation({
                  reservationId: row.id,
                  dotyposReservationId: created.id,
                  ...(row.passId !== null && {
                    passDayTableId: replacementTable.id,
                  }),
                })
              ),
              Effect.tapError(() =>
                Effect.ignore(dotypos.cancelReservation(created.id))
              )
            )
          )
        )
    );
    if (Result.isFailure(reseated)) {
      items.push(failedItem(base, reseated.failure, pinNeedsReissue));
      continue;
    }
    const confirmed = reseated.success;
    activeRecords = [...others, confirmed];
    // The row already points at the new booking: report a failed cleanup or
    // PIN reissue for that booking instead of retrying the re-seat.
    const finished = yield* Effect.result(
      Effect.andThen(dotypos.cancelReservation(record.id), reissuePin)
    );
    if (Result.isFailure(finished)) {
      items.push(
        failedItem(
          { ...base, dotyposReservationId: confirmed.id },
          finished.failure,
          pinNeedsReissue
        )
      );
      continue;
    }
    items.push({
      ...base,
      dotyposReservationId: confirmed.id,
      fromTableId: record._tableId ?? null,
      toTableId: replacementTable.id,
      outcome: "reseated-and-extended",
      pinNeedsReissue,
      pinReissued: pinNeedsReissue,
    });
  }

  return {
    apply,
    fromDate,
    inspectedCount: targets.length,
    items,
    skippedConflicts: items.filter(
      ({ outcome }) => outcome === "skipped-conflict"
    ),
  } satisfies OpenSpaceExtensionReport;
});

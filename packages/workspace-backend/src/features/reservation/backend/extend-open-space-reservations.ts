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
import type { ReservationInterval } from "@deskohub/workspace-domain/features/reservation/reservation-interval";
import { workspaceSiteConstants } from "@deskohub/workspace-domain/shared/utils/site-constants";
import {
  currentInstant,
  instantStringSchema,
  temporalInstantToDate,
} from "@deskohub/workspace-domain/shared/utils/temporal";
import { and, eq, isNotNull, sql } from "drizzle-orm";
import type { EffectDrizzleQueryError } from "drizzle-orm/effect-core";
import { Context, Data, Effect, Layer, Option, Result } from "effect";
import { WorkspaceDatabase } from "../../../db/database.service";
import { workspaceReservations } from "../../../db/schema";
import { withWorkspaceReservationCapacity } from "../../checkout/backend/reservation/dotypos-reservation.adapter";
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
  selectOpenSpaceTableFromCandidates,
} from "../../checkout/backend/reservation/workspace-table-selection";
import { ReservationAccessService } from "../../reservation-access/backend/reservation-access.service";
import { decodeBookedReservation } from "./booked-reservation";
import { StoredReservationDetails } from "./stored-reservation-details";

/**
 * Extends Open Space bookings made while Open Space closed at 17:00 to the
 * 24/7 day that ends at the next Prague midnight. Run it again safely: a
 * booking that already ends there is reported `already-extended`. Only
 * bookings spanning exactly 00:00–17:00 Prague on their service date are
 * extended, each under its date's reservation capacity lock.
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
  | "skipped-ended"
  | "skipped-unexpected-bounds"
  | "skipped-changed"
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
  /** The old booking a re-seat could not cancel; it still holds its table. */
  readonly orphanDotyposReservationId?: DotyposReservationId;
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
  readonly previousDotyposReservationId: DotyposReservationId;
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
    ) => Effect.Effect<boolean, EffectDrizzleQueryError>;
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
            .where(
              and(
                eq(workspaceReservations.id, input.reservationId),
                eq(workspaceReservations.reservationState, "confirmed"),
                eq(
                  workspaceReservations.dotyposReservationId,
                  input.previousDotyposReservationId
                )
              )
            )
            .returning({ id: workspaceReservations.id })
            .pipe(Effect.map((updated) => updated.length > 0)),
      };
    })
  );
}

type ItemBase = Pick<
  OpenSpaceExtensionItem,
  "reservationId" | "passId" | "date" | "dotyposReservationId"
>;

const failedItem = (
  base: ItemBase,
  error: { readonly _tag: string },
  pinNeedsReissue: boolean,
  orphanDotyposReservationId?: DotyposReservationId
): OpenSpaceExtensionItem => ({
  ...base,
  outcome: "failed",
  pinNeedsReissue,
  failure: error._tag,
  ...(orphanDotyposReservationId !== undefined && {
    orphanDotyposReservationId,
  }),
});

/** The Workspace row no longer points at the booking being re-seated. */
class OpenSpaceReservationChanged extends Data.TaggedError(
  "OpenSpaceReservationChanged"
)<{ readonly reservationId: WorkspaceReservationId }> {}

const pragueTime = (date: string, plainTime: string) =>
  Temporal.PlainDate.from(date)
    .toZonedDateTime({
      timeZone: workspaceSiteConstants.location.timeZone,
      plainTime,
    })
    .toInstant();

/** Bookings made while Open Space closed at 17:00 span 00:00–17:00 Prague. */
const hasLegacyBounds = (
  date: string,
  startsAt: Temporal.Instant,
  endsAt: Temporal.Instant
) =>
  startsAt.equals(pragueTime(date, "00:00")) &&
  endsAt.equals(pragueTime(date, "17:00"));

const toDotyposWindow = (interval: ReservationInterval) => ({
  startDate: temporalInstantToDate(Temporal.Instant.from(interval.startsAt)),
  endDate: temporalInstantToDate(Temporal.Instant.from(interval.endsAt)),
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
  const today = getWorkspaceDate(yield* currentInstant).toString();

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

  const items: OpenSpaceExtensionItem[] = [];
  const targets = rows.flatMap((row) => {
    const record = byId.get(row.dotyposReservationId);
    if (!record) return [];
    const bookedReservation = decodeBookedReservation(record);
    const booked = Option.getOrUndefined(bookedReservation.interval);
    if (!booked) return [];
    const date =
      row.serviceDate ?? getWorkspaceDate(booked.startsAt).toString();
    if (date < fromDate) return [];
    if (date < today) {
      items.push({
        reservationId: row.id,
        passId: row.passId,
        date,
        dotyposReservationId: record.id,
        outcome: "skipped-ended",
      });
      return [];
    }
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
  const report = (): OpenSpaceExtensionReport => ({
    apply,
    fromDate,
    inspectedCount: items.length,
    items,
    skippedConflicts: items.filter(
      ({ outcome }) => outcome === "skipped-conflict"
    ),
  });
  if (targets.length === 0) return report();

  const dates = targets.map(({ date }) => date).sort();
  const [tables, initialActive] = yield* Effect.all([
    dotypos.getTables(),
    dotypos.listActiveReservationsOverlapping(
      toDotyposWindow({
        startsAt: getCoworkReservationInterval(
          "open-space",
          dates[0] ?? fromDate
        ).startsAt,
        endsAt: getCoworkReservationInterval(
          "open-space",
          dates[dates.length - 1] ?? fromDate
        ).endsAt,
      })
    ),
  ]);

  const openSpaceTables = yield* Effect.fromResult(
    decodeTableCandidates(
      getWorkspaceTableCandidatesByPredicate(tables, (tags) =>
        isWorkspaceCoworkTableCandidate(tags, { entryTier: "open-space" })
      )
    )
  );

  // A dry run plans against one snapshot that later bookings on the same date
  // see updated; an applied write rereads its date under the capacity lock.
  let activeRecords: readonly DotyposReservation[] = initialActive;

  const extendItem = Effect.fnUntraced(function* ({
    row,
    record,
    date,
    bookedStartsAt,
    bookedEndsAt,
    seats,
  }: (typeof targets)[number]) {
    const base: ItemBase = {
      reservationId: row.id,
      passId: row.passId,
      date,
      dotyposReservationId: record.id,
    };

    if (record.status !== "CONFIRMED") {
      return { ...base, outcome: "skipped-not-confirmed" } as const;
    }

    const targetInterval = getCoworkReservationInterval("open-space", date);
    const targetStartsAt = Temporal.Instant.from(targetInterval.startsAt);
    const targetEndsAt = Temporal.Instant.from(targetInterval.endsAt);

    const loadedGrant = yield* Effect.result(
      reservationAccess.loadGrant(row.id)
    );
    if (Result.isFailure(loadedGrant)) {
      return failedItem(base, loadedGrant.failure, false);
    }
    const grant = loadedGrant.success;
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
        return { ...base, outcome: "already-extended" } as const;
      }
      if (apply) {
        const reissued = yield* Effect.result(reissuePin);
        if (Result.isFailure(reissued)) {
          return failedItem(base, reissued.failure, pinNeedsReissue);
        }
      }
      return {
        ...base,
        outcome: apply ? "reissued-pin-only" : "would-reissue-pin-only",
        pinNeedsReissue,
        pinReissued: apply,
      } as const;
    }

    if (!hasLegacyBounds(date, bookedStartsAt, bookedEndsAt)) {
      return {
        ...base,
        outcome: "skipped-unexpected-bounds",
        pinNeedsReissue,
      } as const;
    }

    if (apply) {
      const current = yield* Effect.result(
        dotypos.listActiveReservationsOverlapping(
          toDotyposWindow(targetInterval)
        )
      );
      if (Result.isFailure(current)) {
        return failedItem(base, current.failure, pinNeedsReissue);
      }
      const latest = current.success.find(({ id }) => id === record.id);
      if (
        latest?.status !== "CONFIRMED" ||
        latest.endDate !== record.endDate ||
        latest._tableId !== record._tableId
      ) {
        return {
          ...base,
          outcome: "skipped-changed",
          pinNeedsReissue,
        } as const;
      }
      activeRecords = current.success;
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
          return failedItem(base, updated.failure, pinNeedsReissue);
        }
        endDate = updated.success.endDate ?? endDate;
        activeRecords = [...others, { ...record, endDate }];
        const reissued = yield* Effect.result(reissuePin);
        if (Result.isFailure(reissued)) {
          return failedItem(base, reissued.failure, pinNeedsReissue);
        }
      }
      activeRecords = [...others, { ...record, endDate }];
      return {
        ...base,
        fromTableId: record._tableId ?? null,
        toTableId: currentTable.table.id,
        outcome: apply ? "extended-in-place" : "would-extend-in-place",
        pinNeedsReissue,
        pinReissued: apply && pinNeedsReissue,
      } as const;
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
      selectOpenSpaceTableFromCandidates(freeTables, tables, fullOccupancy)
    );
    const replacementTable = Result.isSuccess(selected)
      ? selected.success
      : undefined;

    if (!replacementTable) {
      return {
        ...base,
        fromTableId: record._tableId ?? null,
        outcome: "skipped-conflict",
        pinNeedsReissue,
      } as const;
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
      return {
        ...base,
        fromTableId: record._tableId ?? null,
        toTableId: replacementTable.id,
        outcome: "would-reseat-and-extend",
        pinNeedsReissue,
        pinReissued: false,
      } as const;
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
                store
                  .updateReseatedReservation({
                    reservationId: row.id,
                    previousDotyposReservationId: record.id,
                    dotyposReservationId: created.id,
                    ...(row.passId !== null && {
                      passDayTableId: replacementTable.id,
                    }),
                  })
                  .pipe(
                    Effect.filterOrFail(
                      (moved) => moved,
                      () =>
                        new OpenSpaceReservationChanged({
                          reservationId: row.id,
                        })
                    )
                  )
              ),
              Effect.tapError(() =>
                Effect.ignore(dotypos.cancelReservation(created.id))
              )
            )
          )
        )
    );
    if (Result.isFailure(reseated)) {
      return failedItem(base, reseated.failure, pinNeedsReissue);
    }
    const confirmed = reseated.success;
    const reseatedBase = { ...base, dotyposReservationId: confirmed.id };
    // The row already points at the new booking: report a failed cleanup or
    // PIN reissue for that booking instead of retrying the re-seat. The old
    // booking keeps its table until its cancel succeeds.
    activeRecords = [...others, record, confirmed];
    const cancelled = yield* Effect.result(
      dotypos.cancelReservation(record.id)
    );
    if (Result.isFailure(cancelled)) {
      return failedItem(
        reseatedBase,
        cancelled.failure,
        pinNeedsReissue,
        record.id
      );
    }
    activeRecords = [...others, confirmed];
    const reissued = yield* Effect.result(reissuePin);
    if (Result.isFailure(reissued)) {
      return failedItem(reseatedBase, reissued.failure, pinNeedsReissue);
    }
    return {
      ...reseatedBase,
      fromTableId: record._tableId ?? null,
      toTableId: replacementTable.id,
      outcome: "reseated-and-extended",
      pinNeedsReissue,
      pinReissued: pinNeedsReissue,
    } as const;
  });

  for (const target of targets) {
    const work = extendItem(target);
    if (!apply) {
      items.push(yield* work);
      continue;
    }
    const base: ItemBase = {
      reservationId: target.row.id,
      passId: target.row.passId,
      date: target.date,
      dotyposReservationId: target.record.id,
    };
    const locked = yield* Effect.result(
      withWorkspaceReservationCapacity(
        getCoworkReservationInterval("open-space", target.date),
        work
      )
    );
    items.push(
      Result.isSuccess(locked)
        ? locked.success
        : failedItem(base, locked.failure, false)
    );
  }

  return report();
});

import {
  type DotyposCustomerId,
  type DotyposReadFailure,
  type DotyposReservationId,
  DotyposService,
} from "@deskohub/dotypos";
import { getOfficeReservationSelection } from "@deskohub/workspace-domain/features/reservation/office-reservation.i18n";
import {
  type CustomerLastReservation,
  type CustomerLastReservationForKind,
  isCustomerLastReservationForKind,
} from "@deskohub/workspace-domain/features/reservation/reservation-existing-customer";
import { and, desc, eq, isNotNull, sql } from "drizzle-orm";
import type { EffectDrizzleQueryError } from "drizzle-orm/effect-core";
import { Context, Effect, Layer, Match, Option } from "effect";
import type { SqlError } from "effect/sql/SqlError";
import { WorkspaceDatabase } from "@/db/database.service";
import { workspaceReservations } from "@/db/schema";
import { isWorkspaceCoworkCurrentProductTier } from "@/features/checkout/product-catalog";
import {
  type BookedReservation,
  decodeBookedReservation,
} from "@/features/reservation/backend/booked-reservation";
import { StoredReservationDetails } from "@/features/reservation/backend/stored-reservation-details.server";
import { getMeetingRoomReservationDurationKey } from "@/features/reservation/meeting-room-reservation-duration";
import { findMeetingRoomReservationDuration } from "@/features/reservation/meeting-room-reservation-time";
import type { StoredWorkspaceReservationDetails } from "@/features/reservation/persistence-contracts";
import type { WorkspaceReservationKind } from "@/features/reservation/reservation-kind";
import { WorkspaceDotyposLayer } from "@/shared/backend/config/dotypos.config";

type CustomerLastReservationError =
  | EffectDrizzleQueryError
  | SqlError
  | DotyposReadFailure;

interface ICustomerLastReservationService {
  /**
   * The options of the customer's latest confirmed reservation of a family,
   * or null when there is none or it no longer maps onto a current offer.
   */
  readonly load: <Kind extends WorkspaceReservationKind>(
    dotyposCustomerId: DotyposCustomerId,
    kind: Kind
  ) => Effect.Effect<
    CustomerLastReservationForKind<Kind> | null,
    CustomerLastReservationError
  >;
}

export class CustomerLastReservationService extends Context.Service<
  CustomerLastReservationService,
  ICustomerLastReservationService
>()("@deskohub-workspace/reservation/CustomerLastReservationService") {
  static Default = Layer.effect(
    this,
    Effect.gen(function* () {
      const { db } = yield* WorkspaceDatabase;
      const dotypos = yield* DotyposService;

      // None when the row has no Dotypos reservation or Dotypos lost it.
      const readBooked = ({
        dotyposReservationId,
        reservationDetails,
      }: {
        readonly dotyposReservationId: DotyposReservationId | null;
        readonly reservationDetails: StoredWorkspaceReservationDetails;
      }): Effect.Effect<
        Option.Option<BookedReservation>,
        DotyposReadFailure
      > =>
        dotyposReservationId
          ? dotypos
              .getReservationsByIds([dotyposReservationId])
              .pipe(
                Effect.map((reservations) =>
                  Option.map(
                    Option.fromUndefinedOr(
                      reservations.get(dotyposReservationId)
                    ),
                    (reservation) =>
                      decodeBookedReservation(reservation, reservationDetails)
                  )
                )
              )
          : Effect.succeed(Option.none());

      const loadLatest = Effect.fn("CustomerLastReservationService.load")(
        function* (
          dotyposCustomerId: DotyposCustomerId,
          kind: WorkspaceReservationKind
        ) {
          const [row] = yield* db
            .select({
              dotyposReservationId: workspaceReservations.dotyposReservationId,
              reservationDetails: workspaceReservations.reservationDetails,
            })
            .from(workspaceReservations)
            .where(
              and(
                eq(workspaceReservations.dotyposCustomerId, dotyposCustomerId),
                isNotNull(workspaceReservations.reservationConfirmedAt),
                sql`${StoredReservationDetails.kind} = ${kind}`
              )
            )
            .orderBy(desc(workspaceReservations.createdAt))
            .limit(1);
          if (!row) return null;
          // A malformed document names no options to repeat.
          const stored = StoredReservationDetails.project(
            row.reservationDetails
          );
          if (Option.isNone(stored)) return null;
          const reservationDetails = stored.value;
          const booking = {
            dotyposReservationId: row.dotyposReservationId,
            reservationDetails,
          };

          return yield* Match.value(reservationDetails).pipe(
            Match.discriminatorsExhaustive("kind")({
              cowork: (details) =>
                Effect.succeed<CustomerLastReservation | null>(
                  isWorkspaceCoworkCurrentProductTier(details.entryTier)
                    ? {
                        kind: "cowork",
                        entryTier: details.entryTier,
                        coffee: details.coffee,
                        ...(details.monitorOption && {
                          monitorOption: details.monitorOption,
                        }),
                      }
                    : null
                ),
              "meeting-room": () =>
                readBooked(booking).pipe(
                  Effect.map((booked): CustomerLastReservation | null =>
                    booked.pipe(
                      Option.flatMap(({ interval }) => interval),
                      Option.flatMapNullishOr(
                        findMeetingRoomReservationDuration
                      ),
                      Option.map(
                        (duration): CustomerLastReservation => ({
                          kind: "meeting-room",
                          duration:
                            getMeetingRoomReservationDurationKey(duration),
                        })
                      ),
                      Option.getOrNull
                    )
                  )
                ),
              office: () =>
                readBooked(booking).pipe(
                  Effect.map((booked): CustomerLastReservation | null =>
                    booked.pipe(
                      Option.flatMap(({ interval, seats }) =>
                        Option.all({ interval, seats })
                      ),
                      Option.flatMapNullishOr(({ interval, seats }) =>
                        getOfficeReservationSelection({ ...interval, seats })
                      ),
                      Option.map(
                        (selection): CustomerLastReservation => ({
                          kind: "office",
                          ...selection,
                        })
                      ),
                      Option.getOrNull
                    )
                  )
                ),
              table: (details) =>
                readBooked(booking).pipe(
                  Effect.map((booked): CustomerLastReservation | null => {
                    const seats =
                      booked.pipe(
                        Option.flatMap((reservation) => reservation.seats),
                        Option.getOrUndefined
                      ) ?? details.seats;
                    return seats === undefined
                      ? null
                      : { kind: "table", seats };
                  })
                ),
            })
          );
        }
      );

      const load = <Kind extends WorkspaceReservationKind>(
        dotyposCustomerId: DotyposCustomerId,
        kind: Kind
      ) =>
        loadLatest(dotyposCustomerId, kind).pipe(
          Effect.map((last) =>
            last !== null && isCustomerLastReservationForKind(last, kind)
              ? last
              : null
          )
        );

      return { load } satisfies ICustomerLastReservationService;
    })
  );

  static Live = this.Default.pipe(
    Layer.provide(
      Layer.mergeAll(WorkspaceDatabase.Default, WorkspaceDotyposLayer)
    )
  );
}

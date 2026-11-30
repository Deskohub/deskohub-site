import {
  type DotyposReservationId,
  DotyposReservationIdSchema,
  DotyposService,
} from "@deskohub/dotypos";
import type {
  StoredWorkspaceReservationDetails,
  WorkspaceReservationId,
} from "@deskohub/workspace-domain/features/reservation/persistence-contracts";
import { Context, Data, Effect, Layer, Option, Schema } from "effect";
import { ContainerDotypos } from "../../../shared/container-dotypos";
import { decodeBookedReservation } from "./booked-reservation";
import {
  type WorkspaceReservation,
  WorkspaceReservationRepository,
} from "./workspace-reservation.repository";

export class ReservationBookingDetailsError extends Data.TaggedError(
  "ReservationBookingDetailsError"
)<{
  readonly reservationId: WorkspaceReservationId;
  readonly errorCode:
    | "reservation_load_failed"
    | "dotypos_reservation_missing"
    | "dotypos_reservation_load_failed"
    | "dotypos_reservation_date_invalid"
    | "dotypos_reservation_seats_invalid";
  readonly message: string;
  readonly cause?: unknown;
}> {}

/** What Dotypos holds for a reservation: its booked span and seats. */
export type ReservationBookingDetail = {
  readonly dotyposReservationId: DotyposReservationId;
  readonly reservationDetails: StoredWorkspaceReservationDetails;
  /** The booked start, without any early setup. */
  readonly reservedFrom: Temporal.Instant;
  readonly reservedUntil: Temporal.Instant;
  readonly seats: number;
};

export type BookedWorkspaceReservation = Pick<
  WorkspaceReservation,
  "id" | "dotyposReservationId" | "reservationDetails"
>;

export interface IReservationBookingDetails {
  /** Reads the reservation, then what Dotypos holds for it. */
  readonly get: (
    id: WorkspaceReservationId
  ) => Effect.Effect<ReservationBookingDetail, ReservationBookingDetailsError>;
  /** What Dotypos holds for a reservation already read. */
  readonly read: (
    reservation: BookedWorkspaceReservation
  ) => Effect.Effect<ReservationBookingDetail, ReservationBookingDetailsError>;
}

/**
 * The booked span and seats of a stored reservation as Dotypos holds them,
 * without the placement a customer's reservation page shows.
 */
export class ReservationBookingDetails extends Context.Service<
  ReservationBookingDetails,
  IReservationBookingDetails
>()("@deskohub/workspace-backend/reservation/ReservationBookingDetails") {
  static Default = Layer.effect(
    this,
    Effect.gen(function* () {
      const reservations = yield* WorkspaceReservationRepository;
      const dotypos = yield* DotyposService;

      const read = Effect.fn("ReservationBookingDetails.read")(function* (
        reservation: BookedWorkspaceReservation
      ) {
        const fail = (
          errorCode: ReservationBookingDetailsError["errorCode"],
          message: string,
          cause?: unknown
        ) =>
          new ReservationBookingDetailsError({
            reservationId: reservation.id,
            errorCode,
            message,
            cause,
          });
        const dotyposReservationId = Schema.decodeUnknownOption(
          DotyposReservationIdSchema
        )(reservation.dotyposReservationId?.trim() || undefined);
        if (Option.isNone(dotyposReservationId)) {
          return yield* fail(
            "dotypos_reservation_missing",
            "Workspace reservation has no Dotypos reservation ID."
          );
        }
        // A reservation Dotypos no longer has fails the same load error.
        const provider = yield* dotypos
          .getReservation(dotyposReservationId.value)
          .pipe(
            Effect.flatMap(Effect.fromOption),
            Effect.mapError((cause) =>
              fail(
                "dotypos_reservation_load_failed",
                "Workspace Dotypos reservation could not be loaded.",
                cause
              )
            )
          );
        const booked = decodeBookedReservation(
          provider.reservation,
          reservation.reservationDetails
        );
        if (Option.isNone(booked.interval)) {
          return yield* fail(
            "dotypos_reservation_date_invalid",
            "Workspace Dotypos reservation interval is invalid."
          );
        }
        if (Option.isNone(booked.seats)) {
          return yield* fail(
            "dotypos_reservation_seats_invalid",
            "Workspace Dotypos reservation seats are invalid."
          );
        }
        return {
          dotyposReservationId: dotyposReservationId.value,
          reservationDetails: reservation.reservationDetails,
          reservedFrom: booked.interval.value.startsAt,
          reservedUntil: booked.interval.value.endsAt,
          seats: booked.seats.value,
        } satisfies ReservationBookingDetail;
      });

      return {
        read,
        get: Effect.fn("ReservationBookingDetails.get")(function* (id) {
          const reservation = yield* reservations.findById(id).pipe(
            Effect.mapError(
              (cause) =>
                new ReservationBookingDetailsError({
                  reservationId: id,
                  errorCode: "reservation_load_failed",
                  message: "Workspace reservation could not be loaded.",
                  cause,
                })
            )
          );
          if (!reservation) {
            return yield* new ReservationBookingDetailsError({
              reservationId: id,
              errorCode: "reservation_load_failed",
              message: "Workspace reservation was not found.",
            });
          }
          return yield* read(reservation);
        }),
      } satisfies IReservationBookingDetails;
    })
  );

  static Live = this.Default.pipe(
    Layer.provide(WorkspaceReservationRepository.Default),
    Layer.provide(ContainerDotypos)
  );
}

import { Effect, Layer } from "effect";
import {
  PassReservationCancellationFailed,
  PassReservationCanceller,
} from "../passes/admin/pass-reservation-canceller";
import { ReservationAdministrationService } from "./reservation-administration.service";

/**
 * Pass changes cancel the bookings they release through the reservation
 * administration that `administration` builds.
 */
export const passReservationCancellerOver = <E, R>(
  administration: Layer.Layer<ReservationAdministrationService, E, R>
) =>
  Layer.effect(
    PassReservationCanceller,
    Effect.gen(function* () {
      const reservations = yield* ReservationAdministrationService;
      return {
        cancel: (input) =>
          reservations
            .cancel({ ...input, isEntrySettledByPassChange: true })
            .pipe(
              Effect.asVoid,
              Effect.mapError(
                (cause) => new PassReservationCancellationFailed({ cause })
              )
            ),
      };
    })
  ).pipe(Layer.provide(administration));

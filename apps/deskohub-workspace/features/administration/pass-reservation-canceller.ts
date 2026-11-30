import "server-only";

import {
  PassReservationCancellationFailed,
  PassReservationCanceller,
} from "@deskohub/workspace-backend/features/passes/admin/pass-reservation-canceller";
import { Effect, Layer } from "effect";
import { ReservationAdministrationService } from "./reservation-administration.service";

/** Pass changes cancel released bookings through the reservation administration. */
export const PassReservationCancellerLive = Layer.effect(
  PassReservationCanceller,
  Effect.gen(function* () {
    const reservations = yield* ReservationAdministrationService;
    return {
      cancel: (input) =>
        reservations.cancel(input).pipe(
          Effect.asVoid,
          Effect.mapError(
            (cause) => new PassReservationCancellationFailed({ cause })
          )
        ),
    };
  })
).pipe(Layer.provide(ReservationAdministrationService.Live));

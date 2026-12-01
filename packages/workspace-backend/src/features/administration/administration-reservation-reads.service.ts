import { Context, Effect, Layer } from "effect";
import { makeAdministrationBookingReads } from "./administration-booking-reads";
import { makeAdministrationOverviewReads } from "./administration-overview-reads";
import { makeAdministrationReadCore } from "./administration-read-core";
import { makeAdministrationReservationReads } from "./administration-reservation-reads";
import { AdministrationCustomerDirectory } from "./customer-directory.service";

const makeReads = Effect.gen(function* () {
  const readCore = yield* makeAdministrationReadCore;
  return {
    ...(yield* makeAdministrationReservationReads(readCore)),
    ...(yield* makeAdministrationBookingReads(readCore)),
    ...(yield* makeAdministrationOverviewReads),
  };
});

/**
 * What administration reads about reservations and bookings: the Overview,
 * the reservation and booking lists, one of each, and the reservation export,
 * over Postgres, Dotypos and PostHog history.
 */
export class AdministrationReservationReads extends Context.Service<
  AdministrationReservationReads,
  Effect.Success<typeof makeReads>
>()("@deskohub-workspace/administration/AdministrationReservationReads") {
  static Default = Layer.effect(this, makeReads).pipe(
    // The directory has one implementation: tests substitute `DotyposService` beneath it.
    Layer.provideMerge(AdministrationCustomerDirectory.Default)
  );
}

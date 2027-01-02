import {
  type DotyposReservation,
  type DotyposReservationId,
  DotyposService,
  retryDotyposRead,
} from "@deskohub/dotypos";
import { Effect } from "effect";

/** The live bookings of pass days by number. Fails when Dotypos cannot be read. */
export const readPassDayBookings = Effect.fnUntraced(function* (
  ids: readonly DotyposReservationId[],
  /** `retried` when a brief Dotypos error must not end what the caller does. */
  { retried = false }: { readonly retried?: boolean } = {}
) {
  const dotypos = yield* DotyposService;
  if (ids.length === 0) return new Map<string, DotyposReservation>();
  const list = dotypos.getReservationsByIds(ids, { concurrency: 1 });
  const found = new Map(yield* retried ? retryDotyposRead(list) : list);
  // A list can omit a booking. Only its own address proves it is gone.
  for (const id of ids) {
    if (found.has(id)) continue;
    const booking = yield* dotypos.getReservationWithoutCustomer(id).pipe(
      Effect.catchIf(
        (error) =>
          error._tag === "DotyposRejected" && error.reason === "not-found",
        () => Effect.succeed(undefined)
      )
    );
    if (booking) found.set(id, booking);
  }
  return found;
});

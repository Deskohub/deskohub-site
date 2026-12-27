import { useAtomValue } from "@effect/atom-react";
import { AsyncResult } from "effect/reactivity";
import { Redirect } from "expo-router";
import { useCutOffReservation } from "../../src/account/reservations/withdrawal-cut-off";
import { orderStatusHref } from "../../src/booking/booking-routes";
import { startTabAtom, startTabHref } from "../../src/routing/start-tab";

/**
 * The signed-in app opens on its start tab: Today when a booking is
 * coming up, otherwise Book. Nothing shows during the device read it takes
 * (see `startTabAtom`). Back from a sign-in that cut off a withdrawal, it
 * opens that reservation.
 */
export default function IndexRoute() {
  const startTab = useAtomValue(startTabAtom);
  const cutOffReservation = useCutOffReservation();
  if (cutOffReservation !== undefined)
    return <Redirect href={orderStatusHref(cutOffReservation)} />;
  return (
    AsyncResult.isSuccess(startTab) && (
      <Redirect href={startTabHref[startTab.value]} />
    )
  );
}

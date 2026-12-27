import type { CustomerReservationFamily } from "@deskohub/workspace-customer-api";
import { Option } from "effect";
import {
  useIsFocused,
  useLocalSearchParams,
  useRoute,
  useRouter,
} from "expo-router";
import { useEffect } from "react";
import { trackBookingStarted } from "../../analytics/events";
import {
  type BookingPreselection,
  bookingPreselectionOf,
} from "../booking-preselection";
import { bookHref } from "../booking-routes";
import type { CheckoutRestartReason } from "../checkout/booking-problem";
import {
  type BookingFamily,
  reservationKindOf,
} from "../selection/booking-selection";
import { useRestartReasonInView } from "./restart-reason";

/** Reports the booking started once, when the family's screen opens. */
export const useBookingStarted = (family: BookingFamily) => {
  useEffect(() => {
    trackBookingStarted(reservationKindOf(family));
  }, [family]);
};

/**
 * Why checkout sent the customer back here, from the `restart` parameter,
 * while the screen is in view (see `useRestartReasonInView`).
 */
export const useRestartReason = (
  reread: () => void,
  { refreshOnOpen = false }: { readonly refreshOnOpen?: boolean } = {}
): Option.Option<CheckoutRestartReason> => {
  const { restart } = useLocalSearchParams<{ restart?: string }>();
  return useRestartReasonInView(restart, useIsFocused(), reread, refreshOnOpen);
};

/**
 * The selection the family's screen was opened with ("Book again"), from
 * its route params; none when it opened empty. A dateless one belongs to this
 * visit: booking the same choices again later starts without the date picked
 * now.
 */
export const useBookingPreselection = (
  family: CustomerReservationFamily
): Option.Option<BookingPreselection> => {
  const { key: visit } = useRoute();
  return Option.map(
    bookingPreselectionOf(family, useLocalSearchParams()),
    (preselection) =>
      preselection.selection.date === undefined
        ? { ...preselection, visit }
        : preselection
  );
};

/**
 * Opens the choice of spaces instead of a "Book again" whose space is no
 * longer offered (`closed`). Only while the form is in view: it stays mounted
 * under the checkout, which a space that closes meanwhile must not end.
 */
export const useLeaveClosedSpace = (closed: boolean) => {
  const router = useRouter();
  const focused = useIsFocused();
  useEffect(() => {
    if (closed && focused) router.dismissTo(bookHref);
  }, [closed, focused, router]);
};

import type {
  CustomerBookedSelection,
  CustomerOrderState,
} from "@deskohub/workspace-customer-api";
import {
  bookAgainHref,
  repeatChoicesHref,
  teamTableSeatsHref,
} from "../../booking/booking-preselection";
import {
  bookFamilyHref,
  bookHref,
  bookKindHref,
} from "../../booking/booking-routes";
import { isTeamTableProduct } from "./reservation-labels";
import type { ReservationListRow } from "./reservation-list-model";
import { teamTableRebookingHref } from "./team-table-rebooking";

/** The desk a booking was of, when its type can still be booked. */
export const bookableDeskOf = (product: ReservationListRow["product"]) =>
  product.kind === "cowork" &&
  (product.tier === "open-space" || product.tier === "reserved-desk")
    ? { family: "cowork" as const, tier: product.tier }
    : undefined;

/**
 * Book again for a finished booking: its choices without the old date and
 * time, else its desk type and stay, else its kind of space.
 */
export const repeatBookingHref = ({
  product,
  bookedSelection,
  seats,
  teamTable = product !== undefined && isTeamTableProduct(product),
}: Partial<
  Pick<ReservationListRow, "product" | "bookedSelection" | "seats">
> & {
  readonly teamTable?: boolean;
}) => {
  if (teamTable) {
    const bookedSeats =
      (product?.kind === "other" ? product.teamTable?.seats : undefined) ??
      seats;
    return bookedSeats === undefined || bookedSeats === null
      ? bookFamilyHref("table")
      : teamTableSeatsHref(bookedSeats);
  }
  if (bookedSelection !== undefined) return repeatChoicesHref(bookedSelection);
  const desk = product && bookableDeskOf(product);
  return product?.kind === "cowork" && desk
    ? repeatChoicesHref({ selection: { ...desk, stay: product.stay } })
    : bookKindHref(product?.kind);
};

type BookedTable = Parameters<typeof teamTableRebookingHref>[0];

type EndedOrder = Pick<
  CustomerOrderState,
  "status" | "paymentStatus" | "reservationCancelled"
>;

/**
 * Whether the order ended unpaid, its payment never started included, so its
 * customer never had the date they chose. A booking cancelled after it was
 * made is not one of these.
 */
const endedUnpaid = ({
  status,
  paymentStatus,
  reservationCancelled,
}: EndedOrder) =>
  reservationCancelled
    ? paymentStatus === "not_started"
    : status === "payment_failed" ||
      status === "cancelled" ||
      status === "expired";

/**
 * Where an order's Book again leads. After a payment that ended unpaid it
 * opens the selection as it was, date included, as the website's Try again
 * does; any other order's date is over, so only its choices carry over.
 * `booked` is what the order booked, when it is known.
 */
export const orderRebookingHref = (
  order: EndedOrder,
  booked: CustomerBookedSelection | BookedTable | undefined
) => {
  if (booked === undefined) return bookHref;
  const keepsDate = endedUnpaid(order);
  if ("selection" in booked) {
    return keepsDate ? bookAgainHref(booked) : repeatChoicesHref(booked);
  }
  return keepsDate
    ? teamTableRebookingHref(booked)
    : repeatBookingHref({
        teamTable: true,
        seats: booked.product?.seats ?? booked.seats ?? null,
      });
};

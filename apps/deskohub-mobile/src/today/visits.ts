import { Option } from "effect";
import { isTeamTableProduct } from "../account/reservations/reservation-labels";
import {
  type ReservationGroups,
  type ReservationListRow,
  reservationStatusTarget,
} from "../account/reservations/reservation-list-model";
import { bookAgainHref } from "../booking/booking-preselection";
import { bookFamilyHref, bookKindHref } from "../booking/booking-routes";
import { addDays, type PragueDate } from "../booking/selection/prague-date";

/** Keep an active visit ahead of later bookings even if the cached list is out of order. */
export function visitsAt(groups: ReservationGroups, now: Date) {
  const current = [
    ...Option.toArray(groups.featured),
    ...groups.moreCurrent,
  ].filter(
    (row) =>
      row.status !== "cancelled" &&
      !(row.endsAt && Date.parse(row.endsAt) <= now.getTime())
  );
  const time = (row: ReservationListRow) =>
    row.startsAt ? Date.parse(row.startsAt) : Number.POSITIVE_INFINITY;
  current.sort((a, b) => time(a) - time(b));
  const active =
    current.find((row) => row.todayAccess !== undefined) ??
    current.find(
      (row) => row.status === "confirmed" && time(row) <= now.getTime()
    );
  const first = active ?? current[0];
  const other = current.filter((row) => row !== first);
  const pending = other.flatMap((row) => {
    if (row.status !== "pending" && row.status !== "requires-attention")
      return [];
    return Option.toArray(reservationStatusTarget(row)).map((orderId) => ({
      row,
      orderId,
    }));
  })[0];
  const repeat =
    active ?? groups.past.find((row) => row.status === "confirmed");
  return {
    active,
    first,
    other,
    pending,
    // A real upcoming visit takes precedence over a rebooking suggestion.
    repeat: current.some((row) => row !== active) ? undefined : repeat,
  };
}

/** Carry a desk preference forward, never an old payment method or an expired date. */
export function nextDesk(row: ReservationListRow, today: PragueDate) {
  const selection = row.bookedSelection?.selection;
  if (selection?.family === "cowork")
    return { ...selection, date: addDays(today, 1) };
  if (row.product.kind !== "cowork") return undefined;
  const { tier } = row.product;
  if (tier !== "open-space" && tier !== "reserved-desk") return undefined;
  return { family: "cowork" as const, tier, date: addDays(today, 1) };
}

export function repeatHref(row: ReservationListRow, today: PragueDate) {
  const selection = nextDesk(row, today);
  if (selection) return bookAgainHref({ selection });
  return isTeamTableProduct(row.product)
    ? bookFamilyHref("table")
    : bookKindHref(row.product.kind);
}

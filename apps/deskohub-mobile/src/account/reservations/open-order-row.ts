import {
  CustomerReservationOrderId,
  type CustomerReservationProduct,
  type CustomerReservationStatus,
} from "@deskohub/workspace-customer-api";
import { Option } from "effect";
import type { CheckoutRequest } from "../../booking/checkout/checkout-flow";
import type { OpenOrder, OpenOrders } from "../../booking/checkout/open-orders";
import type { BookingSelection } from "../../booking/selection/booking-selection";
import { coworkDayEndTime } from "../../booking/selection/cowork-selection";
import {
  addDays,
  type PragueDate,
  pragueInstant,
  pragueMidnight,
} from "../../booking/selection/prague-date";
import type {
  ListedReservation,
  ReservationListRow,
} from "./reservation-list-model";

const at = (date: PragueDate, time: string): Date => {
  const [hour = 0, minute = 0] = time.split(":").map(Number);
  return pragueInstant({ date, hour, minute });
};

const hourMillis = 60 * 60_000;

/** When the request's selection starts and ends, as the server books it. */
const timesOf = (request: CheckoutRequest): readonly [Date, Date] => {
  const { selection } = request;
  const { date } = selection;
  if (selection.family === "table") {
    const { startTime, endTime } = selection;
    const endDate = endTime <= startTime ? addDays(date, 1) : date;
    return [at(date, startTime), at(endDate, endTime)];
  }
  if (selection.startTime !== undefined) {
    const start = at(date, selection.startTime);
    const hours = selection.duration === "hour:4" ? 4 : 1;
    return [start, new Date(start.getTime() + hours * hourMillis)];
  }
  const booking = request._tag === "Booking" ? request : undefined;
  if (selection.stay === "overnight" && booking?.overnightStay) {
    const { startTime, endTime } = booking.overnightStay;
    return [at(date, startTime), at(addDays(date, 1), endTime)];
  }
  const midnight = pragueMidnight(addDays(selection.endDate ?? date, 1));
  return [
    pragueMidnight(date),
    Option.match(coworkDayEndTime(booking?.dayHours, date), {
      onNone: () => midnight,
      onSome: (time) => at(date, time),
    }),
  ];
};

const productOf = (selection: BookingSelection): CustomerReservationProduct => {
  switch (selection.family) {
    case "table":
      return { kind: "other", family: "table" };
    case "cowork":
      return {
        kind: "cowork",
        tier: selection.tier ?? "open-space",
        ...(selection.stay && { stay: selection.stay }),
      };
    default:
      return { kind: selection.family };
  }
};

/** The booking as the checkout asked for it, until the list has its row. */
const requestedRow = (
  orderId: string,
  { request }: OpenOrder
): ReservationListRow => {
  const { selection, earlySetup } = request;
  const [startsAt, endsAt] = timesOf(request);
  return {
    id: orderId,
    orderId: CustomerReservationOrderId.make(orderId),
    product: productOf(selection),
    startsAt: startsAt.toISOString(),
    endsAt: endsAt.toISOString(),
    seats: selection.seats ?? null,
    status: "pending",
    ...(selection.family !== "table" && {
      bookedSelection: {
        selection,
        ...(earlySetup === undefined ? {} : { earlySetup }),
      },
    }),
  };
};

/**
 * The newest outcome of an order the app knows, over what the list says of it.
 * The list settles the orders it has an outcome for as it arrives
 * (`settledByHistory`), so an order's own outcome is newer than the list's,
 * and a payment sent since it ended outdates that end. Until the server knows
 * more, any other outcome in the list stands.
 */
const newestStatus = (
  order: OpenOrder,
  listed: CustomerReservationStatus
): CustomerReservationStatus => {
  switch (order._tag) {
    case "Ended":
      return "cancelled";
    case "Held":
      return listed;
    case "Sent":
      return order.status === "pending" && listed !== "cancelled"
        ? listed
        : order.status;
  }
};

/** `row` with its order's newest outcome; the list's other details stay. */
const withNewestStatus = (
  row: ReservationListRow,
  order: OpenOrder
): ReservationListRow => {
  const status = newestStatus(order, row.status);
  const confirming = order._tag === "Sent" && status === "pending";
  if (status === row.status && !confirming) return row;
  const { todayAccess, withdrawal, ...kept } = row;
  return {
    ...(status === "cancelled" ? kept : row),
    status,
    ...(confirming && { confirming }),
  };
};

/**
 * The one set of reservations the app shows: the list's rows, each with its
 * newest outcome, and a row for each known order the list doesn't have. Made
 * before anything is grouped, sorted or featured.
 */
export const knownReservations = (
  listed: ReadonlyArray<ListedReservation>,
  orders: OpenOrders
): ReadonlyArray<ListedReservation> => {
  if (orders.size === 0) return listed;
  const has = new Set<string | undefined>(listed.map(({ row }) => row.orderId));
  return [
    ...listed.map((reservation) => {
      const { row, listedIn } = reservation;
      const order = row.orderId && orders.get(row.orderId);
      if (!order) return reservation;
      const newest = withNewestStatus(row, order);
      // Listed as past only because it was cancelled: its time decides now.
      const revived =
        listedIn === "past" &&
        row.status === "cancelled" &&
        newest.status !== "cancelled";
      return { row: newest, listedIn: revived ? "current" : listedIn };
    }),
    ...[...orders]
      .filter(([orderId]) => !has.has(orderId))
      .map(
        ([orderId, order]): ListedReservation => ({
          row: withNewestStatus(requestedRow(orderId, order), order),
          listedIn: "current",
        })
      ),
  ];
};

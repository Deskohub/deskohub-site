import {
  CustomerReservationOrderId,
  type CustomerReservationProduct,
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
import {
  groupsWithRows,
  type ReservationGroups,
  type ReservationListRow,
  rowsOf,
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

const rowOf = (orderId: string, order: OpenOrder): ReservationListRow => {
  const { request } = order;
  const { selection, earlySetup } = request;
  const [startsAt, endsAt] = timesOf(request);
  return {
    id: orderId,
    orderId: CustomerReservationOrderId.make(orderId),
    product: productOf(selection),
    startsAt: startsAt.toISOString(),
    endsAt: endsAt.toISOString(),
    seats: selection.seats ?? null,
    status: order._tag === "Sent" ? order.status : "pending",
    ...(selection.family !== "table" && {
      bookedSelection: {
        selection,
        ...(earlySetup === undefined ? {} : { earlySetup }),
      },
    }),
  };
};

/**
 * The server's groups with the open orders its list doesn't have yet, or has
 * as ended from before they were paid again. `confirming` is whether one of
 * those was sent for payment and the server hasn't said how that went.
 */
export const withOpenOrders = (
  groups: ReservationGroups,
  orders: OpenOrders
): { readonly groups: ReservationGroups; readonly confirming: boolean } => {
  const listed = new Set<string | undefined>(
    rowsOf(groups)
      .filter(({ status }) => status !== "cancelled")
      .map(({ orderId }) => orderId)
  );
  const missing = [...orders].filter(([orderId]) => !listed.has(orderId));
  return {
    groups:
      missing.length === 0
        ? groups
        : groupsWithRows(
            groups,
            missing.map(([orderId, order]) => rowOf(orderId, order))
          ),
    confirming: missing.some(
      ([, order]) => order._tag === "Sent" && order.status === "pending"
    ),
  };
};

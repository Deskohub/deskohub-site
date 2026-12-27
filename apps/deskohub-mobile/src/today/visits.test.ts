import { expect, test } from "bun:test";
import { CustomerReservationOrderId } from "@deskohub/workspace-customer-api";
import { DateTime, Option } from "effect";
import {
  type ReservationListRow,
  reservationGroups,
} from "../account/reservations/reservation-list-model";
import { bookingPreselectionOf } from "../booking/booking-preselection";
import { repeatHref, visitsAt } from "./visits";

const now = new Date("2026-12-31T12:00:00Z");
const visit: ReservationListRow = {
  id: "visit",
  product: { kind: "meeting-room" },
  startsAt: "2026-12-31T11:00:00Z",
  endsAt: "2026-12-31T14:00:00Z",
  status: "confirmed",
  seats: 1,
};
function groups(...current: ReservationListRow[]) {
  return reservationGroups(
    { current, past: [], unavailable: [] },
    DateTime.makeUnsafe(now)
  );
}
test("a current visit stays first across out-of-order reads, cancellations and expiry", () => {
  const later = {
    ...visit,
    id: "later",
    startsAt: "2026-12-31T16:00:00Z",
    endsAt: "2026-12-31T18:00:00Z",
  };
  const list = groups(later, { ...visit, status: "cancelled" }, visit);
  expect(visitsAt(list, now)).toMatchObject({ first: visit, other: [later] });
  expect(visitsAt(list, new Date("2026-12-31T14:00:00Z")).first).toEqual(later);
  expect(
    visitsAt(list, new Date("2026-12-31T18:00:00Z")).first
  ).toBeUndefined();
});
test("a desk rebooking preserves its options and rolls to the next Prague date", () => {
  const selection = {
    family: "cowork",
    tier: "open-space",
    coffee: true,
    date: "2026-11-18",
  } as const;
  const href = repeatHref(
    {
      ...visit,
      product: { kind: "cowork", tier: "open-space" },
      bookedSelection: { selection },
    },
    "2026-12-31"
  );
  const query = Object.fromEntries(
    new URL(href, "https://example.test").searchParams
  );
  expect(bookingPreselectionOf("cowork", query)).toEqual(
    Option.some({ selection: { ...selection, date: "2027-01-01" } })
  );
  expect(repeatHref(visit, "2026-12-31")).toBe("/book/meeting-room");
});
test("another space's rebooking keeps its choices without the old date", () => {
  expect(
    repeatHref(
      {
        ...visit,
        bookedSelection: {
          selection: {
            family: "meeting-room",
            date: "2026-11-18",
            startTime: "14:00",
            duration: "hour:4",
          },
        },
      },
      "2026-12-31"
    )
  ).toBe("/book/meeting-room?duration=hour%3A4");
  expect(
    repeatHref(
      { ...visit, product: { kind: "other", family: "table" }, seats: 5 },
      "2026-12-31"
    )
  ).toBe("/book/table?seats=5");
});

test("an outstanding payment keeps its own action alongside an active visit", () => {
  const orderId = CustomerReservationOrderId.make("order-pending");
  const due = { ...visit, id: "due", status: "pending" as const, orderId };
  const overview = visitsAt(groups(due, visit), now);
  expect(overview.first).toEqual(visit);
  expect(overview.pending).toEqual({ row: due, orderId });
  expect(overview.repeat).toBeUndefined();
});

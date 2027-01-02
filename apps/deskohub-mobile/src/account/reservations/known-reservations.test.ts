import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { CustomerReservationOrderId } from "@deskohub/workspace-customer-api";
import { DateTime, Option } from "effect";
import {
  OpenOrder,
  ordersAfterAnswer,
  settledByHistory,
} from "../../booking/checkout/open-orders";
import {
  type FakeCheckout,
  makeFakeCheckout,
} from "../../booking/testing/fake-checkout";
import { sampleHeldOrder } from "../../booking/testing/sample-held-order";
import { visitsAt } from "../../today/visits";
import {
  type ReservationHistoryRows,
  type ReservationListRow,
  reservationGroups,
} from "./reservation-list-model";

const orderId = CustomerReservationOrderId.make("order-1");
const now = DateTime.makeUnsafe("2026-11-10T11:00:00Z");

/** The visit's day, and where a booking that isn't cancelled belongs. */
const visits = {
  future: { day: "2026-11-11", section: "upcoming" },
  now: { day: "2026-11-10", section: "upcoming" },
  past: { day: "2026-11-09", section: "past" },
} as const;

/** What the app itself knows of the order. */
const local = {
  held: (held: OpenOrder) => held,
  sent: ({ attempt, request }: OpenOrder) =>
    OpenOrder.Sent({ attempt, request, sentBy: undefined, status: "pending" }),
  confirmed: ({ attempt, request }: OpenOrder) =>
    OpenOrder.Sent({
      attempt,
      request,
      sentBy: undefined,
      status: "confirmed",
    }),
  attention: ({ attempt, request }: OpenOrder) =>
    OpenOrder.Sent({
      attempt,
      request,
      sentBy: undefined,
      status: "requires-attention",
    }),
  ended: ({ attempt, request }: OpenOrder) =>
    OpenOrder.Ended({ attempt, request }),
};
type Local = keyof typeof local;

/** The list's row of the order, and whether it is newer than `local`. */
const answers = [
  "missing, older",
  "missing, newer",
  "pending, older",
  "pending, newer",
  "confirmed, older",
  "confirmed, newer",
  "requires-attention, older",
  "requires-attention, newer",
  "cancelled, older",
  "cancelled, newer",
] as const;

/** `unknown` is pending with the payment's result still to come. */
type Shown = ReservationListRow["status"] | "unknown" | "nothing";

// In the order of `answers`. An order paid again outdates an older end.
const expected: Record<Local, ReadonlyArray<Shown>> = {
  // biome-ignore format: a table
  held: ["pending", "pending", "pending", "pending", "confirmed", "confirmed", "requires-attention", "requires-attention", "cancelled", "cancelled"],
  // biome-ignore format: a table
  sent: ["unknown", "unknown", "unknown", "unknown", "confirmed", "confirmed", "requires-attention", "requires-attention", "unknown", "cancelled"],
  // biome-ignore format: a table
  confirmed: ["confirmed", "confirmed", "confirmed", "confirmed", "confirmed", "confirmed", "confirmed", "requires-attention", "confirmed", "cancelled"],
  // biome-ignore format: a table
  attention: ["requires-attention", "requires-attention", "requires-attention", "requires-attention", "requires-attention", "confirmed", "requires-attention", "requires-attention", "requires-attention", "cancelled"],
  // biome-ignore format: a table
  ended: ["cancelled", "nothing", "cancelled", "cancelled", "cancelled", "confirmed", "cancelled", "requires-attention", "cancelled", "cancelled"],
};

const cases = (Object.keys(local) as ReadonlyArray<Local>).flatMap((known) =>
  answers.flatMap((answer, index) =>
    (Object.keys(visits) as ReadonlyArray<keyof typeof visits>).map(
      (visit) => ({
        known,
        answer,
        visit,
        shown: expected[known][index] ?? "nothing",
      })
    )
  )
);

let checkout: FakeCheckout;
beforeAll(async () => {
  checkout = await makeFakeCheckout();
});
afterAll(() => checkout.dispose());

/** The app's order for a whole day, as `known`. */
const orderOn = (day: string, known: Local): OpenOrder => {
  const request = checkout.request({
    family: "cowork",
    tier: "open-space",
    date: day,
    coffee: true,
  });
  const held = sampleHeldOrder(checkout, orderId);
  if (held._tag !== "Held") throw new Error("expected a held order");
  return local[known](OpenOrder.Held({ ...held, request }));
};

/** A real booking after every other visit here. */
const later: ReservationListRow = {
  id: "later",
  orderId: CustomerReservationOrderId.make("order-later"),
  product: { kind: "office" },
  startsAt: "2026-12-01T08:00:00Z",
  endsAt: "2026-12-01T16:00:00Z",
  seats: 2,
  status: "confirmed",
};

const ids = (rows: ReadonlyArray<ReservationListRow>) =>
  rows.map((row) => row.id);

describe("an order the app knows, over the list's row of it", () => {
  test.each(cases)(
    "$known, listed $answer, visit $visit: $shown",
    ({ known, answer, visit, shown }) => {
      const { day, section } = visits[visit];
      const [listed, age] = answer.split(", ");
      const row: ReservationListRow | undefined =
        listed === "missing"
          ? undefined
          : {
              id: "listed",
              orderId,
              product: { kind: "cowork", tier: "open-space" },
              startsAt: `${day}T08:00:00Z`,
              endsAt: `${day}T20:00:00Z`,
              seats: null,
              status: listed as ReservationListRow["status"],
              setupStartsAt: `${day}T07:30:00Z`,
            };
      const isPast =
        row && (row.status === "cancelled" || visits[visit].section === "past");
      const history: ReservationHistoryRows = {
        current: [later, ...(row && !isPast ? [row] : [])],
        past: row && isPast ? [row] : [],
        unavailable: [],
      };
      const asked = new Map([[String(orderId), orderOn(day, known)]]);
      // A newer list was asked with the order as it is, and settles it.
      const orders =
        age === "newer"
          ? ordersAfterAnswer({
              asked,
              now: DateTime.toEpochMillis(now),
              settle: settledByHistory(
                [...history.current, ...history.past],
                Option.none()
              ),
            })(asked)
          : asked;

      const groups = reservationGroups(history, now, orders);

      const id = row?.id ?? orderId;
      const inPast = shown === "cancelled" || section === "past";
      const upcoming = shown !== "nothing" && !inPast;
      expect({
        featured: Option.map(groups.featured, (next) => next.id),
        moreCurrent: ids(groups.moreCurrent),
        past: ids(groups.past),
      }).toEqual({
        featured: Option.some(upcoming ? id : "later"),
        moreCurrent: upcoming ? ["later"] : [],
        past: shown !== "nothing" && inPast ? [id] : [],
      });
      // Today leads with the same booking.
      expect(visitsAt(groups, DateTime.toDate(now)).first?.id).toBe(
        upcoming ? id : "later"
      );
      const found = [
        ...Option.toArray(groups.featured),
        ...groups.moreCurrent,
        ...groups.past,
      ].find((each) => each.orderId === orderId);
      const status = { unknown: "pending", nothing: undefined } as const;
      expect(found?.status).toBe(
        shown === "unknown" || shown === "nothing" ? status[shown] : shown
      );
      expect(found?.confirming === true).toBe(shown === "unknown");
      if (row) expect(found?.setupStartsAt).toBe(row.setupStartsAt);
    }
  );

  test("a list row the server couldn't date stays undated", () => {
    const row: ReservationListRow = {
      ...later,
      orderId,
      startsAt: null,
      endsAt: null,
      status: "pending",
    };
    const groups = reservationGroups(
      { current: [], past: [], unavailable: [row] },
      now,
      new Map([[String(orderId), orderOn("2026-11-11", "confirmed")]])
    );
    expect(groups.undated).toMatchObject([
      { id: "later", status: "confirmed" },
    ]);
    expect(Option.isNone(groups.featured)).toBe(true);
  });

  test("an order that ended keeps neither its PIN nor its withdrawal", () => {
    const row: ReservationListRow = {
      ...later,
      orderId,
      todayAccess: {
        code: "0000",
        accessStartsAt: "2026-12-01T08:00:00Z",
        accessEndsAt: "2026-12-01T16:00:00Z",
      },
      withdrawal: { eligible: true, periodEndsAt: "2026-12-01T08:00:00Z" },
    };
    const { past } = reservationGroups(
      { current: [row], past: [], unavailable: [] },
      now,
      new Map([[String(orderId), orderOn("2026-11-11", "ended")]])
    );
    expect(past).toMatchObject([{ status: "cancelled" }]);
    expect(past[0]).not.toHaveProperty("todayAccess");
    expect(past[0]).not.toHaveProperty("withdrawal");
  });
});

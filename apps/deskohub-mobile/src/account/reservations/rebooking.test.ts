import { describe, expect, test } from "bun:test";
import type { CustomerBookedSelection } from "@deskohub/workspace-customer-api";
import { Option } from "effect";
import { bookingPreselectionOf } from "../../booking/booking-preselection";
import { orderRebookingHref, repeatBookingHref } from "./rebooking";

const booked = {
  desk: {
    selection: {
      family: "cowork",
      date: "2026-11-20",
      tier: "reserved-desk",
      stay: "overnight",
      monitorOption: "2x27-4k",
    },
  },
  room: {
    selection: {
      family: "meeting-room",
      date: "2026-11-20",
      startTime: "14:00",
      duration: "hour:4",
    },
    earlySetup: true,
  },
  office: {
    selection: {
      family: "office",
      date: "2026-11-20",
      endDate: "2026-11-22",
      seats: 4,
    },
  },
} satisfies Record<string, CustomerBookedSelection>;

/** What the family screen reads from the link. */
const opened = (href: string) => {
  const { pathname, searchParams } = new URL(href, "https://app.invalid");
  const family = pathname.replace("/book/", "");
  if (family !== "cowork" && family !== "meeting-room" && family !== "office")
    throw new Error(`Expected a family screen, got ${href}`);
  return Option.getOrThrow(
    bookingPreselectionOf(family, Object.fromEntries(searchParams))
  );
};

describe("booking a finished reservation again", () => {
  test("keeps each space's choices and never the old date or time", () => {
    const repeat = (bookedSelection: CustomerBookedSelection) =>
      opened(repeatBookingHref({ bookedSelection }));
    expect(repeat(booked.desk)).toEqual({
      selection: {
        family: "cowork",
        tier: "reserved-desk",
        stay: "overnight",
        monitorOption: "2x27-4k",
      },
    });
    expect(repeat(booked.room)).toEqual({
      selection: { family: "meeting-room", duration: "hour:4" },
    });
    expect(repeat(booked.office)).toEqual({
      selection: { family: "office", dayCount: 3 },
    });
  });

  test("a Team Table keeps its party, from its product or its seats", () => {
    expect(
      repeatBookingHref({
        product: {
          kind: "other",
          family: "table",
          teamTable: { kind: "table", seats: 5, durationMinutes: 60 },
        },
        seats: 6,
      })
    ).toBe("/book/table?seats=5");
    expect(repeatBookingHref({ teamTable: true, seats: 3 })).toBe(
      "/book/table?seats=3"
    );
    expect(repeatBookingHref({ teamTable: true, seats: null })).toBe(
      "/book/table"
    );
  });

  test("keeps a desk's type and stay when its other choices can't be read", () => {
    const repeat = (tier: "reserved-desk" | "profi") =>
      repeatBookingHref({
        product: { kind: "cowork", tier, stay: "overnight" },
      });
    expect(opened(repeat("reserved-desk")).selection).toEqual({
      family: "cowork",
      tier: "reserved-desk",
      stay: "overnight",
    });
    // A retired desk type can't be booked again.
    expect(repeat("profi")).toBe("/book/cowork");
  });

  test("opens the kind of space when its choices can't be read", () => {
    expect(repeatBookingHref({ product: { kind: "office" } })).toBe(
      "/book/office"
    );
    expect(repeatBookingHref({})).toBe("/book");
  });
});

describe("booking an order again", () => {
  const table = {
    product: { kind: "table", seats: 4, durationMinutes: 90 },
    startsAt: "2026-11-30T12:00:00Z",
    endsAt: "2026-11-30T13:30:00Z",
  } as const;

  test.each([
    { status: "payment_failed", paymentStatus: "failed" },
    { status: "cancelled", paymentStatus: "cancelled" },
    { status: "expired", paymentStatus: "expired" },
    // Its hold ran out before a payment started, which released the space.
    {
      status: "cancelled",
      paymentStatus: "not_started",
      reservationCancelled: true,
    },
  ] as const)(
    "an order that ended unpaid ($status, $paymentStatus) keeps the chosen date and time",
    (order) => {
      expect(opened(orderRebookingHref(order, booked.room))).toEqual(
        booked.room
      );
      expect(orderRebookingHref(order, table)).toBe(
        "/book/table?date=2026-11-30&seats=4&startTime=13%3A00&endTime=14%3A30"
      );
    }
  );

  test.each([
    {
      status: "cancelled",
      paymentStatus: "paid",
      reservationCancelled: true,
    },
    { status: "late_payment_refund", paymentStatus: "paid" },
    { status: "fulfilled", paymentStatus: "paid" },
  ] as const)("$status after booking keeps only the choices", (order) => {
    expect(opened(orderRebookingHref(order, booked.room)).selection).toEqual({
      family: "meeting-room",
      duration: "hour:4",
    });
    expect(orderRebookingHref(order, table)).toBe("/book/table?seats=4");
  });

  test("an order that says nothing of its booking opens the choice of spaces", () => {
    expect(
      orderRebookingHref(
        { status: "expired", paymentStatus: "expired" },
        undefined
      )
    ).toBe("/book");
  });
});

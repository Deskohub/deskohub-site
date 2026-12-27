import { describe, expect, test } from "bun:test";
import {
  type GoogleCalendarEvent,
  type GoogleCalendarEventDateTime,
  GoogleCalendarEventIdSchema,
  GoogleCalendarICalUidSchema,
} from "@deskohub/google-calendar";
import { untitledCalendarEventTitle } from "@deskohub/workspace-domain/features/discounts/admin/calendar-sale-title";
import { storedDiscountIdSchema } from "@deskohub/workspace-domain/features/discounts/persistence-contracts";
import { Effect } from "effect";
import { salesCalendarIdSchema } from "../../../shared/calendar-resource-config";
import {
  isCalendarEventInDateRange,
  toAdminCalendarSale,
} from "./admin-calendar-sale";
import type { AdminDiscount } from "./discount-administration.service";

const calendarUrl = "https://calendar.google.com/";
const discountId = storedDiscountIdSchema.make(
  "019c91dd-c560-7e55-b9d8-c95065efd51d"
);
const otherDiscountId = storedDiscountIdSchema.make(
  "019c91dd-c560-7e55-b9d8-c95065efd52d"
);
const discounts: readonly AdminDiscount[] = [
  {
    id: discountId,
    labels: { "cs-CZ": "Letní sleva", "en-US": "Summer discount" },
    adjustment: { kind: "percentage", basisPoints: 1000 },
    products: [{ kind: "cowork" }],
    codeCount: 0,
    createdAt: Temporal.Instant.from("2026-07-01T08:00:00Z"),
    updatedAt: Temporal.Instant.from("2026-07-01T08:00:00Z"),
  },
];

const listEvent = (event: GoogleCalendarEvent) =>
  Effect.runSync(
    toAdminCalendarSale({
      calendarId: salesCalendarIdSchema.make("sales-calendar"),
      calendarUrl,
      discounts,
      event,
    })
  );

const association = (description: string | undefined) =>
  listEvent({ description }).association;

describe("toAdminCalendarSale", () => {
  test("lists an event's reference, title, dates, status, and link", () => {
    expect(
      listEvent({
        id: GoogleCalendarEventIdSchema.make("sale-event"),
        iCalUID: GoogleCalendarICalUidSchema.make("sale-ical"),
        htmlLink: "https://calendar.google.com/event?eid=sale",
        summary: "  Summer sale  ",
        description: ` ${discountId.toUpperCase()} `,
        status: "confirmed",
        start: { date: "2026-08-01" },
        end: { date: "2026-08-03" },
      })
    ).toEqual({
      eventReference: GoogleCalendarEventIdSchema.make("sale-event"),
      title: "Summer sale",
      description: discountId.toUpperCase(),
      start: "2026-08-01",
      end: "2026-08-02",
      status: "confirmed",
      eventUrl: "https://calendar.google.com/event?eid=sale",
      association: {
        kind: "associated",
        discountId,
        discountLabel: "Summer discount",
      },
    });
  });

  test("falls back for an event missing its fields", () => {
    const sale = listEvent({ summary: "   " });

    expect(sale).toMatchObject({
      title: untitledCalendarEventTitle,
      description: "",
      status: "unknown",
      eventUrl: calendarUrl,
    });
    expect(sale.eventReference).toBeUndefined();
    expect(sale.start).not.toBe(sale.end);
  });

  test("references an event by its iCal UID and dates timed events by their date-time", () => {
    expect(
      listEvent({
        iCalUID: GoogleCalendarICalUidSchema.make("sale-ical"),
        start: { dateTime: "2026-08-01T08:00:00Z" },
        end: { dateTime: "2026-08-01T16:00:00Z" },
      })
    ).toMatchObject({
      eventReference: "sale-ical",
      start: "2026-08-01T08:00:00Z",
      end: "2026-08-01T16:00:00Z",
    });
  });

  test("tells a missing, invalid, and unknown discount reference apart", () => {
    expect(association(undefined)).toEqual({ kind: "missing-description" });
    expect(association("  ")).toEqual({ kind: "missing-description" });
    expect(association("Summer sale")).toEqual({
      kind: "invalid-description",
    });
    expect(association(`${discountId} extra`)).toEqual({
      kind: "invalid-description",
    });
    expect(association(otherDiscountId)).toEqual({
      kind: "missing-discount",
      discountId: otherDiscountId,
    });
  });
});

describe("isCalendarEventInDateRange", () => {
  const isOn = (
    day: string,
    [start, end]: readonly [
      GoogleCalendarEventDateTime,
      GoogleCalendarEventDateTime,
    ]
  ) =>
    isCalendarEventInDateRange(
      { start, end },
      { from: Temporal.PlainDate.from(day), to: Temporal.PlainDate.from(day) }
    );
  const allDay = (start: string, end: string) =>
    [{ date: start }, { date: end }] as const;
  const timed = (start: string, end: string) =>
    [{ dateTime: start }, { dateTime: end }] as const;

  test("bounds the 23-hour day the clocks go forward", () => {
    const day = "2026-03-29";

    expect(isOn(day, allDay("2026-03-28", "2026-03-29"))).toBe(false);
    expect(isOn(day, allDay("2026-03-29", "2026-03-30"))).toBe(true);
    expect(isOn(day, allDay("2026-03-30", "2026-03-31"))).toBe(false);
    expect(
      isOn(day, timed("2026-03-28T22:00:00Z", "2026-03-28T23:00:00Z"))
    ).toBe(false);
    expect(
      isOn(day, timed("2026-03-28T22:30:00Z", "2026-03-28T23:30:00Z"))
    ).toBe(true);
    expect(
      isOn(day, timed("2026-03-29T21:30:00Z", "2026-03-29T22:30:00Z"))
    ).toBe(true);
    expect(
      isOn(day, timed("2026-03-29T22:00:00Z", "2026-03-29T23:00:00Z"))
    ).toBe(false);
  });

  test("bounds the 25-hour day the clocks go back", () => {
    const day = "2026-10-25";

    expect(isOn(day, allDay("2026-10-24", "2026-10-25"))).toBe(false);
    expect(isOn(day, allDay("2026-10-25", "2026-10-26"))).toBe(true);
    expect(isOn(day, allDay("2026-10-26", "2026-10-27"))).toBe(false);
    expect(
      isOn(day, timed("2026-10-24T21:00:00Z", "2026-10-24T22:00:00Z"))
    ).toBe(false);
    expect(
      isOn(day, timed("2026-10-24T21:30:00Z", "2026-10-24T22:30:00Z"))
    ).toBe(true);
    expect(
      isOn(day, timed("2026-10-25T22:30:00Z", "2026-10-25T23:30:00Z"))
    ).toBe(true);
    expect(
      isOn(day, timed("2026-10-25T23:00:00Z", "2026-10-26T00:00:00Z"))
    ).toBe(false);
  });

  test("places an event written in New York time on its Prague day", () => {
    const lateOnThe9th = timed(
      "2026-06-09T18:30:00-04:00",
      "2026-06-09T19:30:00-04:00"
    );

    expect(isOn("2026-06-09", lateOnThe9th)).toBe(false);
    expect(isOn("2026-06-10", lateOnThe9th)).toBe(true);
  });
});

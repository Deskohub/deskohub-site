import { describe, expect, test } from "bun:test";
import {
  type GoogleCalendarEvent,
  GoogleCalendarEventIdSchema,
  GoogleCalendarICalUidSchema,
} from "@deskohub/google-calendar";
import { untitledCalendarEventTitle } from "@deskohub/workspace-domain/features/discounts/admin/calendar-sale-title";
import { storedDiscountIdSchema } from "@deskohub/workspace-domain/features/discounts/persistence-contracts";
import { Effect } from "effect";
import { salesCalendarIdSchema } from "../../../shared/calendar-resource-config";
import { toAdminCalendarSale } from "./admin-calendar-sale";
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

import { expect, test } from "bun:test";
import { teamTableRebookingHref } from "./team-table-rebooking";

const product = { kind: "table", seats: 4, durationMinutes: 90 } as const;

test("Book again keeps the Prague date, party size and a slot crossing midnight", () => {
  expect(
    teamTableRebookingHref({
      product,
      startsAt: "2026-11-30T22:30:00Z",
      endsAt: "2026-12-01T00:00:00Z",
    })
  ).toBe(
    "/book/table?date=2026-11-30&seats=4&startTime=23%3A30&endTime=01%3A00"
  );
});

test("Book again opens Team Table with its seats, without an ambiguous Prague time", () => {
  expect(
    teamTableRebookingHref({
      product,
      startsAt: "2026-10-25T00:00:00Z",
      endsAt: "2026-10-25T01:30:00Z",
    })
  ).toBe("/book/table?seats=4");
});

test("Book again keeps the seats of a booking staff moved off a quarter hour", () => {
  expect(
    teamTableRebookingHref({
      seats: 4,
      startsAt: "2026-11-30T12:00:00Z",
      endsAt: "2026-11-30T13:20:00Z",
    })
  ).toBe("/book/table?seats=4");
});

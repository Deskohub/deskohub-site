import { expect, test } from "bun:test";
import { orderReservationLists } from "./reservation-list-order";

const starts = {
  january: "2027-01-12T08:00:00Z",
  april: "2027-04-16T08:00:00Z",
  unknown: null,
  march: "2027-03-02T08:00:00Z",
} as const;

test("lists the next visit first and the latest past one first, unreadable starts last", () => {
  const ids = ["april", "unknown", "january", "march"] as const;
  const { current, past } = orderReservationLists(
    { current: ids, past: ids },
    (id) => {
      const start = starts[id];
      return start && Temporal.Instant.from(start);
    }
  );

  expect(current).toEqual(["january", "march", "april", "unknown"]);
  expect(past).toEqual(["april", "march", "january", "unknown"]);
});

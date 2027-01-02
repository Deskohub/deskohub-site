import { expect, test } from "bun:test";
import {
  orderReservationLists,
  type ReservationPlace,
} from "./reservation-list-order";

const places: ReservationPlace[] = [
  // Ends after the same-day one that starts later.
  {
    id: "overnight",
    startsAt: "2027-01-01T22:00:00Z",
    endsAt: "2027-01-02T09:00:00Z",
  },
  {
    id: "same-day",
    startsAt: "2027-01-02T06:00:00Z",
    endsAt: "2027-01-02T07:00:00Z",
  },
  {
    id: "several-days",
    startsAt: "2026-12-28T08:00:00Z",
    endsAt: "2027-01-02T17:00:00Z",
  },
  { id: "unknown", startsAt: null, endsAt: null },
  // Starts with "overnight", as Prague time.
  {
    id: "overnight-shorter",
    startsAt: "2027-01-01T23:00:00+01:00",
    endsAt: "2027-01-02T05:00:00Z",
  },
  {
    id: "overnight-again",
    startsAt: "2027-01-01T22:00:00Z",
    endsAt: "2027-01-02T09:00:00Z",
  },
];

test("places every kind of reservation by its start, however the lists arrive", () => {
  for (const arrived of [places, places.toReversed()]) {
    const { current, past } = orderReservationLists(
      { current: arrived, past: arrived },
      (place) => place
    );

    expect(current.map(({ id }) => id)).toEqual([
      "several-days",
      "overnight-shorter",
      "overnight",
      "overnight-again",
      "same-day",
      "unknown",
    ]);
    expect(past.map(({ id }) => id)).toEqual([
      "same-day",
      "overnight",
      "overnight-again",
      "overnight-shorter",
      "several-days",
      "unknown",
    ]);
  }
});

import { describe, expect, test } from "bun:test";
import { DateTime, Duration, Option } from "effect";
import {
  AccessWindowState,
  accessWindowOf,
  accessWindowState,
} from "./access-window";

const start = DateTime.makeUnsafe("2026-11-08T09:00:00.000Z");
const end = DateTime.makeUnsafe("2026-11-08T17:00:00.000Z");
const at = (iso: string) => DateTime.makeUnsafe(iso);

describe("accessWindowState", () => {
  test("is upcoming before the start, with the time until it", () => {
    expect(
      accessWindowState(at("2026-11-08T08:59:59.000Z"), start, end)
    ).toEqual(AccessWindowState.Upcoming({ startsIn: Duration.seconds(1) }));
  });

  test("is open exactly at the start, with the whole window left", () => {
    expect(accessWindowState(start, start, end)).toEqual(
      AccessWindowState.Open({ remaining: Duration.hours(8) })
    );
  });

  test("is open inside the window, with the time left", () => {
    expect(
      accessWindowState(at("2026-11-08T16:59:59.500Z"), start, end)
    ).toEqual(AccessWindowState.Open({ remaining: Duration.millis(500) }));
  });

  test("has ended exactly at the end", () => {
    expect(accessWindowState(end, start, end)).toEqual(
      AccessWindowState.Ended()
    );
  });

  test("has ended after the end", () => {
    expect(
      accessWindowState(at("2026-11-09T09:00:00.000Z"), start, end)
    ).toEqual(AccessWindowState.Ended());
  });
});

describe("accessWindowOf", () => {
  test("reads both times of the answer", () => {
    expect(
      accessWindowOf({
        accessStartsAt: "2026-11-08T09:00:00.000Z",
        accessEndsAt: "2026-11-08T17:00:00.000Z",
      })
    ).toEqual(Option.some({ startsAt: start, endsAt: end }));
  });

  test("has no window when a time is unreadable", () => {
    expect(
      accessWindowOf({
        accessStartsAt: "2026-11-08T09:00:00.000Z",
        accessEndsAt: "soon",
      })
    ).toEqual(Option.none());
  });
});

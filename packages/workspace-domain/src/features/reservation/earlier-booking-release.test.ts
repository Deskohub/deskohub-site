import { expect, test } from "bun:test";
import { Data } from "effect";
import {
  carryEarlierBookingRelease,
  earlierBookingReleaseOf,
} from "./earlier-booking-release";

class LookupFailed extends Data.TaggedError("LookupFailed")<{
  readonly message: string;
  readonly cause: Error;
}> {}

test("marks a copy that is otherwise the same error", () => {
  const shared = new LookupFailed({
    message: "synthetic",
    cause: new Error("provider"),
  });

  const marked = carryEarlierBookingRelease({ earlierBookingReleased: true })(
    shared
  );

  expect(earlierBookingReleaseOf(marked)).toEqual({
    earlierBookingReleased: true,
  });
  expect(earlierBookingReleaseOf(shared)).toEqual({});
  expect(marked).toBeInstanceOf(LookupFailed);
  expect(marked._tag).toBe("LookupFailed");
  expect(marked.message).toBe(shared.message);
  expect(marked.cause).toBe(shared.cause);
  expect(marked.stack).toBe(shared.stack);
});

test("leaves a failure without a release as it is", () => {
  const failure = new LookupFailed({
    message: "synthetic",
    cause: new Error("provider"),
  });

  expect(carryEarlierBookingRelease({})(failure)).toBe(failure);
});

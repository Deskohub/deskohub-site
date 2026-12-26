import { afterEach, beforeEach, jest } from "bun:test";

// Every test starts with the clock held still.
//
// The preview controllers limit each provider request to 15 or 30 seconds and
// hold a 60-second lease. They refuse to confirm a change that exceeds either.
// The synthetic providers answer at once, but a busy machine can pause the
// whole process for longer, and the refusal then fails an unrelated test.
//
// Promises, `setImmediate`, I/O and subprocesses keep running. A test that
// needs time to pass calls `jest.advanceTimersByTime`.
beforeEach(() => {
  jest.useFakeTimers();
});

afterEach(() => {
  jest.useRealTimers();
});

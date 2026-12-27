import { beforeEach, jest } from "bun:test";

/**
 * Lets time pass during the file's tests, for the ones that wait for a real
 * delay. Every other test starts with the clock held (test-clock.preload.ts).
 */
export const runOnRealClock = () => {
  beforeEach(() => {
    jest.useRealTimers();
  });
};

import { afterAll } from "bun:test";

// Every test file cleans up its own abort signals before the next one starts.
//
// A test worker runs many files, and each provider request a test makes
// creates an abort signal. One file can leave more than 200,000 of them. If Bun
// first collects them together with the finished file's global object, the time
// that takes grows with the square of their number. Whichever later test
// triggers that collection stalls for up to 30 seconds and reaches its time
// limit. Collected while the file's global is still alive, they take under a
// second.
afterAll(() => {
  Bun.gc(true);
});

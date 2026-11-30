import { expect, test } from "bun:test";
import { Effect } from "effect";
import {
  RequestHeaderReader,
  RequestHeadersError,
  readRequestHeaders,
} from "./request-headers";

test("fails with RequestHeadersError when the host provides no reader", async () => {
  const error = await Effect.runPromise(Effect.flip(readRequestHeaders));

  expect(error).toBeInstanceOf(RequestHeadersError);
});

test("reads the headers through the host's reader", async () => {
  const headers = new Headers({ "x-request": "served" });

  const read = await Effect.runPromise(
    readRequestHeaders.pipe(
      Effect.provideService(RequestHeaderReader, Effect.succeed(headers))
    )
  );

  expect(read).toBe(headers);
});

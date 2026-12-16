import { expect, test } from "bun:test";
import { readBoundedBody } from "./bounded-body";

const signal = new AbortController().signal;

test("count bytes across chunks and allow the exact limit", async () => {
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(new Uint8Array([0xe2, 0x82]));
      controller.enqueue(new Uint8Array([0xac]));
      controller.close();
    },
  });
  const data = await readBoundedBody(new Response(stream), 3, signal);
  expect(new TextDecoder().decode(data)).toBe("€");
  expect(await readBoundedBody(new Response(null), 0, signal)).toHaveLength(0);
});

for (const length of ["4", "invalid", "-1", "1", undefined]) {
  test(
    "cancel on overflow or invalid length with content-length " +
      String(length),
    async () => {
      let cancelled = false;
      const stream = new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(new Uint8Array([1, 2]));
          controller.enqueue(new Uint8Array([3, 4]));
        },
        cancel() {
          cancelled = true;
        },
      });
      const response = new Response(stream, {
        headers: length === undefined ? {} : { "Content-Length": length },
      });
      await expect(readBoundedBody(response, 3, signal)).rejects.toThrow(
        "Body exceeds limit"
      );
      expect(cancelled).toBe(true);
    }
  );
}

test("aborting a stalled reader stops the stream and never returns a partial body", async () => {
  const abort = new AbortController();
  let stopped = false;
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(new Uint8Array([1]));
    },
    cancel() {
      stopped = true;
    },
  });
  const reading = readBoundedBody(new Response(stream), 3, abort.signal);
  await Promise.resolve();
  abort.abort();
  await expect(reading).rejects.toThrow();
  expect(stopped).toBe(true);
});

import { expect, test } from "bun:test";
import { Effect, Exit, Fiber, Stream } from "effect";
import { streamExchangeResponse } from "./stream-exchange-response";

const text = new TextEncoder();

test("streams the head before each body chunk", async () => {
  const headers = new Headers([
    ["content-type", "text/event-stream"],
    ["content-length", "8"],
  ]);
  headers.append("set-cookie", "a=1");
  headers.append("set-cookie", "b=2");
  const signals: AbortSignal[] = [];
  const chunks = await Effect.runPromise(
    Stream.runCollect(
      streamExchangeResponse(async (signal) => {
        signals.push(signal);
        return new Response(
          new ReadableStream({
            start(controller) {
              controller.enqueue(text.encode("data"));
              controller.enqueue(text.encode(": ok"));
              controller.close();
            },
          }),
          { status: 201, headers }
        );
      })
    )
  );
  expect(chunks).toEqual([
    {
      _tag: "Head",
      status: 201,
      headers: [
        ["content-type", "text/event-stream"],
        ["set-cookie", "a=1"],
        ["set-cookie", "b=2"],
      ],
    },
    { _tag: "Body", bytes: text.encode("data") },
    { _tag: "Body", bytes: text.encode(": ok") },
  ]);
  expect(signals.map((signal) => signal.aborted)).toEqual([false]);
});

test("sends only the head for a bodiless response", async () => {
  const chunks = await Effect.runPromise(
    Stream.runCollect(
      streamExchangeResponse(async () => new Response(null, { status: 204 }))
    )
  );
  expect(chunks).toEqual([{ _tag: "Head", status: 204, headers: [] }]);
});

test("aborts the handler when interrupted before it responds", async () => {
  let received: AbortSignal | undefined;
  const started = Promise.withResolvers<void>();
  const fiber = Effect.runFork(
    Stream.runDrain(
      streamExchangeResponse(
        (signal) =>
          new Promise<Response>(() => {
            received = signal;
            started.resolve();
          })
      )
    )
  );
  await started.promise;
  expect(received?.aborted).toBe(false);
  await Effect.runPromise(Fiber.interrupt(fiber));
  expect(received?.aborted).toBe(true);
});

test("aborts the handler and cancels the body when interrupted mid-body", async () => {
  let received: AbortSignal | undefined;
  const cancelled = Promise.withResolvers<void>();
  const firstBody = Promise.withResolvers<void>();
  const fiber = Effect.runFork(
    Stream.runForEach(
      streamExchangeResponse(async (signal) => {
        received = signal;
        return new Response(
          new ReadableStream({
            start(controller) {
              controller.enqueue(text.encode("partial"));
            },
            cancel() {
              cancelled.resolve();
            },
          })
        );
      }),
      (chunk) =>
        Effect.sync(() => {
          if (chunk._tag === "Body") firstBody.resolve();
        })
    )
  );
  await firstBody.promise;
  expect(received?.aborted).toBe(false);
  const exit = await Effect.runPromise(
    Fiber.interrupt(fiber).pipe(Effect.andThen(Fiber.await(fiber)))
  );
  expect(Exit.hasInterrupts(exit)).toBe(true);
  expect(received?.aborted).toBe(true);
  await cancelled.promise;
});

test("leaves the signal alone when the stream completes", async () => {
  let received: AbortSignal | undefined;
  await Effect.runPromise(
    Stream.runDrain(
      streamExchangeResponse(async (signal) => {
        received = signal;
        return new Response("done");
      })
    )
  );
  expect(received?.aborted).toBe(false);
});

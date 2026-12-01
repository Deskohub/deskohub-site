import { describe, expect, test } from "bun:test";
import { Effect, Layer } from "effect";
import { HttpRouter, HttpServerRequest, HttpServerResponse } from "effect/http";
import { runToCompletion } from "./backend/run-to-completion";
import { continueMutationsAfterDisconnect } from "./http-api-requests";
import { toWebHandler } from "./web-handler";

const toTestWebHandler = <A, E>(
  api: Parameters<typeof toWebHandler<A, E>>[0]
) =>
  toWebHandler(api, {
    layer: Layer.empty,
    memoMap: Layer.makeMemoMapUnsafe(),
  });
const encoder = new TextEncoder();

/**
 * A route that reads its whole body, resolves `received` with it, waits for
 * `release`, then answers. `outcome` resolves once it either finished or was
 * interrupted.
 */
const slowRoute = (
  method: "GET" | "POST",
  options: { readonly toCompletion?: boolean } = {}
) => {
  const received = Promise.withResolvers<string>();
  const release = Promise.withResolvers<void>();
  const outcome = Promise.withResolvers<"finished" | "interrupted">();
  const handle = toTestWebHandler(
    HttpRouter.add(
      method,
      "/work",
      Effect.gen(function* () {
        const request = yield* HttpServerRequest.HttpServerRequest;
        received.resolve(yield* Effect.orDie(request.text));
        const work = Effect.promise(() => release.promise).pipe(
          Effect.andThen(Effect.sync(() => outcome.resolve("finished")))
        );
        yield* options.toCompletion ? runToCompletion(work) : work;
        return HttpServerResponse.text("done");
      }).pipe(
        Effect.onInterrupt(() =>
          Effect.sync(() => outcome.resolve("interrupted"))
        )
      )
    )
  );
  return { handle, received, release, outcome };
};

/** A body that arrives as these chunks, one per read. */
const streamedBody = (...chunks: string[]) => {
  const pending = chunks.map((chunk) => encoder.encode(chunk));
  return new ReadableStream<Uint8Array>({
    pull(controller) {
      const chunk = pending.shift();
      if (chunk === undefined) controller.close();
      else controller.enqueue(chunk);
    },
  });
};

/** The request a client sends, with a streamed body unless it's a GET. */
const workRequest = (method: "GET" | "POST", signal: AbortSignal) =>
  new Request("https://workspace.deskohub.test/work", {
    method,
    signal,
    ...(method === "POST" && {
      body: streamedBody("first chunk, ", "last chunk"),
      duplex: "half",
    }),
  });

/**
 * Sends a request, disconnects its client once the route received the whole
 * body, then releases the route. Effect interrupts on the abort before
 * `abort()` returns, so the release can't overtake it.
 */
const disconnectMidway = async (
  route: ReturnType<typeof slowRoute>,
  serve: (request: Request) => Promise<Response>,
  method: "GET" | "POST"
) => {
  const client = new AbortController();
  const response = serve(workRequest(method, client.signal));
  const received = await route.received.promise;
  client.abort();
  route.release.resolve();
  return { received, outcome: await route.outcome.promise, response };
};

describe("continueMutationsAfterDisconnect", () => {
  // The bug it fixes: Effect's web handler interrupts on `request.signal`,
  // whatever the route's `cancellation` says.
  test("Effect's web handler alone interrupts a mutation whose client disconnects", async () => {
    const route = slowRoute("POST");

    const { outcome } = await disconnectMidway(route, route.handle, "POST");

    expect(outcome).toBe("interrupted");
  });

  test("runs a mutation to completion after its client disconnects", async () => {
    const route = slowRoute("POST");

    const { outcome } = await disconnectMidway(
      route,
      continueMutationsAfterDisconnect(route.handle),
      "POST"
    );

    expect(outcome).toBe("finished");
  });

  test("still stops a GET whose client disconnects", async () => {
    const route = slowRoute("GET");

    const { outcome } = await disconnectMidway(
      route,
      continueMutationsAfterDisconnect(route.handle),
      "GET"
    );

    expect(outcome).toBe("interrupted");
  });

  // Next.js hands an app route its request behind a Proxy that forwards
  // every read to the request (`proxyNextRequest`). Node's `Request` can't
  // copy a Proxy and throws; Bun reads it as a URL and sends a GET.
  test("serves a mutation Next.js hands its route behind a Proxy", async () => {
    const route = slowRoute("POST");
    route.release.resolve();
    const request = new Proxy(
      workRequest("POST", new AbortController().signal),
      { get: (target, property) => Reflect.get(target, property, target) }
    );

    const response = await continueMutationsAfterDisconnect(route.handle)(
      request
    );

    expect(response.status).toBe(200);
    expect(await route.received.promise).toBe("first chunk, last chunk");
    expect(await route.outcome.promise).toBe("finished");
  });
});

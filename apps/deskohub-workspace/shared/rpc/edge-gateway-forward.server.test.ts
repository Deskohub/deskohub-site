import "@/shared/testing/workspace-test-env";

import { expect, test } from "bun:test";
import {
  GatewaySurfaceRejected,
  type HttpExchangeChunk,
  httpExchangePolicies,
} from "@deskohub/workspace-rpc";
import { Effect, Exit, Stream } from "effect";
import {
  ExchangeBodyInvalid,
  ExchangeBodyTooLarge,
  ExchangeStreamInvalid,
  exchangeFailureStatus,
  exchangeRequest,
  exchangeResponse,
  streamedExchangeResponse,
} from "./edge-gateway-forward.server";

type Chunk = typeof HttpExchangeChunk.Type;
const text = new TextEncoder();
const origin = "https://workspace.example.test";
const head = (status: number, headers: [string, string][] = []): Chunk => ({
  _tag: "Head",
  status,
  headers,
});
const body = (value: string): Chunk => ({
  _tag: "Body",
  bytes: text.encode(value),
});

const respond = (
  chunks: Stream.Stream<Chunk, unknown>,
  init: RequestInit = { method: "POST" }
) =>
  Effect.runPromise(
    streamedExchangeResponse(new Request(`${origin}/api/mcp`, init), chunks)
  );

const failureStatus = (chunks: Stream.Stream<Chunk, unknown>) =>
  Effect.runPromise(
    streamedExchangeResponse(new Request(`${origin}/api/mcp`), chunks).pipe(
      Effect.match({
        onFailure: exchangeFailureStatus,
        onSuccess: (response) => response.status,
      })
    )
  );

test("maps forwarding failures to 404, 413 and 503", () => {
  expect(exchangeFailureStatus(new GatewaySurfaceRejected())).toBe(404);
  expect(exchangeFailureStatus(new ExchangeBodyTooLarge())).toBe(413);
  expect(exchangeFailureStatus(new ExchangeBodyInvalid())).toBe(503);
  expect(exchangeFailureStatus(new ExchangeStreamInvalid())).toBe(503);
});

test("builds an exchange from the surface policy after reading the body", async () => {
  const order: string[] = [];
  const request = new Request(`${origin}/api/mcp?session=1`, {
    method: "POST",
    headers: {
      cookie: "better-auth.session_token=synthetic",
      "mcp-param-city": "prague",
      "x-forwarded-host": "attacker.invalid",
    },
    body: new ReadableStream({
      pull(controller) {
        order.push("body");
        controller.enqueue(text.encode("{}"));
        controller.close();
      },
    }),
    duplex: "half",
  });
  const exchange = await Effect.runPromise(
    exchangeRequest(
      request,
      "agent-tools",
      Effect.sync(() => {
        order.push("trusted");
        return [["x-trusted", "1"] as const];
      })
    )
  );
  expect(order).toEqual(["body", "trusted"]);
  expect(exchange).toEqual({
    surface: "agent-tools",
    method: "POST",
    pathAndQuery: "/api/mcp?session=1",
    headers: [
      ["x-trusted", "1"],
      ["mcp-param-city", "prague"],
    ],
    body: text.encode("{}"),
  });
});

test("refuses a body over the surface cap", async () => {
  const limit = httpExchangePolicies["better-auth"].bodyLimit;
  const exit = await Effect.runPromiseExit(
    exchangeRequest(
      new Request(`${origin}/api/auth/sign-in`, {
        method: "POST",
        body: new Uint8Array(limit + 1),
      }),
      "better-auth"
    )
  );
  expect(exit).toEqual(Exit.fail(new ExchangeBodyTooLarge()));
});

test("drops the body for HEAD and bodiless statuses", async () => {
  const bytes = text.encode("ignored");
  const post = new Request(origin, { method: "POST" });
  expect(exchangeResponse(post, 204, new Headers(), bytes).body).toBeNull();
  expect(
    exchangeResponse(
      new Request(origin, { method: "HEAD" }),
      200,
      new Headers(),
      bytes
    ).body
  ).toBeNull();
  expect(await exchangeResponse(post, 200, new Headers(), bytes).text()).toBe(
    "ignored"
  );
});

test("streams the head as status and headers and the body frames in order", async () => {
  const response = await respond(
    Stream.make(
      head(200, [
        ["content-type", "text/event-stream"],
        ["set-cookie", "a=1"],
        ["set-cookie", "b=2"],
      ]),
      body("data: one\n\n"),
      body("data: two\n\n")
    )
  );
  expect(response.status).toBe(200);
  expect(response.headers.get("content-type")).toBe("text/event-stream");
  expect(response.headers.getSetCookie()).toEqual(["a=1", "b=2"]);
  expect(await response.text()).toBe("data: one\n\ndata: two\n\n");
});

test("returns no body for a HEAD request", async () => {
  const response = await respond(Stream.make(head(200), body("ignored")), {
    method: "HEAD",
  });
  expect(response.status).toBe(200);
  expect(response.body).toBeNull();
});

test("maps a rejected surface to 404", async () => {
  expect(await failureStatus(Stream.fail(new GatewaySurfaceRejected()))).toBe(
    404
  );
});

test("maps a missing or misplaced head and other stream failures to 503", async () => {
  expect(await failureStatus(Stream.empty)).toBe(503);
  expect(await failureStatus(Stream.make(body("early")))).toBe(503);
  expect(await failureStatus(Stream.fail(new Error("transport")))).toBe(503);
});

test("errors the body when a second head arrives", async () => {
  const response = await respond(
    Stream.make(head(200), body("one"), head(500))
  );
  await expect(response.text()).rejects.toBeInstanceOf(ExchangeStreamInvalid);
});

test("cancelling the response body interrupts the RPC stream", async () => {
  const interrupted = Promise.withResolvers<void>();
  const response = await respond(
    Stream.concat(Stream.make(head(200), body("first")), Stream.never).pipe(
      Stream.onExit(() => Effect.sync(() => interrupted.resolve()))
    )
  );
  const reader = response.body?.getReader();
  expect(await reader?.read()).toEqual({
    done: false,
    value: text.encode("first"),
  });
  await reader?.cancel();
  await interrupted.promise;
});

test("aborting the request signal interrupts the RPC stream", async () => {
  const interrupted = Promise.withResolvers<void>();
  const controller = new AbortController();
  const response = await respond(
    Stream.concat(Stream.make(head(200)), Stream.never).pipe(
      Stream.onExit(() => Effect.sync(() => interrupted.resolve()))
    ),
    { method: "POST", signal: controller.signal }
  );
  expect(response.status).toBe(200);
  controller.abort();
  await interrupted.promise;
});

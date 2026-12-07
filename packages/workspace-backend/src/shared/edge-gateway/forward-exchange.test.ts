import { expect, test } from "bun:test";
import {
  GatewaySurfaceRejected,
  gatewayRequestBodyLimit,
  type HttpExchangeRequest,
  type HttpExchangeResponse,
} from "@deskohub/workspace-rpc";
import { Effect, Exit, Option } from "effect";
import { type ExchangeForwarding, forwardExchange } from "./forward-exchange";

const publicOrigin = "https://exchange.example.test";
const forwarding: ExchangeForwarding = {
  surface: "better-auth",
  routes: [{ pathPrefix: "/api/auth/", methods: new Set(["GET", "POST"]) }],
  publicOrigin,
  clientAddress: Option.some("192.0.2.40"),
  userAgent: Option.none(),
  handler: async () => new Response("ok"),
};
const exchange = (
  overrides: Partial<typeof HttpExchangeRequest.Type>
): typeof HttpExchangeRequest.Type => ({
  surface: "better-auth",
  method: "POST",
  pathAndQuery: "/api/auth/session?x=1",
  headers: [],
  ...overrides,
});
const expectRejected = (
  exit: Exit.Exit<typeof HttpExchangeResponse.Type, GatewaySurfaceRejected>
) =>
  expect(
    Exit.isFailure(exit) &&
      Exit.findErrorOption(exit).pipe(Option.getOrUndefined)
  ).toBeInstanceOf(GatewaySurfaceRejected);
const run = (request: typeof HttpExchangeRequest.Type, handled: Request[]) =>
  Effect.runPromiseExit(
    forwardExchange(request, {
      ...forwarding,
      handler: async (forwarded) => {
        handled.push(forwarded);
        return new Response("ok");
      },
    })
  );

test("replays an accepted exchange and keeps every Set-Cookie", async () => {
  const cookies = ["a=1; Path=/", "b=2; Path=/"];
  const result = await Effect.runPromise(
    forwardExchange(
      exchange({
        body: new TextEncoder().encode("payload"),
        headers: [
          ["Content-Type", "text/plain"],
          ["x-forwarded-for", "198.51.100.1"],
          ["cookie", "__Secure-better-auth.session_token=s; other=private"],
        ],
      }),
      {
        ...forwarding,
        handler: async (request) => {
          expect(request.url).toBe(`${publicOrigin}/api/auth/session?x=1`);
          expect(request.method).toBe("POST");
          expect(await request.text()).toBe("payload");
          expect(request.headers.get("content-type")).toBe("text/plain");
          expect(request.headers.get("x-forwarded-for")).toBeNull();
          expect(request.headers.get("x-vercel-forwarded-for")).toBe(
            "192.0.2.40"
          );
          expect(request.headers.get("cookie")).toBe(
            "__Secure-better-auth.session_token=s"
          );
          const headers = new Headers({ "x-reply": "yes" });
          for (const cookie of cookies) headers.append("set-cookie", cookie);
          return new Response("done", { status: 201, headers });
        },
      }
    )
  );
  expect(result.status).toBe(201);
  expect(new TextDecoder().decode(result.body)).toBe("done");
  expect(result.headers).toContainEqual(["x-reply", "yes"]);
  expect(
    result.headers.filter(([name]) => name === "set-cookie").map(([, v]) => v)
  ).toEqual(cookies);
});

test.each([
  ["relative path", "api/auth/session"],
  ["protocol-relative path", "//evil.example.test/api/auth/session"],
  ["backslash", "/api/auth\\..\\admin"],
  ["fragment", "/api/auth/session#x"],
  ["wrong prefix", "/api/customer/session"],
  ["prefix without separator", "/api/authority"],
  ["dot-segment traversal", "/api/auth/../customer/session"],
])("rejects a %s", async (_, pathAndQuery) => {
  const handled: Request[] = [];
  const exit = await run(exchange({ pathAndQuery }), handled);
  expectRejected(exit);
  expect(handled).toHaveLength(0);
});

test("rejects an exchange for another surface", async () => {
  const handled: Request[] = [];
  const exit = await run(exchange({ surface: "customer-api" }), handled);
  expectRejected(exit);
  expect(handled).toHaveLength(0);
});

test("rejects methods outside the route or the surface policy", async () => {
  const handled: Request[] = [];
  // HEAD is in the better-auth policy but not on this route.
  expectRejected(await run(exchange({ method: "HEAD" }), handled));
  // DELETE is on this route but not in the better-auth policy.
  const exit = await Effect.runPromiseExit(
    forwardExchange(exchange({ method: "DELETE" }), {
      ...forwarding,
      routes: [{ pathPrefix: "/api/auth/", methods: new Set(["DELETE"]) }],
    })
  );
  expectRejected(exit);
  expect(handled).toHaveLength(0);
});

test("answers 413 above the surface body limit without calling the handler", async () => {
  const handled: Request[] = [];
  const exit = await run(
    exchange({ body: new Uint8Array(gatewayRequestBodyLimit + 1) }),
    handled
  );
  expect(Exit.isSuccess(exit) && exit.value.status).toBe(413);
  expect(handled).toHaveLength(0);
  const atLimit = await run(
    exchange({ body: new Uint8Array(gatewayRequestBodyLimit) }),
    handled
  );
  expect(Exit.isSuccess(atLimit) && atLimit.value.status).toBe(200);
  expect(handled).toHaveLength(1);
});

test("keeps a redirect's Location header unchanged", async () => {
  const location = `${publicOrigin}/api/auth/callback?state=s`;
  const result = await Effect.runPromise(
    forwardExchange(exchange({ method: "GET" }), {
      ...forwarding,
      handler: async () =>
        new Response(null, { status: 302, headers: { location } }),
    })
  );
  expect(result.status).toBe(302);
  expect(result.headers).toContainEqual(["location", location]);
});

import { afterEach, beforeEach, expect, test } from "bun:test";
import { testEmailAddress } from "@deskohub/test-email";
import { botProtectedAuthRequests } from "./bot-protection-policy";
import { createWebAuthClient } from "./web-auth-client";

type RecordedRequest = {
  readonly fetch: "at creation" | "after creation";
  readonly path: string;
  readonly method: string;
};

const realFetch = globalThis.fetch;
const requests: Array<RecordedRequest> = [];

/** A stand-in `fetch` that records each request and never leaves the test. */
const recordingFetch = (name: RecordedRequest["fetch"]) =>
  Object.assign(
    async (input: string | URL | Request, init?: RequestInit) => {
      const request = new Request(input, init);
      requests.push({
        fetch: name,
        path: new URL(request.url).pathname,
        method: request.method,
      });
      return new Response(JSON.stringify({ status: true }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    },
    { preconnect: realFetch.preconnect }
  );

/** A client created with one `fetch` that BotID then replaces, as on `/app/`. */
const clientWithFetchReplacedAfterCreation = () => {
  globalThis.fetch = recordingFetch("at creation");
  const client = createWebAuthClient("https://workspace.test");
  globalThis.fetch = recordingFetch("after creation");
  return client;
};

beforeEach(() => {
  requests.length = 0;
});

afterEach(() => {
  globalThis.fetch = realFetch;
});

test("the sign-in email goes through the fetch BotID installs after creation", async () => {
  const client = clientWithFetchReplacedAfterCreation();

  await client.signIn.magicLink({ email: testEmailAddress("customer") });

  const request = {
    path: "/api/auth/sign-in/magic-link",
    method: "POST",
  } as const;
  expect(botProtectedAuthRequests).toContainEqual(request);
  expect(requests).toEqual([{ fetch: "after creation", ...request }]);
});

test("the code sign-in goes through the fetch BotID installs after creation", async () => {
  const client = clientWithFetchReplacedAfterCreation();

  await client.signIn.emailOtp({
    email: testEmailAddress("customer"),
    otp: "123456",
  });

  const request = {
    path: "/api/auth/sign-in/email-otp",
    method: "POST",
  } as const;
  expect(botProtectedAuthRequests).toContainEqual(request);
  expect(requests).toEqual([{ fetch: "after creation", ...request }]);
});

test.each([200, 429])(
  "a throttled session read on hosted return retries once and preserves the next answer (%s)",
  async (nextStatus) => {
    const client = createWebAuthClient("https://workspace.test");
    const reads: string[] = [];
    globalThis.fetch = Object.assign(
      async (input: string | Request | URL, init?: RequestInit) => {
        const request = new Request(input, init);
        reads.push(request.method);
        const status = reads.length === 1 ? 429 : nextStatus;
        return Response.json(
          status === 429
            ? { message: "rate limited" }
            : { user: { id: "synthetic" }, session: { id: "sample" } },
          { status, headers: { "x-retry-after": "0" } }
        );
      },
      { preconnect: realFetch.preconnect }
    );
    const result = await client.getSession();
    expect(reads).toEqual(["GET", "GET"]);
    if (nextStatus === 200) expect(result.data?.user.id).toBe("synthetic");
    else expect(result.error?.status).toBe(429);
  }
);

test("a throttled sign-in request is never replayed", async () => {
  const client = createWebAuthClient("https://workspace.test");
  let calls = 0;
  globalThis.fetch = Object.assign(
    async () => {
      calls += 1;
      return Response.json(
        { message: "rate limited" },
        { status: 429, headers: { "x-retry-after": "0" } }
      );
    },
    { preconnect: realFetch.preconnect }
  );
  await client.signIn.magicLink({ email: testEmailAddress("customer") });
  expect(calls).toBe(1);
});

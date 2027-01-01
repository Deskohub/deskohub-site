import { afterEach, beforeEach, describe, expect, jest, test } from "bun:test";
import { testEmailAddress } from "@deskohub/test-email";
import { Duration } from "effect";
import { toAuthSessionState } from "./auth-session-state";
import { botProtectedAuthRequests } from "./bot-protection-policy";
import { createWebAuthClient, sessionReadTimeout } from "./web-auth-client";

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

describe("a session read the server never finishes", () => {
  const deadline = Duration.toMillis(sessionReadTimeout);
  const signedIn = {
    user: { id: "synthetic", email: testEmailAddress("customer") },
    session: { id: "sample", createdAt: "2026-12-01T00:00:00.000Z" },
  };
  const throttled = (seconds: number) =>
    Response.json(
      { message: "rate limited" },
      { status: 429, headers: { "x-retry-after": String(seconds) } }
    );
  /** Headers that arrive before a body that never does. */
  const headersOnly = () =>
    new Response(new ReadableStream(), {
      headers: { "content-type": "application/json" },
    });
  const never = () => new Promise<Response>(() => undefined);

  let signals: Array<AbortSignal | null | undefined> = [];
  /** Answers each request in turn; the last answer repeats. */
  const serve = (
    ...answers: ReadonlyArray<() => Response | Promise<Response>>
  ) => {
    signals = [];
    globalThis.fetch = Object.assign(
      async (_input: string | URL | Request, init?: RequestInit) => {
        const answer = answers[Math.min(signals.length, answers.length - 1)];
        signals.push(init?.signal);
        if (answer === undefined) throw new Error("No answer.");
        return answer();
      },
      { preconnect: realFetch.preconnect }
    );
  };
  /** Lets every promise step that needs no timer run. */
  const flush = async () => {
    for (let turn = 0; turn < 200; turn += 1) await Promise.resolve();
  };
  const elapse = async (milliseconds: number) => {
    await flush();
    jest.advanceTimersByTime(milliseconds);
    await flush();
  };
  /** Follows a request without waiting for it. */
  const follow = (request: Promise<unknown>) => {
    const seen: { outcome: "pending" | "answered" | "failed" } = {
      outcome: "pending",
    };
    request.then(
      () => {
        seen.outcome = "answered";
      },
      () => {
        seen.outcome = "failed";
      }
    );
    return seen;
  };

  beforeEach(() => {
    jest.useFakeTimers();
  });
  afterEach(() => {
    jest.useRealTimers();
  });

  test.each([
    ["no answer", never],
    ["no body", headersOnly],
  ])(
    "leaves the first open unconfirmed, and reads again on a retry (%s)",
    async (_name, stalled) => {
      serve(stalled, stalled, () => Response.json(signedIn));
      const page = createWebAuthClient("https://workspace.test").$store.atoms
        .session;
      if (page === undefined) throw new Error("No session store.");
      const leavePage = page.listen(() => undefined);
      const status = () => toAuthSessionState(page.get()).status;

      void page.get().refetch();
      await elapse(deadline - 1);
      expect(status()).toBe("restoring");
      await elapse(1);
      expect(status()).toBe("unconfirmed");
      expect(signals.map((signal) => signal?.aborted)).toEqual([true]);

      // A retry that stalls too ends the same way, and never signs out.
      void page.get().refetch();
      await elapse(0);
      expect(status()).toBe("restoring");
      await elapse(deadline);
      expect(status()).toBe("unconfirmed");

      void page.get().refetch();
      await elapse(0);
      expect(status()).toBe("signed-in");
      expect(signals).toHaveLength(3);
      leavePage();
    }
  );

  test("keeps a signed-in customer signed in when a later read stalls", async () => {
    serve(() => Response.json(signedIn), never);
    const page = createWebAuthClient("https://workspace.test").$store.atoms
      .session;
    if (page === undefined) throw new Error("No session store.");
    const leavePage = page.listen(() => undefined);
    void page.get().refetch();
    await elapse(0);
    void page.get().refetch();
    await elapse(deadline);
    expect(page.get().error).not.toBeNull();
    expect(toAuthSessionState(page.get()).status).toBe("signed-in");
    leavePage();
  });

  test.each([
    ["no answer", never],
    ["no body", headersOnly],
  ])("the caller's abort ends it at once (%s)", async (_name, stalled) => {
    serve(stalled);
    const caller = new AbortController();
    const read = follow(
      createWebAuthClient("https://workspace.test").getSession({
        fetchOptions: { signal: caller.signal },
      })
    );
    await elapse(0);
    expect(read.outcome).toBe("pending");
    caller.abort();
    await flush();
    expect(read.outcome).toBe("failed");
    expect(signals.map((signal) => signal?.aborted)).toEqual([true]);
  });

  test("the caller's abort during a throttled wait sends no second read", async () => {
    serve(() => throttled(10), never);
    const caller = new AbortController();
    const read = follow(
      createWebAuthClient("https://workspace.test").getSession({
        fetchOptions: { signal: caller.signal },
      })
    );
    await elapse(1_000);
    caller.abort();
    await elapse(30_000);
    expect(read.outcome).toBe("failed");
    expect(signals).toHaveLength(1);
  });

  test("a throttled read waits as asked, then has the whole deadline again", async () => {
    serve(() => throttled(20), never);
    const read = follow(
      createWebAuthClient("https://workspace.test").getSession()
    );
    await elapse(19_999);
    expect(signals).toHaveLength(1);
    await elapse(1);
    expect(signals).toHaveLength(2);
    await elapse(deadline - 1);
    expect(read.outcome).toBe("pending");
    await elapse(1);
    expect(read.outcome).toBe("failed");
  });

  test("a sign-in link's own request has no deadline", async () => {
    serve(never);
    const verify = follow(
      createWebAuthClient("https://workspace.test").magicLink.verify({
        query: { token: "synthetic" },
      })
    );
    await elapse(deadline * 4);
    expect(verify.outcome).toBe("pending");
    expect(signals).toHaveLength(1);
  });
});

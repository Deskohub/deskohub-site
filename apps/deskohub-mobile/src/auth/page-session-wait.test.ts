import { afterEach, describe, expect, mock, test } from "bun:test";
import { testEmailAddress } from "@deskohub/test-email";
import { Effect } from "effect";
import { createWebAuthClient } from "./web-auth-client";

const authClient = createWebAuthClient("https://workspace.test");
mock.module("./auth-client.web", () => ({ authClient }));
const { completeWebCodeSignIn } = await import("./web-sign-in");

const user = { id: "ada", email: testEmailAddress("ada") };
/** Longer than Better Auth waits before its own read cancels the page's. */
const readTakes = "60 millis";

const realFetch = globalThis.fetch;
afterEach(() => {
  globalThis.fetch = realFetch;
});

describe("a code sign-in on a page that held no session", () => {
  test("finishes with the page's session read, though a second read cancels the first", async () => {
    let signedIn = false;
    let reads = 0;
    let cancelled = 0;
    const serve = async (
      input: string | URL | Request,
      init?: RequestInit
    ): Promise<Response> => {
      const path = new URL(input instanceof Request ? input.url : input)
        .pathname;
      if (path === "/api/auth/sign-in/email-otp") {
        signedIn = true;
        return Response.json({ token: "t", user });
      }
      if (path !== "/api/auth/get-session") throw new Error(path);
      if (!signedIn) return Response.json(null);
      reads += 1;
      init?.signal?.addEventListener("abort", () => {
        cancelled += 1;
      });
      await Effect.runPromise(
        Effect.sleep(readTakes),
        init?.signal ? { signal: init.signal } : {}
      );
      return Response.json({ user, session: { id: "session-ada" } });
    };
    globalThis.fetch = Object.assign(serve, {
      preconnect: realFetch.preconnect,
    });
    const page = authClient.$store.atoms.session;
    // The page listens to its session, as `useSession` does.
    const leavePage = page?.listen(() => undefined);
    try {
      await page?.get().refetch();
      expect(page?.get().data).toBeNull();

      await Effect.runPromise(
        completeWebCodeSignIn(
          user.email,
          "123456",
          { kind: "account", userId: user.id },
          "en-US"
        )
      );

      expect(page?.get().data?.user.id).toBe(user.id);
      expect({ reads, cancelled }).toEqual({ reads: 2, cancelled: 1 });
    } finally {
      leavePage?.();
    }
  });
});

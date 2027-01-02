import { passkeyClient } from "@better-auth/passkey/client";
import { emailOTPClient, magicLinkClient } from "better-auth/client/plugins";
import { createAuthClient } from "better-auth/react";
import { Duration, Effect } from "effect";
import { magicLinkSessionRefresh } from "./magic-link-session-refresh";

/**
 * How long one session read may take, body included. A first open shows
 * nothing until the read settles, so a stalled one has to fail for the app to
 * offer it again (`SessionUnconfirmedScreen`).
 */
export const sessionReadTimeout = Duration.seconds(8);

const isSessionRead = (
  input: string | URL | Request,
  init: RequestInit | undefined,
  apiOrigin: string
): boolean => {
  const request = input instanceof Request ? input : undefined;
  if ((init?.method ?? request?.method ?? "GET") !== "GET") return false;
  const url = new URL(input instanceof Request ? input.url : input, apiOrigin);
  return url.origin === apiOrigin && url.pathname === "/api/auth/get-session";
};

/** How long a throttled read asks to wait, unless that is too long. */
const throttledFor = (response: Response): Duration.Duration | undefined => {
  if (response.status !== 429) return undefined;
  const seconds = Number(
    response.headers.get("x-retry-after") ??
      response.headers.get("retry-after") ??
      10
  );
  return Number.isFinite(seconds) && seconds >= 0 && seconds <= 30
    ? Duration.seconds(seconds)
    : undefined;
};

/**
 * Reads the session with a deadline. Better Auth's own `timeout` option does
 * nothing for a request that brings a signal, as its session reads do. The
 * body is read here too, so neither the deadline nor the caller's abort stops
 * applying once the headers arrive.
 */
const readSession = (input: string | URL | Request, init?: RequestInit) =>
  Effect.tryPromise(async (signal) => {
    const response = await globalThis.fetch(input, { ...init, signal });
    const body = await response.arrayBuffer();
    return new Response(response.body === null ? null : body, response);
  }).pipe(Effect.timeout(sessionReadTimeout));

/**
 * A hosted return starts a fresh page. Let a throttled session read finish
 * before routing to sign-in and dropping the return parameters. The wait the
 * server asked for doesn't count towards either read's deadline.
 */
const readSessionThroughThrottle = (
  input: string | URL | Request,
  init?: RequestInit
) =>
  readSession(input, init).pipe(
    Effect.flatMap((response) => {
      const wait = throttledFor(response);
      return wait === undefined
        ? Effect.succeed(response)
        : Effect.andThen(Effect.sleep(wait), readSession(input, init));
    })
  );

/**
 * The web bundle's Better Auth client against a Workspace origin. It mirrors
 * the site's browser client: magic link, sign-in code and passkeys.
 */
export const createWebAuthClient = (apiOrigin: string) =>
  createAuthClient({
    baseURL: `${apiOrigin}/api/auth`,
    plugins: [
      magicLinkClient(),
      magicLinkSessionRefresh(),
      emailOTPClient(),
      passkeyClient(),
    ],
    fetchOptions: {
      // Better Auth otherwise keeps the `fetch` it sees when the client is
      // created. BotID (`bot-protection.web.ts`) replaces the global `fetch`
      // later, to add its token to the sign-in email and code requests, so
      // each request looks the global up again.
      customFetchImpl: async (input, init) => {
        if (!isSessionRead(input, init, apiOrigin)) {
          return globalThis.fetch(input, init);
        }
        const signal =
          init?.signal ?? (input instanceof Request ? input.signal : undefined);
        return Effect.runPromise(
          readSessionThroughThrottle(input, init),
          signal ? { signal } : {}
        );
      },
    },
  });

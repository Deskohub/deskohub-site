import { passkeyClient } from "@better-auth/passkey/client";
import { emailOTPClient, magicLinkClient } from "better-auth/client/plugins";
import { createAuthClient } from "better-auth/react";
import { Duration, Effect } from "effect";
import { magicLinkSessionRefresh } from "./magic-link-session-refresh";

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
        const response = await globalThis.fetch(input, init);
        if (response.status !== 429) return response;
        // A hosted return starts a fresh page. Let a throttled session read
        // finish before routing to sign-in and dropping the return parameters.
        const request = input instanceof Request ? input : undefined;
        const method = init?.method ?? request?.method ?? "GET";
        if (method !== "GET") return response;
        const url = new URL(
          input instanceof Request ? input.url : input,
          apiOrigin
        );
        if (
          url.origin !== apiOrigin ||
          url.pathname !== "/api/auth/get-session"
        )
          return response;
        const seconds = Number(
          response.headers.get("x-retry-after") ??
            response.headers.get("retry-after") ??
            10
        );
        if (!Number.isFinite(seconds) || seconds < 0 || seconds > 30)
          return response;
        const signal = init?.signal ?? request?.signal;
        await Effect.runPromise(
          Effect.sleep(Duration.seconds(seconds)),
          signal ? { signal } : {}
        );
        return globalThis.fetch(input, init);
      },
    },
  });

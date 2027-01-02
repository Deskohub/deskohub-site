import "@/shared/testing/workspace-test-env";

import { describe, expect, mock, test } from "bun:test";
import { Effect } from "effect";
import { GET as getUnknownApiPath } from "@/app/api/[[...path]]/route";
import {
  type CapturedMagicLink,
  getSessionCookie,
  makeMemoryTestAuth,
  sentMagicLink,
  signInForMagicLink,
  uniqueEmail,
  uniqueIp,
} from "@/features/account/backend/auth/auth-handler.test-utils";
import {
  acceptInit,
  browserAcceptHeaders,
  programAcceptHeaders,
} from "@/features/email-links/accept-headers.test-utils";

const sentLinks: CapturedMagicLink[] = [];
const { auth } = makeMemoryTestAuth({ sentLinks });
mock.module("@/features/account/server/auth.server", () => ({ auth }));
const preview = await import("@/shared/rpc/workspace-backend-preview.server");
mock.module("@/shared/rpc/workspace-backend-preview.server", () => ({
  ...preview,
  authBackend: Effect.succeed({ transport: "local" }),
}));

const { GET } = await import("./route");

const sendLink = async (callbackURL?: string) => {
  const index = sentLinks.length;
  await signInForMagicLink(auth, uniqueEmail("broken-link"), callbackURL);
  return sentMagicLink(sentLinks, index).url;
};

/** Opens an API address through the route Next picks for it. */
const open = (url: string, accept: string | undefined = "text/html") => {
  const { headers } = acceptInit(accept);
  headers.set("accept-language", "de-DE");
  headers.set("x-vercel-forwarded-for", uniqueIp());
  const request = new Request(url, { headers });
  return /^\/api\/auth\/./.test(new URL(url).pathname)
    ? GET(request)
    : getUnknownApiPath(request);
};

const destination = (response: Response) => {
  const location = response.headers.get("location");
  return location === null ? undefined : new URL(location, "https://x.test");
};

const problemPage = "/de-DE/link-problem/sign-in";
const verifyPath = "/api/auth/magic-link/verify";

describe.each([
  [undefined, problemPage],
  ["/de-DE/auth/callback", "/de-DE/auth/callback"],
  ["/de-DE/auth/callback?attempt=synthetic", "/de-DE/auth/callback"],
  ["/app/auth/callback?next=1", "/app/auth/callback"],
])("a sign-in email for the callback %p", (callback, failurePage) => {
  test("explains itself wherever it was cut off, and then still works", async () => {
    const link = await sendLink(callback);
    const tokenStart = link.indexOf("&token=") + "&token=".length;
    const { origin } = new URL(link);

    // The proxy sends a shorter path, which isn't under /api, to the site's
    // localized not-found page.
    for (let end = `${origin}/api`.length; end < link.length; end += 1) {
      const response = await open(link.slice(0, end));
      const page = destination(response);

      expect(page?.pathname).toBe(
        end <= tokenStart || callback === undefined ? problemPage : failurePage
      );
      expect(getSessionCookie(response)).toBeUndefined();
      expect(response.headers.get("cache-control")).toBe("private, no-store");
      if (page?.pathname === problemPage) expect(page.search).toBe("");
      else expect(page?.searchParams.has("error")).toBe(true);
    }

    expect(getSessionCookie(await open(link))).toBeDefined();

    const replay = await open(link);
    expect(destination(replay)?.pathname).toBe(failurePage);
    expect(getSessionCookie(replay)).toBeUndefined();
  }, 30_000);
});

describe("a sign-in link that returns to the site's start", () => {
  test("signs in without a detour", async () => {
    const response = await open(await sendLink());
    expect(response.status).toBe(302);
    expect(destination(response)?.pathname).toBe("/");
    expect(getSessionCookie(response)).toBeDefined();
  });

  test("keeps an error destination the link names", async () => {
    const link = `${await sendLink()}x&errorCallbackURL=%2F`;
    const response = await open(link);
    expect(response.status).toBe(302);
    expect(destination(response)?.pathname).toBe("/");
    expect(destination(response)?.searchParams.has("error")).toBe(true);
  });
});

describe("the callers a broken sign-in link answers", () => {
  const site = "https://workspace.test";
  const broken = [
    `${site}${verifyPath}?callbackURL=%2F`,
    `${site}${verifyPath.slice(0, -1)}`,
    `${site}/api/auth`,
  ];

  test.each(browserAcceptHeaders)(
    "a browser (%p) gets a page",
    async (accept) => {
      for (const url of broken) {
        expect(destination(await open(url, accept))?.pathname).toBe(
          problemPage
        );
      }
    }
  );

  test.each(programAcceptHeaders)("a program (%p) doesn't", async (accept) => {
    for (const url of broken) {
      const { headers } = acceptInit(accept);
      const request = new Request(url, { headers });
      const response = await (url === `${site}/api/auth`
        ? getUnknownApiPath(request)
        : GET(request));
      expect(response.status).toBeGreaterThanOrEqual(400);
      expect(destination(response)).toBeUndefined();
    }
  });

  test("an unknown or working endpoint keeps its answer", async () => {
    const unknown = await open(`${site}/api/auth/synthetic`);
    expect(unknown.status).toBe(404);
    expect(destination(unknown)).toBeUndefined();
    const session = await open(`${site}/api/auth/get-session`);
    expect(session.status).toBe(200);
  });
});

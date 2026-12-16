import {
  afterAll,
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  mock,
  test,
} from "bun:test";
import { unsafeReturnTargets } from "@/shared/testing/unsafe-return-targets.test-utils";
import {
  registerWorkspaceComponentTestEnv,
  unregisterWorkspaceComponentTestEnv,
} from "@/shared/testing/workspace-component-test-env";
import {
  clearGoogleSignInCallbackParams,
  getGoogleErrorCallbackPath,
  googleSignInPath,
  googleSignInStatusPath,
  loadGoogleSignInStatus,
  parseGoogleAuthorizationUrl,
  readGoogleSignInCallbackOutcome,
  signInWithGoogle,
} from "./google-sign-in";

const validGoogleUrl =
  "https://accounts.google.com/o/oauth2/v2/auth?client_id=synthetic&state=abc&redirect_uri=https%3A%2F%2Fworkspace.deskohub.cz%2Fapi%2Fauth%2Fcallback%2Fgoogle";

let originalFetch: typeof globalThis.fetch;
let originalAssign: typeof window.location.assign;
let originalHref: string;
const assignedUrls: string[] = [];

type JsonBody = Readonly<Record<string, string | boolean>>;

const jsonResponse = (body: JsonBody, status = 200) =>
  new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });

const setFetch = (
  handler: (
    input: string | URL | Request,
    init?: RequestInit
  ) => Promise<Response>
) => {
  const mocked = mock(handler);
  Object.defineProperty(globalThis, "fetch", {
    configurable: true,
    writable: true,
    value: mocked,
  });
  return mocked;
};

describe("google sign-in client", () => {
  beforeAll(() => {
    registerWorkspaceComponentTestEnv();
    originalFetch = globalThis.fetch;
    originalAssign = window.location.assign;
    originalHref = window.location.href;
  });

  beforeEach(() => {
    assignedUrls.length = 0;
    window.happyDOM.setURL("https://deskohub.test/en-US/auth/sign-in");
    window.location.assign = (href) => {
      assignedUrls.push(String(href));
    };
  });

  afterEach(() => {
    Object.defineProperty(globalThis, "fetch", {
      configurable: true,
      writable: true,
      value: originalFetch,
    });
    window.location.assign = originalAssign;
    window.happyDOM.setURL(originalHref);
  });

  afterAll(unregisterWorkspaceComponentTestEnv);

  describe("parseGoogleAuthorizationUrl", () => {
    test("accepts an https accounts.google.com authorization URL", () => {
      expect(parseGoogleAuthorizationUrl(validGoogleUrl)).toBe(validGoogleUrl);
    });

    test.each([
      undefined,
      null,
      "",
      "/o/oauth2/v2/auth",
      "//accounts.google.com/o/oauth2/v2/auth",
      "http://accounts.google.com/o/oauth2/v2/auth",
      "https://accounts.google.com.evil.example/o/oauth2/v2/auth",
      "https://evil.accounts.google.com/o/oauth2/v2/auth",
      "https://google.com/o/oauth2/v2/auth",
      "https://evil.example/o/oauth2/v2/auth",
      "https://accounts.google.com:8443/o/oauth2/v2/auth",
      "https://user:pass@accounts.google.com/o/oauth2/v2/auth",
      "javascript:alert(1)",
      "data:text/html,<h1>hi</h1>",
    ])("rejects %p", (candidate) => {
      expect(parseGoogleAuthorizationUrl(candidate)).toBeUndefined();
    });
  });

  describe("getGoogleErrorCallbackPath", () => {
    test("preserves locale, same-origin returnTo, and purpose", () => {
      const consentReturn =
        "/cs-CZ/auth/consent?client_id=mcp&sig=signed&exp=9999999999&redirect_uri=https%3A%2F%2Fclaude.ai%2Fcallback";
      const path = getGoogleErrorCallbackPath({
        locale: "cs-CZ",
        purpose: "assistant",
        returnTo: consentReturn,
      });
      const parsed = new URL(path, "https://deskohub.test");

      expect(parsed.pathname).toBe("/cs-CZ/auth/sign-in");
      expect(parsed.searchParams.get("returnTo")).toBe(consentReturn);
      expect(parsed.searchParams.get("for")).toBe("assistant");
      expect(parsed.searchParams.get("googleAuth")).toBe("1");
    });

    test.each(unsafeReturnTargets)(
      "drops unsafe return target %p while keeping locale and purpose",
      (unsafeTarget) => {
        const path = getGoogleErrorCallbackPath({
          locale: "en-US",
          purpose: "reservation",
          returnTo: unsafeTarget,
        });
        const parsed = new URL(path, "https://deskohub.test");

        expect(parsed.pathname).toBe("/en-US/auth/sign-in");
        expect(parsed.searchParams.get("returnTo")).toBeNull();
        expect(parsed.searchParams.get("for")).toBe("reservation");
        expect(parsed.searchParams.get("googleAuth")).toBe("1");
      }
    );

    test("falls back without returnTo when the encoded error path would exceed the path limit", () => {
      const nearLimitReturn = `/en-US/reservation/cowork?contact=${"a".repeat(8150)}`;
      const path = getGoogleErrorCallbackPath({
        locale: "en-US",
        purpose: "reservation",
        returnTo: nearLimitReturn,
      });
      const parsed = new URL(path, "https://deskohub.test");

      expect(parsed.pathname).toBe("/en-US/auth/sign-in");
      expect(parsed.searchParams.get("returnTo")).toBeNull();
      expect(parsed.searchParams.get("for")).toBe("reservation");
      expect(parsed.searchParams.get("googleAuth")).toBe("1");
    });
  });

  describe("callback outcomes", () => {
    test.each([
      ["?error=access_denied", "cancelled"],
      [
        "?googleAuth=1&error=access_denied&error_description=User+denied",
        "cancelled",
      ],
      ["?error=ACCESS_DENIED", "cancelled"],
      ["?error=cancelled", "cancelled"],
      ["?error=user_cancelled", "cancelled"],
      [
        "?googleAuth=1&error=google_email_not_authoritative",
        "email-not-authoritative",
      ],
      ["?error=google_email_not_verified", "email-not-verified"],
      ["?googleAuth=1&error=email_not_verified", "email-not-verified"],
      ["?googleAuth=1&error=BOT_DETECTED", "automated"],
      ["?googleAuth=1&error=state_mismatch", "failed"],
      ["?error=unable_to_get_user_info", "failed"],
      ["?googleAuth=1", "failed"],
      ["", undefined],
      ["?returnTo=%2Fen-US%2Faccount&for=assistant", undefined],
    ] as const)("maps %p to %p", (search, expected) => {
      expect(readGoogleSignInCallbackOutcome(search)).toBe(expected);
    });

    test("clears callback params while preserving MCP consent returnTo and purpose", () => {
      const consentReturn =
        "/en-US/auth/consent?client_id=mcp&sig=signed&exp=9999999999";
      const params = new URLSearchParams({
        returnTo: consentReturn,
        for: "assistant",
        googleAuth: "1",
        error: "access_denied",
        error_description: "User cancelled",
      });
      window.happyDOM.setURL(
        `https://deskohub.test/en-US/auth/sign-in?${params}`
      );

      expect(readGoogleSignInCallbackOutcome(window.location.search)).toBe(
        "cancelled"
      );
      clearGoogleSignInCallbackParams();

      const remaining = new URLSearchParams(window.location.search);
      expect(remaining.get("returnTo")).toBe(consentReturn);
      expect(remaining.get("for")).toBe("assistant");
      expect(remaining.has("googleAuth")).toBe(false);
      expect(remaining.has("error")).toBe(false);
      expect(remaining.has("error_description")).toBe(false);
      expect(
        readGoogleSignInCallbackOutcome(window.location.search)
      ).toBeUndefined();
    });
  });

  describe("loadGoogleSignInStatus", () => {
    test("returns true only when the status endpoint reports enabled: true", async () => {
      const mockedFetch = setFetch(async (input, init) => {
        expect(input).toBe(googleSignInStatusPath);
        expect(init?.method).toBe("GET");
        expect(init?.cache).toBe("no-store");
        expect(init?.credentials).toBe("same-origin");
        return jsonResponse({ enabled: true });
      });

      expect(await loadGoogleSignInStatus()).toBe(true);
      expect(mockedFetch).toHaveBeenCalledTimes(1);
    });

    test.each([
      [
        "enabled: false",
        () => Promise.resolve(jsonResponse({ enabled: false })),
      ],
      ["http 503", () => Promise.resolve(jsonResponse({ enabled: true }, 503))],
      [
        "invalid json",
        () => Promise.resolve(new Response("not-json", { status: 200 })),
      ],
      [
        "wrong schema",
        () => Promise.resolve(jsonResponse({ enabled: "true" })),
      ],
      ["network error", () => Promise.reject(new Error("offline"))],
    ] as const)("returns false on %s", async (_label, respond) => {
      setFetch(respond);
      expect(await loadGoogleSignInStatus()).toBe(false);
    });
  });

  describe("signInWithGoogle", () => {
    test("posts to Better Auth social sign-in with same-origin callbacks and navigates to accounts.google.com", async () => {
      const returnTo = "/en-US/admin/cli/authenticate?code=ABCD-1234";
      let receivedBody: unknown;
      setFetch(async (input, init) => {
        expect(input).toBe(googleSignInPath);
        expect(init?.method).toBe("POST");
        expect(init?.credentials).toBe("same-origin");
        expect(init?.cache).toBe("no-store");
        receivedBody = JSON.parse(String(init?.body));
        return jsonResponse({ url: validGoogleUrl, redirect: false });
      });

      const result = await signInWithGoogle({
        locale: "en-US",
        returnTo,
      });

      expect(result).toBe("redirecting");
      expect(receivedBody).toEqual({
        provider: "google",
        callbackURL: returnTo,
        errorCallbackURL: getGoogleErrorCallbackPath({
          locale: "en-US",
          returnTo,
        }),
        disableRedirect: true,
      });
      expect(assignedUrls).toEqual([validGoogleUrl]);
    });

    test.each(unsafeReturnTargets)(
      "falls back to the locale account for unsafe return target %p",
      async (unsafeTarget) => {
        let receivedBody: unknown;
        setFetch(async (_input, init) => {
          receivedBody = JSON.parse(String(init?.body));
          return jsonResponse({ url: validGoogleUrl, redirect: false });
        });

        expect(
          await signInWithGoogle({
            locale: "cs-CZ",
            returnTo: unsafeTarget,
          })
        ).toBe("redirecting");
        expect(receivedBody).toEqual({
          provider: "google",
          callbackURL: "/cs-CZ/account",
          errorCallbackURL: "/cs-CZ/auth/sign-in?googleAuth=1",
          disableRedirect: true,
        });
      }
    );

    test.each([
      "https://evil.example/oauth",
      "https://accounts.google.com.evil.example/oauth",
      "http://accounts.google.com/o/oauth2/v2/auth",
      "/relative/path",
    ])("refuses to navigate to untrusted returned url %p", async (badUrl) => {
      setFetch(async () => jsonResponse({ url: badUrl, redirect: false }));

      expect(await signInWithGoogle({ locale: "en-US" })).toBe("failed");
      expect(assignedUrls).toEqual([]);
    });

    test("maps BotID, rate-limit, server errors, and blocked navigation", async () => {
      setFetch(async () => jsonResponse({ code: "BOT_DETECTED" }, 403));
      expect(await signInWithGoogle({ locale: "en-US" })).toBe("automated");

      setFetch(async () => jsonResponse({ code: "TOO_MANY_REQUESTS" }, 429));
      expect(await signInWithGoogle({ locale: "en-US" })).toBe("rate-limited");

      setFetch(async () => jsonResponse({ error: "boom" }, 500));
      expect(await signInWithGoogle({ locale: "en-US" })).toBe("failed");

      setFetch(async () => Promise.reject(new Error("offline")));
      expect(await signInWithGoogle({ locale: "en-US" })).toBe("failed");

      setFetch(async () =>
        jsonResponse({ url: validGoogleUrl, redirect: false })
      );
      window.location.assign = () => {
        throw new Error("navigation blocked");
      };
      expect(await signInWithGoogle({ locale: "en-US" })).toBe("failed");
    });

    test("aborts cleanly without navigating when cancelled", async () => {
      const controller = new AbortController();
      const pending = Promise.withResolvers<Response>();
      setFetch(async () => pending.promise);

      const attempt = signInWithGoogle({
        locale: "en-US",
        signal: controller.signal,
      });
      controller.abort();
      pending.resolve(jsonResponse({ url: validGoogleUrl, redirect: false }));

      expect(await attempt).toBe("cancelled");
      expect(assignedUrls).toEqual([]);
    });
  });
});

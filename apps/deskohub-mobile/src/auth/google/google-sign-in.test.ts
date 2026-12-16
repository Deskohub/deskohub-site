import { describe, expect, test } from "bun:test";
import { Effect, Option } from "effect";
import {
  googleAuthorizationUrl,
  googleCallbackUrl,
  readGoogleReturn,
  readGoogleReturnParams,
  readGoogleSignInEnabled,
  type StatusFetch,
  withoutGoogleReturnParams,
} from "./google-sign-in";

const origin = "https://workspace.deskohub.cz";

const answering =
  (answer: () => Promise<{ ok: boolean; body: unknown }>): StatusFetch =>
  async () => {
    const { ok, body } = await answer();
    return { ok, json: async () => body };
  };

const enabled = (fetchStatus: StatusFetch) =>
  Effect.runPromise(readGoogleSignInEnabled(fetchStatus, origin));

describe("Google sign-in status", () => {
  test("asks the Workspace's status endpoint", async () => {
    const asked: Array<string> = [];
    await enabled(async (input, init) => {
      asked.push(`${init.method} ${input}`);
      return { ok: true, json: async () => ({ enabled: true }) };
    });
    expect(asked).toEqual([`GET ${origin}/api/auth/google/status`]);
  });

  test("offers Google only on a clear yes", async () => {
    expect(
      await enabled(
        answering(async () => ({ ok: true, body: { enabled: true } }))
      )
    ).toBe(true);
    for (const answer of [
      { ok: true, body: { enabled: false } },
      { ok: true, body: { enabled: "true" } },
      { ok: true, body: null },
      { ok: false, body: { enabled: true } },
    ]) {
      expect(await enabled(answering(async () => answer))).toBe(false);
    }
  });

  test("hides Google when the Workspace can't be reached", async () => {
    expect(
      await enabled(async () => {
        throw new TypeError("offline");
      })
    ).toBe(false);
    expect(
      await enabled(async () => ({
        ok: true,
        json: async () => {
          throw new SyntaxError("not JSON");
        },
      }))
    ).toBe(false);
  });
});

describe("Google authorization URL", () => {
  test("accepts Google's own HTTPS address", () => {
    const url =
      "https://accounts.google.com/o/oauth2/v2/auth?client_id=x&state=y";
    expect(googleAuthorizationUrl(url)).toEqual(Option.some(url));
  });

  test("refuses anything that would send the customer elsewhere", () => {
    for (const url of [
      "http://accounts.google.com/o/oauth2/v2/auth",
      "https://accounts.google.com.example.com/o/oauth2/v2/auth",
      "https://evil.example/https://accounts.google.com/",
      "https://user@accounts.google.com/o/oauth2/v2/auth",
      "https://accounts.google.com:8443/o/oauth2/v2/auth",
      "https://google.com/o/oauth2/v2/auth",
      "javascript:alert(1)",
      "/o/oauth2/v2/auth",
      "",
      undefined,
      null,
      42,
    ]) {
      expect(googleAuthorizationUrl(url)).toEqual(Option.none());
    }
  });
});

describe("Google's way back", () => {
  const search = (query: string) => new URLSearchParams(query);

  test("returns to this sign-in page on the site's own origin", () => {
    expect(googleCallbackUrl).toBe("/app/sign-in?google=return");
  });

  test("reads a success, a cancel and a failure", () => {
    expect(readGoogleReturn(search("google=return"))).toEqual(
      Option.some({ kind: "signed-in" })
    );
    expect(
      readGoogleReturn(search("google=return&error=access_denied"))
    ).toEqual(Option.some({ kind: "cancelled" }));
    expect(
      readGoogleReturn(
        search("google=return&error=internal_server_error&error_description=x")
      )
    ).toEqual(Option.some({ kind: "failed" }));
    // An error given twice can't be read as a cancel.
    expect(
      readGoogleReturn(
        search("google=return&error=access_denied&error=access_denied")
      )
    ).toEqual(Option.some({ kind: "failed" }));
  });

  test("reads only a single return mark", () => {
    for (const query of [
      "",
      "google=1",
      "google=return&google=return",
      "error=access_denied",
    ]) {
      expect(readGoogleReturn(search(query))).toEqual(Option.none());
    }
  });

  test("reads the same from the app's route params", () => {
    expect(readGoogleReturnParams({ google: "return" })).toEqual(
      Option.some({ kind: "signed-in" })
    );
    expect(
      readGoogleReturnParams({ google: "return", error: "access_denied" })
    ).toEqual(Option.some({ kind: "cancelled" }));
    expect(readGoogleReturnParams({ google: ["return", "return"] })).toEqual(
      Option.none()
    );
    expect(readGoogleReturnParams({ start: "email" })).toEqual(Option.none());
  });

  test("strips the return from the address", () => {
    expect(
      withoutGoogleReturnParams(
        `${origin}/app/sign-in?google=return&error=access_denied&error_description=No&return_to=%2Fpasses#top`
      )
    ).toBe("/app/sign-in?return_to=%2Fpasses#top");
  });
});

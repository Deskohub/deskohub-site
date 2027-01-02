import { describe, expect, test } from "bun:test";
import { baseLocale } from "../../features/i18n";
import { cookieName } from "../../features/i18n/paraglide/runtime.js";
import {
  createLocaleRedirectResponse,
  resolveNotFoundLocale,
  resolveRequestLocale,
} from "./locale-routing";

test("locale redirect keeps campaign query parameters", () => {
  const search = "?utm_source=newsletter&utm_campaign=launch&gclid=abc";
  const response = createLocaleRedirectResponse(
    new Request(`https://www.deskohub.cz/${search}`)
  );

  const location = response.headers.get("location");
  expect(new URL(location ?? "").search).toBe(search);
});

const requestWith = (headers: Record<string, string>) =>
  new Request("https://www.deskohub.cz/", { headers });

describe("resolveRequestLocale", () => {
  test("prefers the locale cookie among other cookies", () => {
    const request = requestWith({
      cookie: `theme=dark; ${cookieName}=en-US; session=a=b`,
      "accept-language": "cs-CZ",
    });

    expect(resolveRequestLocale(request)).toBe("en-US");
  });

  test("falls back to the browser language when the cookie locale is empty or unknown", () => {
    for (const cookie of [
      `${cookieName}=`,
      `${cookieName}=de-DE`,
      `${cookieName}=en-US=x`,
    ]) {
      const request = requestWith({ cookie, "accept-language": "en-US" });

      expect(resolveRequestLocale(request)).toBe("en-US");
    }
  });

  test("uses the browser language without a locale cookie", () => {
    expect(
      resolveRequestLocale(
        requestWith({
          cookie: "theme=dark",
          "accept-language": "en-US,cs;q=0.5",
        })
      )
    ).toBe("en-US");
  });

  test("uses the base locale when neither cookie nor browser language names one", () => {
    expect(
      resolveRequestLocale(requestWith({ "accept-language": "de-DE" }))
    ).toBe(baseLocale);
    expect(resolveRequestLocale(requestWith({}))).toBe(baseLocale);
  });

  test("remembers the resolved locale in the redirect cookie and prevents cross-language caching", () => {
    const response = createLocaleRedirectResponse(
      requestWith({ "accept-language": "en-US" })
    );

    expect(new URL(response.headers.get("location") ?? "").pathname).toBe(
      "/en-US/"
    );
    expect(response.headers.get("set-cookie")).toStartWith(
      `${cookieName}=en-US;`
    );
    expect(response.headers.get("cache-control")).toBe(
      "private, no-store, max-age=0"
    );
    expect(response.headers.get("vary")).toBe("Accept-Language, Cookie");
  });
});

describe("resolveNotFoundLocale", () => {
  test("prefers a valid locale prefix in the missing pathname", () => {
    const enReq = new Request("https://www.deskohub.cz/en-US/missing", {
      headers: {
        cookie: `${cookieName}=cs-CZ`,
        "accept-language": "cs-CZ",
      },
    });
    const csReq = new Request("https://www.deskohub.cz/cs-CZ/missing", {
      headers: {
        cookie: `${cookieName}=en-US`,
        "accept-language": "en-US",
      },
    });

    expect(resolveNotFoundLocale(enReq)).toBe("en-US");
    expect(resolveNotFoundLocale(csReq)).toBe("cs-CZ");
  });

  test("falls back to cookie and browser language for unprefixed missing paths", () => {
    expect(
      resolveNotFoundLocale(
        new Request("https://www.deskohub.cz/missing", {
          headers: {
            cookie: `${cookieName}=en-US`,
            "accept-language": "cs-CZ",
          },
        })
      )
    ).toBe("en-US");

    expect(
      resolveNotFoundLocale(
        new Request("https://www.deskohub.cz/missing", {
          headers: { "accept-language": "en-US,en;q=0.9" },
        })
      )
    ).toBe("en-US");

    expect(
      resolveNotFoundLocale(
        new Request("https://www.deskohub.cz/missing", {
          headers: { "accept-language": "de-DE" },
        })
      )
    ).toBe(baseLocale);
  });
});

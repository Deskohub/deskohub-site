import { expect, test } from "bun:test";
import {
  type NextFetchEvent,
  NextRequest,
  type NextResponse,
} from "next/server";
import { PATHNAME_HEADER } from "@/shared/utils/constants";
import middleware from ".";

const requestHeaders = {
  accept: "text/html",
  cookie: "session=synthetic-session",
  forwarded: "for=192.0.2.1;host=bar.example;proto=https",
  "x-forwarded-for": "192.0.2.1",
  "x-vercel-proxy-signature": "synthetic-signature",
};

const run = async (
  path: string,
  init?: { method?: string; headers?: Record<string, string> }
) =>
  (await middleware(
    new NextRequest(new URL(path, "https://bar.example"), {
      method: init?.method,
      headers: { ...requestHeaders, ...init?.headers },
    }),
    {} as NextFetchEvent
  )) as NextResponse;

// Next.js consumes its own `x-middleware-*` headers; the visitor gets the rest.
const visitorHeaders = (response: Response) =>
  [...response.headers.keys()].filter(
    (name) => !name.startsWith("x-middleware-")
  );

const renderHeader = (response: Response, name: string) =>
  response.headers.get(`x-middleware-request-${name}`);

test("a page response carries no request header", async () => {
  const response = await run("/en-US/contact");

  expect(visitorHeaders(response)).toEqual([]);
});

test("a page render receives its pathname and the request's own headers", async () => {
  const response = await run("/en-US/contact");

  expect(renderHeader(response, PATHNAME_HEADER)).toBe("/contact");
  expect(renderHeader(response, "cookie")).toBe(requestHeaders.cookie);
});

test("a Server Action response keeps the content type Next.js gives it", async () => {
  const contentType = "text/plain;charset=UTF-8";
  const response = await run("/en-US/contact", {
    method: "POST",
    headers: { "content-type": contentType, "next-action": "synthetic-action" },
  });

  expect(response.headers.get("content-type")).toBeNull();
  expect(visitorHeaders(response)).toEqual([]);
  expect(renderHeader(response, "content-type")).toBe(contentType);
});

test("a locale redirect carries no request header and disables cross-language caching", async () => {
  const response = await run("/contact");

  expect(response.status).toBe(307);
  expect(visitorHeaders(response).sort()).toEqual([
    "cache-control",
    "location",
    "vary",
  ]);
  expect(response.headers.get("cache-control")).toBe(
    "private, no-store, max-age=0"
  );
  expect(response.headers.get("vary")).toBe("Accept-Language, Cookie");
});

test("redirects root without a saved cookie using Accept-Language by language, order, and q-values", async () => {
  const cases: ReadonlyArray<readonly [string | undefined, string]> = [
    ["en-GB,en;q=0.9", "/en-US"],
    ["en-GB", "/en-US"],
    ["en", "/en-US"],
    ["cs", "/cs-CZ"],
    ["sk", "/cs-CZ"],
    ["de-AT", "/cs-CZ"],
    ["cs;q=0.5, en-GB;q=0.9", "/en-US"],
    ["en-GB;q=0.5, cs;q=0.9", "/cs-CZ"],
    ["de-AT, en-GB;q=0.8, cs;q=0.7", "/en-US"],
    ["en-GB;q=0.8, cs;q=0.8", "/en-US"],
    ["en-GB;q=0, cs;q=0.5", "/cs-CZ"],
    ["en;Q=0, en-GB;q=0.6", "/en-US"],
    ["*", "/cs-CZ"],
    ["", "/cs-CZ"],
    [undefined, "/cs-CZ"],
    ["en;q=abc", "/cs-CZ"],
    ["en;q=0.5foo", "/cs-CZ"],
    ["en_GB", "/cs-CZ"],
    [",,, ;;; ;q=0.9", "/cs-CZ"],
  ];

  for (const [acceptLanguage, expectedPathname] of cases) {
    const response = await run(
      "/",
      acceptLanguage === undefined
        ? undefined
        : { headers: { "accept-language": acceptLanguage } }
    );

    expect(new URL(response.headers.get("location") ?? "").pathname).toBe(
      expectedPathname
    );
  }
});

test("prefers a saved locale cookie over Accept-Language", async () => {
  const savedCzech = await run("/", {
    headers: {
      cookie: "theme=dark; PARAGLIDE_LOCALE=cs-CZ; session=a=b",
      "accept-language": "en-US,en;q=0.9",
    },
  });
  const savedEnglish = await run("/", {
    headers: {
      cookie: "PARAGLIDE_LOCALE=en-US",
      "accept-language": "cs-CZ,cs;q=0.9",
    },
  });

  expect(new URL(savedCzech.headers.get("location") ?? "").pathname).toBe(
    "/cs-CZ"
  );
  expect(new URL(savedEnglish.headers.get("location") ?? "").pathname).toBe(
    "/en-US"
  );
});

test("falls back to Accept-Language when the locale cookie is empty or unknown", async () => {
  for (const cookie of [
    "PARAGLIDE_LOCALE=",
    "PARAGLIDE_LOCALE=de-DE",
    "PARAGLIDE_LOCALE=en-US=x",
  ]) {
    const response = await run("/", {
      headers: { cookie, "accept-language": "en-US" },
    });

    expect(new URL(response.headers.get("location") ?? "").pathname).toBe(
      "/en-US"
    );
  }
});

test("preserves query parameters on locale redirects", async () => {
  const response = await run("/?utm_source=portal&utm_medium=banner", {
    headers: { "accept-language": "en-US" },
  });

  const target = new URL(response.headers.get("location") ?? "");
  expect(target.pathname).toBe("/en-US");
  expect(target.search).toBe("?utm_source=portal&utm_medium=banner");
});

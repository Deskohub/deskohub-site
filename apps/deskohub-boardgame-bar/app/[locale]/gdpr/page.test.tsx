import { afterEach, beforeAll, describe, expect, mock, test } from "bun:test";
import { AsyncLocalStorage } from "node:async_hooks";
import type { ResolvingMetadata } from "next";
import { renderToStaticMarkup } from "react-dom/server";
import type { RouteProps_locale } from "@/app/[locale]/route";
import { getLocale, m, setLocale } from "@/features/i18n";
import { setBoardgameTestEnv } from "@/shared/testing/boardgame-test-env";
import { PATHNAME_HEADER } from "@/shared/utils/constants";

setBoardgameTestEnv();

const requestHeaders = new AsyncLocalStorage<Headers>();
const initialLocale = getLocale();

let gdprModule: typeof import("./page");

beforeAll(async () => {
  const nextHeaders = await import("next/headers");
  mock.module("next/headers", () => ({
    ...nextHeaders,
    headers: async () => requestHeaders.getStore() ?? new Headers(),
  }));
  gdprModule = await import("./page");
});

afterEach(() => {
  setLocale(initialLocale, { reload: false });
});

describe("GDPRPage", () => {
  test("renders readable inverted prose on an explicit dark surface", async () => {
    const element = await gdprModule.default({
      params: Promise.resolve({ locale: "en-US" }),
    });
    const html = renderToStaticMarkup(element);

    expect(html).toContain("bg-gray-900");
    expect(html).toContain("prose-invert");
    expect(html).toContain(
      Bun.escapeHTML(m["gdpr.pageTitle"]({}, { locale: "en-US" }))
    );
  });

  test("exports localized metadata with a real title for each locale", async () => {
    const en = await requestHeaders.run(
      new Headers([[PATHNAME_HEADER, "/en-US/gdpr"]]),
      () =>
        gdprModule.generateMetadata(
          {
            params: Promise.resolve({ locale: "en-US" }),
          } as unknown as RouteProps_locale,
          {} as ResolvingMetadata
        )
    );
    const cs = await requestHeaders.run(
      new Headers([[PATHNAME_HEADER, "/cs-CZ/gdpr"]]),
      () =>
        gdprModule.generateMetadata(
          {
            params: Promise.resolve({ locale: "cs-CZ" }),
          } as unknown as RouteProps_locale,
          {} as ResolvingMetadata
        )
    );

    const enTitle =
      en.title && typeof en.title === "object" && "default" in en.title
        ? en.title.default
        : en.title;
    const csTitle =
      cs.title && typeof cs.title === "object" && "default" in cs.title
        ? cs.title.default
        : cs.title;

    expect(enTitle).toBe(m["gdpr.pageTitle"]({}, { locale: "en-US" }));
    expect(csTitle).toBe(m["gdpr.pageTitle"]({}, { locale: "cs-CZ" }));
    expect(enTitle).not.toBe(csTitle);
    expect(en.description).toBe(
      m["gdpr.pageDescription"]({}, { locale: "en-US" })
    );
    expect(cs.description).toBe(
      m["gdpr.pageDescription"]({}, { locale: "cs-CZ" })
    );
  });
});

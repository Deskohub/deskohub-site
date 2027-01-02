import { beforeAll, describe, expect, mock, test } from "bun:test";
import { AsyncLocalStorage } from "node:async_hooks";
import type { ResolvingMetadata } from "next";
import type { RouteProps_locale } from "@/app/[locale]/route";
import type { Locale } from "@/features/i18n";
import { setBoardgameTestEnv } from "@/shared/testing/boardgame-test-env";
import { PATHNAME_HEADER } from "@/shared/utils/constants";

const requestHeaders = new AsyncLocalStorage<Headers>();

let metadata: typeof import("./metadata").metadata;

beforeAll(async () => {
  setBoardgameTestEnv();
  const nextHeaders = await import("next/headers");
  mock.module("next/headers", () => ({
    ...nextHeaders,
    headers: async () => requestHeaders.getStore() ?? new Headers(),
  }));
  ({ metadata } = await import("./metadata"));
});

/** Generates page metadata for a request in `locale` with the stripped `x-pathname` header. */
const generateFor = (
  page: Parameters<typeof metadata>[0],
  strippedPath: string | undefined,
  locale: Locale = "cs-CZ"
) => {
  const headers = new Headers();
  if (strippedPath) headers.set(PATHNAME_HEADER, strippedPath);
  const props = {
    params: Promise.resolve({ locale }),
  } as unknown as RouteProps_locale;
  return requestHeaders.run(headers, () =>
    metadata(page)(props, {} as ResolvingMetadata)
  );
};

describe("metadata", () => {
  test("sets localized canonical and alternates from the stripped middleware pathname header", async () => {
    expect(
      await generateFor(
        { title: () => "Contact", description: () => "Find us" },
        "/contact",
        "cs-CZ"
      )
    ).toEqual({
      title: { default: "Contact", template: "%s | Contact" },
      description: "Find us",
      alternates: {
        canonical: "/cs-CZ/contact",
        languages: { "cs-CZ": "/cs-CZ/contact", "en-US": "/en-US/contact" },
      },
    });

    expect(
      await generateFor(
        { title: () => "Cookie Settings", description: () => "Manage cookies" },
        "/cookie-settings",
        "en-US"
      )
    ).toEqual({
      title: { default: "Cookie Settings", template: "%s | Cookie Settings" },
      description: "Manage cookies",
      alternates: {
        canonical: "/en-US/cookie-settings",
        languages: {
          "cs-CZ": "/cs-CZ/cookie-settings",
          "en-US": "/en-US/cookie-settings",
        },
      },
    });

    expect(
      await generateFor(
        { title: () => "Home", description: () => "Welcome" },
        "/",
        "en-US"
      )
    ).toEqual({
      title: { default: "Home", template: "%s | Home" },
      description: "Welcome",
      alternates: {
        canonical: "/en-US",
        languages: { "cs-CZ": "/cs-CZ", "en-US": "/en-US" },
      },
    });
  });

  test("passes the resolved locale to title and description getters on each generation", async () => {
    const page = {
      title: (locale: Locale) => `Title (${locale})`,
      description: (locale: Locale) => `Description (${locale})`,
    };

    const cs = await generateFor(page, "/menu", "cs-CZ");
    const en = await generateFor(page, "/menu", "en-US");

    expect(cs.title).toEqual({
      default: "Title (cs-CZ)",
      template: "%s | Title (cs-CZ)",
    });
    expect(cs.description).toBe("Description (cs-CZ)");
    expect(cs.alternates).toEqual({
      canonical: "/cs-CZ/menu",
      languages: { "cs-CZ": "/cs-CZ/menu", "en-US": "/en-US/menu" },
    });
    expect(en.title).toEqual({
      default: "Title (en-US)",
      template: "%s | Title (en-US)",
    });
    expect(en.description).toBe("Description (en-US)");
    expect(en.alternates).toEqual({
      canonical: "/en-US/menu",
      languages: { "cs-CZ": "/cs-CZ/menu", "en-US": "/en-US/menu" },
    });
  });

  test("omits alternates when the request has no pathname", async () => {
    const generated = await generateFor(
      { title: () => "Home", description: () => "Welcome" },
      undefined
    );

    expect(generated.alternates).toBeUndefined();
  });

  test("rejects eagerly evaluated strings at compile time", () => {
    const checkTypeOnly = () => {
      // @ts-expect-error metadata() only accepts lazy locale-aware callbacks, not ready strings
      metadata({ title: "Contact", description: "Find us" });
    };
    expect(typeof checkTypeOnly).toBe("function");
  });
});

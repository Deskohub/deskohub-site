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

/** Generates page metadata for a request in `locale` to `path`, if any. */
const generateFor = (
  page: Parameters<typeof metadata>[0],
  path: string | undefined,
  locale: Locale = "cs-CZ"
) => {
  const headers = new Headers();
  if (path) headers.set(PATHNAME_HEADER, path);
  const props = {
    params: Promise.resolve({ locale }),
  } as unknown as RouteProps_locale;
  return requestHeaders.run(headers, () =>
    metadata(page)(props, {} as ResolvingMetadata)
  );
};

describe("metadata", () => {
  test("titles and describes the page and links its localized paths", async () => {
    const path = "/cs-CZ/contact";

    expect(
      await generateFor(
        { title: () => "Contact", description: () => "Find us" },
        path
      )
    ).toEqual({
      title: { default: "Contact", template: "%s | Contact" },
      description: "Find us",
      alternates: {
        canonical: path,
        languages: { "cs-CZ": "/cs-CZ/contact", "en-US": "/en-US/contact" },
      },
    });
  });

  test("passes the resolved locale to title and description getters on each generation", async () => {
    const page = {
      title: (locale: Locale) => `Title (${locale})`,
      description: (locale: Locale) => `Description (${locale})`,
    };

    const cs = await generateFor(page, "/cs-CZ/menu", "cs-CZ");
    const en = await generateFor(page, "/en-US/menu", "en-US");

    expect(cs.title).toEqual({
      default: "Title (cs-CZ)",
      template: "%s | Title (cs-CZ)",
    });
    expect(cs.description).toBe("Description (cs-CZ)");
    expect(en.title).toEqual({
      default: "Title (en-US)",
      template: "%s | Title (en-US)",
    });
    expect(en.description).toBe("Description (en-US)");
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

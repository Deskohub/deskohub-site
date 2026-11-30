import { beforeEach, expect, mock, test } from "bun:test";

let requestedLocale: string | undefined;
const notFoundError = new Error("not found");

mock.module("next/root-params", () => ({
  locale: () => Promise.resolve(requestedLocale),
}));

const nextNavigation = await import("next/navigation");
mock.module("next/navigation", () => ({
  ...nextNavigation,
  notFound: () => {
    throw notFoundError;
  },
  unstable_rethrow: (cause: unknown) => {
    throw cause;
  },
}));

beforeEach(() => {
  requestedLocale = "en-US";
});

test("rejects a missing or unsupported root route parameter", async () => {
  const { getRequestLocale } = await import("./request-locale");

  for (const value of [undefined, "fr-FR", "sk"]) {
    requestedLocale = value;
    await expect(getRequestLocale()).rejects.toBe(notFoundError);
  }
});

test("provides the validated locale to the request scope", async () => {
  const { getLocale } = await import("@deskohub/i18n/paraglide/runtime");
  const { runWithRequestLocale } = await import("./request-locale");
  requestedLocale = "cs-CZ";

  await expect(
    runWithRequestLocale(async (locale) => {
      await Promise.resolve();

      return { locale, storedLocale: getLocale() };
    })
  ).resolves.toEqual({ locale: "cs-CZ", storedLocale: "cs-CZ" });
});

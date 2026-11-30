import { describe, expect, test } from "bun:test";
import {
  getMarketingPreferencesAccessUrl,
  getMarketingPreferencesPlaceholderUrl,
} from "./marketing-preferences-access-url";

const origin = new URL("https://workspace.deskohub.test");
const bypassSecret = "synthetic-preferences-bypass-secret";

describe("getMarketingPreferencesAccessUrl", () => {
  test("links the access route without a locale, carrying the token", () => {
    const url = new URL(getMarketingPreferencesAccessUrl("a+b/c", origin));

    expect(url.origin).toBe(origin.origin);
    expect(url.pathname).toBe("/marketing-preferences/access");
    expect([...url.searchParams]).toEqual([["token", "a+b/c"]]);
  });

  test("places the route under a given locale", () => {
    const url = new URL(
      getMarketingPreferencesAccessUrl("token", origin, { locale: "cs-CZ" })
    );

    expect(url.pathname).toBe("/cs-CZ/marketing-preferences/access");
  });

  test("lets a recipient through preview protection", () => {
    const url = new URL(
      getMarketingPreferencesAccessUrl("token", origin, { bypassSecret })
    );

    expect(url.searchParams.get("x-vercel-protection-bypass")).toBe(
      bypassSecret
    );
    expect(url.searchParams.get("x-vercel-set-bypass-cookie")).toBe("true");
  });
});

test("the placeholder link carries only the preview token", () => {
  const url = new URL(getMarketingPreferencesPlaceholderUrl(origin));

  expect(url.pathname).toBe("/marketing-preferences/access");
  expect([...url.searchParams]).toEqual([["token", "preview"]]);
});

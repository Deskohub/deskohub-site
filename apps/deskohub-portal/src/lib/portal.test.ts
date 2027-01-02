import { describe, expect, test } from "bun:test";
import { locales } from "../../features/i18n";
import {
  getPortalDestinations,
  getPortalMetadata,
  getPortalNotFoundMetadata,
  portalOrigin,
} from "./portal";

describe("getPortalDestinations", () => {
  test("carries the active locale onto both Bar and Workspace links", () => {
    expect(getPortalDestinations("en-US")).toEqual({
      barUrl: "https://bar.deskohub.cz/en-US",
      workspaceUrl: "https://workspace.deskohub.cz/en-US",
    });
    expect(getPortalDestinations("cs-CZ")).toEqual({
      barUrl: "https://bar.deskohub.cz/cs-CZ",
      workspaceUrl: "https://workspace.deskohub.cz/cs-CZ",
    });
  });
});

describe("getPortalMetadata", () => {
  test("names each localized portal route as its own canonical with matching alternates", () => {
    for (const locale of locales) {
      const metadata = getPortalMetadata(locale);

      expect(metadata.canonicalUrl).toBe(`${portalOrigin}/${locale}/`);
      expect(metadata.alternateDefaultUrl).toBe(`${portalOrigin}/`);
      expect(metadata.alternates).toEqual([
        { href: `${portalOrigin}/cs-CZ/`, hrefLang: "cs-CZ" },
        { href: `${portalOrigin}/en-US/`, hrefLang: "en-US" },
      ]);
      expect(metadata.noindex).toBeUndefined();
    }
  });
});

describe("getPortalNotFoundMetadata", () => {
  test("returns localized non-empty not-found metadata marked noindex without canonical or alternates", () => {
    const en = getPortalNotFoundMetadata("en-US");
    const cs = getPortalNotFoundMetadata("cs-CZ");

    expect(en.lang).toBe("en-US");
    expect(cs.lang).toBe("cs-CZ");
    expect(en.noindex).toBe(true);
    expect(cs.noindex).toBe(true);
    expect(en.canonicalUrl).toBeUndefined();
    expect(cs.canonicalUrl).toBeUndefined();
    expect(en.alternateDefaultUrl).toBeUndefined();
    expect(cs.alternateDefaultUrl).toBeUndefined();
    expect(en.alternates).toEqual([]);
    expect(cs.alternates).toEqual([]);
    expect(en.title.length).toBeGreaterThan(0);
    expect(cs.title.length).toBeGreaterThan(0);
    expect(en.title).not.toBe(cs.title);
    expect(en.metaDescription).not.toBe(cs.metaDescription);
  });
});

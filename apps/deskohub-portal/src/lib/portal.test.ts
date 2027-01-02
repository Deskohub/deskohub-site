import { describe, expect, test } from "bun:test";
import { getPortalDestinations, getPortalNotFoundMetadata } from "./portal";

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

describe("getPortalNotFoundMetadata", () => {
  test("returns localized non-empty not-found metadata marked noindex", () => {
    const en = getPortalNotFoundMetadata("en-US");
    const cs = getPortalNotFoundMetadata("cs-CZ");

    expect(en.lang).toBe("en-US");
    expect(cs.lang).toBe("cs-CZ");
    expect(en.noindex).toBe(true);
    expect(cs.noindex).toBe(true);
    expect(en.title.length).toBeGreaterThan(0);
    expect(cs.title.length).toBeGreaterThan(0);
    expect(en.title).not.toBe(cs.title);
    expect(en.metaDescription).not.toBe(cs.metaDescription);
  });
});

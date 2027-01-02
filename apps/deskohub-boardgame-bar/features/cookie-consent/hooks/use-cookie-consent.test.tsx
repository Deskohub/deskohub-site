import { beforeAll, beforeEach, describe, expect, mock, test } from "bun:test";
import { renderToStaticMarkup } from "react-dom/server";
import type { ConsentCategory } from "../config/consent-config";

const ALL_CATEGORIES: ConsentCategory[] = [
  "necessary",
  "analytics",
  "marketing",
  "preferences",
];

let storedCategories: ConsentCategory[] = ["necessary"];
const acceptCategoryCalls: (string | string[])[] = [];

// Mimics vanilla-cookieconsent v3 semantics: passing a single category string
// replaces all optional categories with just that one; passing an array sets
// the exact accepted optional categories alongside read-only "necessary".
mock.module("vanilla-cookieconsent", () => ({
  getUserPreferences: () => ({
    acceptedCategories: [...storedCategories],
  }),
  acceptCategory: (categories: string | string[]) => {
    acceptCategoryCalls.push(categories);
    if (categories === "all") {
      storedCategories = [...ALL_CATEGORIES];
      return;
    }
    const list = Array.isArray(categories) ? categories : [categories];
    const next = new Set<ConsentCategory>(["necessary"]);
    for (const item of list) {
      if (ALL_CATEGORIES.includes(item as ConsentCategory)) {
        next.add(item as ConsentCategory);
      }
    }
    storedCategories = [...next];
  },
  showPreferences: () => {},
}));

let useCookieConsent: typeof import("./use-cookie-consent").useCookieConsent;

beforeAll(async () => {
  ({ useCookieConsent } = await import("./use-cookie-consent"));
});

const captureHook = () => {
  let api!: ReturnType<typeof useCookieConsent>;
  const Probe = () => {
    api = useCookieConsent();
    return null;
  };
  renderToStaticMarkup(<Probe />);
  return api;
};

beforeEach(() => {
  storedCategories = ["necessary"];
  acceptCategoryCalls.length = 0;
});

describe("useCookieConsent", () => {
  test("keeps previously accepted categories when accepting another category", () => {
    const { acceptCategory } = captureHook();

    acceptCategory("analytics");
    acceptCategory("marketing");

    expect(storedCategories).toEqual(["necessary", "analytics", "marketing"]);
  });

  test("does not duplicate an already accepted category", () => {
    const { acceptCategory } = captureHook();

    acceptCategory("analytics");
    acceptCategory("analytics");

    expect(storedCategories).toEqual(["necessary", "analytics"]);
    expect(acceptCategoryCalls[1]).toEqual(["necessary", "analytics"]);
  });

  test("removes only the rejected category while keeping the others", () => {
    const { acceptCategory, rejectCategory } = captureHook();

    acceptCategory("analytics");
    acceptCategory("marketing");
    rejectCategory("analytics");

    expect(storedCategories).toEqual(["necessary", "marketing"]);
  });
});

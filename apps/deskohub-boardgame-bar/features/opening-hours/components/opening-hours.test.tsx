import { afterEach, beforeAll, describe, expect, mock, test } from "bun:test";
import { Clock } from "lucide-react";
import { setBoardgameTestEnv } from "@/shared/testing/boardgame-test-env";
import { findElementsOfType } from "@/shared/testing/react-element-tree";
import { siteConstants } from "@/shared/utils/constants";

setBoardgameTestEnv();
mock.module("server-only", () => ({}));

let OpeningHours: typeof import("./opening-hours").OpeningHours;
let MenuOpeningHours: typeof import("@/features/menu/components/menu-opening-hours").MenuOpeningHours;
let ContactInfo: typeof import("@/features/contact/components/contact-info").ContactInfo;

beforeAll(async () => {
  ({ OpeningHours } = await import("./opening-hours"));
  ({ MenuOpeningHours } = await import(
    "@/features/menu/components/menu-opening-hours"
  ));
  ({ ContactInfo } = await import(
    "@/features/contact/components/contact-info"
  ));
});

const initialOpeningHours = siteConstants.featureFlags.openingHours;

afterEach(() => {
  siteConstants.featureFlags.openingHours = initialOpeningHours;
});

describe("openingHours feature flag", () => {
  test("hides hero, menu, and contact opening hours while disabled", () => {
    siteConstants.featureFlags.openingHours = false;

    expect(OpeningHours()).toBeNull();
    expect(MenuOpeningHours()).toBeNull();
    expect(findElementsOfType(ContactInfo(), Clock)).toHaveLength(0);
  });

  test("renders hero, menu, and contact opening hours when enabled", () => {
    siteConstants.featureFlags.openingHours = true;

    expect(OpeningHours()).not.toBeNull();
    expect(MenuOpeningHours()).not.toBeNull();
    expect(findElementsOfType(ContactInfo(), Clock)).toHaveLength(1);
  });
});

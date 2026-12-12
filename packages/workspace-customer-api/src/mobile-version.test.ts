import { describe, expect, test } from "bun:test";
import { Schema } from "effect";
import {
  MobileCompatibilityFloors,
  mobileUpgradeRequiredForHeader,
  parseMobileAppVersionHeader,
} from "./mobile-version";

const floors = {
  minSupportedVersionCode: 1_002_003,
  minSupportedJsApiVersion: 4,
};

describe("mobile app version compatibility", () => {
  test("parses the version code and JavaScript API version", () => {
    expect(parseMobileAppVersionHeader("1002003/4")).toEqual({
      versionCode: 1_002_003,
      jsApiVersion: 4,
    });
  });

  test.each([
    null,
    "",
    "bad",
    "1",
    "1/2/3",
    "-1/4",
    "1/1.5",
    `${"9".repeat(400)}/4`,
  ])("ignores missing, malformed or unsafe version header %s", (value) => {
    expect(parseMobileAppVersionHeader(value)).toBeUndefined();
    expect(mobileUpgradeRequiredForHeader(value, floors)).toBeUndefined();
  });

  test("requires a native update before a JavaScript update when both are outdated", () => {
    expect(mobileUpgradeRequiredForHeader("1002002/3", floors)).toEqual({
      _tag: "UpgradeRequired",
      ...floors,
      reason: "native",
    });
  });

  test("requires a JavaScript update when only the API level is outdated", () => {
    expect(mobileUpgradeRequiredForHeader("1002003/3", floors)).toEqual({
      _tag: "UpgradeRequired",
      ...floors,
      reason: "js",
    });
  });

  test("accepts clients at either configured floor and leaves zero floors disabled", () => {
    expect(mobileUpgradeRequiredForHeader("1002003/4", floors)).toBeUndefined();
    expect(
      mobileUpgradeRequiredForHeader("1/0", {
        minSupportedVersionCode: 0,
        minSupportedJsApiVersion: 0,
      })
    ).toBeUndefined();
    expect(
      Schema.is(MobileCompatibilityFloors)({
        minSupportedVersionCode: 0,
        minSupportedJsApiVersion: 0,
      })
    ).toBe(true);
  });
});

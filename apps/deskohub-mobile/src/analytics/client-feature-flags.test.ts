import { describe, expect, test } from "bun:test";
import {
  normalizeClientFeatureFlags,
  registeredClientFeatureFlags,
} from "./client-feature-flags";

describe("registeredClientFeatureFlags", () => {
  test("stays empty by default while releases come from the server", () => {
    expect(registeredClientFeatureFlags).toEqual([]);
  });
});

describe("normalizeClientFeatureFlags", () => {
  test("trims keys, drops blank entries and deduplicates", () => {
    expect([
      ...normalizeClientFeatureFlags([
        " seating_map ",
        "",
        "   ",
        "seating_map",
        "beta_tab",
      ]),
    ]).toEqual(["seating_map", "beta_tab"]);
  });
});

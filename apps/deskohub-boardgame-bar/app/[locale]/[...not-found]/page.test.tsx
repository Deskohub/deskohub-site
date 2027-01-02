import { describe, expect, test } from "bun:test";
import CatchAllNotFoundPage from "./page";

describe("CatchAllNotFoundPage", () => {
  test("triggers Next.js 404 handling for unmatched paths within a locale", () => {
    expect(() => CatchAllNotFoundPage()).toThrow(
      expect.objectContaining({ digest: expect.stringContaining("404") })
    );
  });
});

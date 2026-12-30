import { describe, expect, test } from "bun:test";
import { loadingDieBox } from "@deskohub/brand-motion/loading-die";
import { launchDieAnchor } from "./launch-motion-presentation";
import { loadingIndicatorLayout } from "./loading-indicator-presentation";

describe("launch die geometry", () => {
  test("keeps the native splash mark centered at 120 dp across viewport sizes", () => {
    const splash = loadingIndicatorLayout("splash");
    const box = loadingDieBox("quickFlip");
    const compact = launchDieAnchor(390, 844);
    const large = launchDieAnchor(780, 1688);

    expect(compact.scale * box.dieHeight).toBeCloseTo(splash.dieHeight, 4);
    expect(large.scale).toBe(compact.scale);
    expect(compact).toMatchObject({
      centerX: 195,
      centerY: 422,
    });
    expect(large).toMatchObject({
      centerX: 390,
      centerY: 844,
    });
  });
});

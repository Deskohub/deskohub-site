import { describe, expect, test } from "bun:test";
import { loadingDieBox } from "@deskohub/brand-motion/loading-die";
import {
  canvasOpening,
  launchDieAnchor,
  launchRevealGeometry,
  revealAnimation,
} from "./launch-motion-presentation";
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
      viewportScale: 1,
    });
    expect(large).toMatchObject({
      centerX: 390,
      centerY: 844,
      viewportScale: 2,
    });
  });
});

describe("S5 reveal geometry", () => {
  test("keeps the die whole before the faces begin their flight", () => {
    const geometry = launchRevealGeometry(0, 390, 844);

    expect(geometry.frame).toBe(0);
    expect(geometry.pieces).toHaveLength(10);
    expect(
      canvasOpening(geometry).v.every(([x, y]) => x === 195 && y === 422)
    ).toBe(true);
    const animation = revealAnimation(390, 844);
    expect(animation.layers).toHaveLength(11);
    expect(animation.op / animation.fr).toBeCloseTo(0.99);
    expect(JSON.stringify(animation)).not.toContain("null");
  });

  test("cuts a curved opening with one tip at each moving face", () => {
    const geometry = launchRevealGeometry(500, 390, 844);
    const opening = canvasOpening(geometry);
    expect(opening.v).toHaveLength(20);
    for (const piece of geometry.pieces) {
      expect(
        opening.v.some(([x, y]) => Math.hypot(x - piece.x, y - piece.y) < 0.001)
      ).toBe(true);
    }
    for (const [index, [x, y]] of opening.i.entries()) {
      expect(Math.hypot(x, y)).toBeGreaterThan(0);
      expect(opening.o[index]).toEqual([-x, -y]);
    }
  });

  test("clears every corner by the end on phones, tablets and landscape", () => {
    for (const [width, height] of [
      [390, 844],
      [360, 900],
      [840, 1180],
      [900, 390],
    ] as const) {
      const geometry = launchRevealGeometry(990, width, height);
      expect(geometry.frame).toBe(1);
      const opening = canvasOpening(geometry);
      for (const [x, y] of opening.v) {
        expect(Math.hypot(x - width / 2, y - height / 2)).toBeGreaterThan(
          Math.hypot(width, height) / 2
        );
      }
    }
  });

  test("scales outward travel without scaling the resting mark", () => {
    const compactAnchor = launchDieAnchor(390, 844);
    const largeAnchor = launchDieAnchor(780, 1688);
    const compactStart = launchRevealGeometry(0, 390, 844).pieces[0]!;
    const largeStart = launchRevealGeometry(0, 780, 1688).pieces[0]!;
    const compactEnd = launchRevealGeometry(800, 390, 844).pieces[0]!;
    const largeEnd = launchRevealGeometry(800, 780, 1688).pieces[0]!;

    expect(largeAnchor.scale).toBe(compactAnchor.scale);
    expect(largeEnd.x - largeStart.x).toBeCloseTo(
      2 * (compactEnd.x - compactStart.x),
      3
    );
  });
});

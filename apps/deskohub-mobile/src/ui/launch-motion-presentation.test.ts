import { describe, expect, test } from "bun:test";
import { loadingDieBox } from "@deskohub/brand-motion/loading-die";
import {
  launchDieAnchor,
  launchRevealGeometry,
} from "./launch-motion-presentation";
import { loadingIndicatorLayout } from "./loading-indicator-presentation";

const translate = (transform: string) => {
  const match = /^translate\(([-\d.]+) ([-\d.]+)\)/.exec(transform);
  if (!match) throw new Error(`Missing face translation: ${transform}`);
  return { x: Number(match[1]), y: Number(match[2]) };
};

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
    expect(geometry.pieces.every((piece) => piece.tear === "")).toBe(true);
    expect(geometry.pieces.every((piece) => piece.path.length > 0)).toBe(true);
  });

  test("cuts curved tears that follow each face and reaches the S4 end time", () => {
    const geometry = launchRevealGeometry(800, 390, 844);

    expect(geometry.pieces).toHaveLength(10);
    expect(
      geometry.pieces.every(
        (piece) => piece.tear.startsWith("M") && piece.tear.includes("Q")
      )
    ).toBe(true);
    expect(
      geometry.pieces.every(
        (piece) =>
          !piece.tear.includes("NaN") &&
          !piece.transform.includes("NaN") &&
          piece.path.length > 0
      )
    ).toBe(true);
    expect(launchRevealGeometry(990, 390, 844).frame).toBe(1);
  });

  test("scales outward travel without scaling the resting mark", () => {
    const compactAnchor = launchDieAnchor(390, 844);
    const largeAnchor = launchDieAnchor(780, 1688);
    const compactStart = translate(
      launchRevealGeometry(0, 390, 844).pieces[0]!.transform
    );
    const largeStart = translate(
      launchRevealGeometry(0, 780, 1688).pieces[0]!.transform
    );
    const compactEnd = translate(
      launchRevealGeometry(800, 390, 844).pieces[0]!.transform
    );
    const largeEnd = translate(
      launchRevealGeometry(800, 780, 1688).pieces[0]!.transform
    );

    expect(largeAnchor.scale).toBe(compactAnchor.scale);
    expect(largeEnd.x - largeStart.x).toBeCloseTo(
      2 * (compactEnd.x - compactStart.x),
      3
    );
  });
});

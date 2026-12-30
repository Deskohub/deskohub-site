import { loadingDieBox } from "@deskohub/brand-motion/loading-die";
import { loadingIndicatorLayout } from "./loading-indicator-presentation";

const restLayout = loadingIndicatorLayout("splash");
const dieBox = loadingDieBox("quickFlip");

export interface LaunchDieAnchor {
  /** Model units to dp; this keeps the resting mark at 120 dp. */
  readonly scale: number;
  readonly centerX: number;
  readonly centerY: number;
}

/** Center the still die at 120 dp, matching the native splash image. */
export const launchDieAnchor = (
  width: number,
  height: number
): LaunchDieAnchor => ({
  scale: restLayout.dieHeight / dieBox.dieHeight,
  centerX: width / 2,
  centerY: height / 2,
});

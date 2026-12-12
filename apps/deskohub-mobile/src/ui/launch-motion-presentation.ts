import {
  type LoadingDieFaceFrame,
  loadingDieBox,
  loadingDieSample,
} from "@deskohub/brand-motion/loading-die";
import { loadingIndicatorLayout } from "./loading-indicator-presentation";

const designWidth = 390;
const designHeight = 844;
const revealDuration = 990;
const revealStart = 222;
const revealTravel = 720;
const restLayout = loadingIndicatorLayout("splash");
const dieBox = loadingDieBox("quickFlip");
const dieCenterX = dieBox.width / 2;
const dieCenterY = dieBox.dieCenterY;

interface FaceTrajectory {
  readonly x: number;
  readonly y: number;
  readonly angle: number;
  readonly lag: number;
  readonly weight: number;
}

const trajectories: readonly FaceTrajectory[] = [
  { x: 97, y: 121, angle: -114, lag: 20, weight: 1.09 },
  { x: 141, y: 160, angle: 20, lag: 30, weight: 1.07 },
  { x: 71, y: 210, angle: 116, lag: 6, weight: 0.86 },
  { x: 53, y: 160, angle: 161, lag: 10, weight: 1.13 },
  { x: 123, y: 210, angle: 68, lag: 31, weight: 1.19 },
  { x: 140, y: 69, angle: -42, lag: 10, weight: 0.91 },
  { x: 97, y: 71, angle: -76, lag: 0, weight: 1.21 },
  { x: 170, y: 119, angle: -15, lag: 23, weight: 1.29 },
  { x: 24, y: 119, angle: -165, lag: 4, weight: 0.88 },
  { x: 54, y: 69, angle: -140, lag: 18, weight: 1.06 },
];

const sourceFaces: readonly LoadingDieFaceFrame[] = loadingDieSample(
  "quickFlip",
  0
).faces.filter((face) => face.visible);

export interface LaunchDieAnchor {
  /** Model units to dp; this keeps the resting mark at 120 dp. */
  readonly scale: number;
  readonly centerX: number;
  readonly centerY: number;
  /** Scales the faces' outward travel to fill short and large viewports. */
  readonly viewportScale: number;
}

export interface LaunchRevealPiece {
  readonly key: number;
  readonly path: string;
  readonly transform: string;
  readonly fill: string;
  readonly tear: string;
}

export interface LaunchRevealGeometry extends LaunchDieAnchor {
  readonly pieces: readonly LaunchRevealPiece[];
  readonly frame: number;
}

/** Center the still die at 120 dp, matching the native splash image. */
export const launchDieAnchor = (
  width: number,
  height: number
): LaunchDieAnchor => ({
  scale: restLayout.dieHeight / dieBox.dieHeight,
  centerX: width / 2,
  centerY: height / 2,
  viewportScale: Math.max(width / designWidth, height / designHeight),
});

const clamp = (value: number) => Math.max(0, Math.min(1, value));
const smooth = (value: number) => {
  const progress = clamp(value);
  return progress * progress * (3 - 2 * progress);
};
const radians = (degrees: number) => (degrees * Math.PI) / 180;

const roundedPath = (
  points: readonly { readonly x: number; readonly y: number }[]
) => {
  if (points.length < 3) return "";
  const midpoint = (
    first: { readonly x: number; readonly y: number },
    second: { readonly x: number; readonly y: number }
  ) => ({ x: (first.x + second.x) / 2, y: (first.y + second.y) / 2 });
  const start = midpoint(points.at(-1)!, points[0]!);
  let path = `M${start.x} ${start.y}`;
  points.forEach((point, index) => {
    const edge = midpoint(point, points[(index + 1) % points.length]!);
    path += `Q${point.x} ${point.y} ${edge.x} ${edge.y}`;
  });
  return `${path}Z`;
};

/** A rounded tear that follows the same flight path as its face. */
const tearWake = (
  trajectory: FaceTrajectory,
  faceIndex: number,
  progress: number,
  faceScale: number,
  viewportScale: number,
  centerX: number,
  centerY: number
) => {
  if (progress <= 0) return "";

  const angle = radians(trajectory.angle);
  const directionX = Math.cos(angle);
  const directionY = Math.sin(angle);
  const normalizedDistance =
    (progress * 0.62 + progress * progress * 0.38) * trajectory.weight * 745;
  const distance = normalizedDistance * viewportScale;
  const startX = centerX + (trajectory.x - dieCenterX) * faceScale;
  const startY = centerY + (trajectory.y - dieCenterY) * faceScale;
  const faceX = startX + directionX * distance;
  const faceY =
    startY + directionY * distance + 22 * progress * progress * viewportScale;

  const side = (sign: number) => {
    const points = [{ x: faceX, y: faceY }];
    const push = (behind: number) => {
      const travelled = Math.max(0, distance - behind);
      const normalizedTravel = travelled / viewportScale;
      const elapsed =
        (Math.sqrt(
          0.62 ** 2 + (1.52 * normalizedTravel) / (trajectory.weight * 745)
        ) -
          0.62) /
        0.76;
      const wobble =
        Math.sin(normalizedTravel * 0.062 + faceIndex * 6.4 + sign) * 0.13 +
        Math.sin(normalizedTravel * 0.112 + faceIndex * 2.9) * 0.055;
      const normalizedBehind = behind / viewportScale;
      const width =
        (Math.min(8, normalizedBehind * 0.25) +
          normalizedBehind * 0.105 +
          normalizedBehind * normalizedBehind * 0.00065 +
          smooth((progress - 0.38) / 0.44) * normalizedBehind * 0.44) *
        (1 + wobble) *
        smooth(progress / 0.11) *
        viewportScale;
      const center = {
        x: startX + directionX * travelled,
        y:
          startY +
          directionY * travelled +
          22 * elapsed * elapsed * viewportScale,
      };
      points.push({
        x: center.x - sign * directionY * width,
        y: center.y + sign * directionX * width,
      });
    };

    const step = 24 * viewportScale;
    for (
      let behind = Math.floor((distance - 1) / step) * step;
      behind > 0;
      behind -= step
    ) {
      push(distance - behind);
    }
    push(distance);
    const root =
      (6 + normalizedDistance * 0.145 + normalizedDistance ** 2 * 0.001) *
      smooth(progress / 0.115) *
      viewportScale;
    points.push({
      x: centerX - sign * directionY * root,
      y: centerY + sign * directionX * root,
    });
    return points;
  };

  return roundedPath([...side(1), ...side(-1).reverse()]);
};

/** S5 geometry for its 990 ms canvas tear and face flight. */
export const launchRevealGeometry = (
  elapsedMs: number,
  width: number,
  height: number
): LaunchRevealGeometry => {
  const anchor = launchDieAnchor(width, height);
  const time = Math.max(0, elapsedMs);
  const prep = smooth(time / 155);
  const snap = smooth((time - 145) / 107);
  const faceScale = anchor.scale * (1 - 0.15 * prep + 0.53 * snap);
  const pieces = sourceFaces.map((source, visibleIndex) => {
    const trajectory = trajectories[visibleIndex]!;
    const progress = clamp(
      (time - revealStart - trajectory.lag) / revealTravel
    );
    const angle = radians(trajectory.angle);
    const distance =
      (progress * 0.62 + progress * progress * 0.38) *
      trajectory.weight *
      745 *
      anchor.viewportScale;
    const x =
      anchor.centerX +
      (trajectory.x - dieCenterX) * faceScale +
      Math.cos(angle) * distance;
    const y =
      anchor.centerY +
      (trajectory.y - dieCenterY) * faceScale +
      Math.sin(angle) * distance +
      22 * progress * progress * anchor.viewportScale;
    const faceSize =
      faceScale *
      (1 + trajectory.weight * (progress * 1.35 + progress * progress * 1.3));
    const rotation =
      (visibleIndex % 2 ? -1 : 1) * progress * (155 + 37 * (visibleIndex % 4));
    const tilt = Math.PI * progress * (1.16 + 0.21 * (visibleIndex % 5));
    const axis = (visibleIndex * 41) % 180;
    const gray = Math.round(255 - 53 * Math.sin(tilt) ** 2);

    return {
      key: visibleIndex,
      path: source.path,
      transform: `translate(${x} ${y}) rotate(${rotation}) scale(${faceSize}) rotate(${axis}) scale(${Math.cos(tilt)} 1) rotate(${-axis}) translate(${-trajectory.x} ${-trajectory.y})`,
      fill: `rgb(${gray},${gray},255)`,
      tear: tearWake(
        trajectory,
        visibleIndex,
        progress,
        faceScale,
        anchor.viewportScale,
        anchor.centerX,
        anchor.centerY
      ),
    };
  });

  return {
    ...anchor,
    pieces,
    frame: clamp(time / revealDuration),
  };
};

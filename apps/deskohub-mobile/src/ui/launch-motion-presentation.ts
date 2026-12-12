import {
  loadingDieBox,
  restingDieOutlines,
} from "@deskohub/brand-motion/loading-die";
import { loadingIndicatorLayout } from "./loading-indicator-presentation";
import { clampProgress, smoothStep } from "./motion-easing";
import { color } from "./tokens";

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

const sourceFaces = restingDieOutlines("quickFlip");

export interface LaunchDieAnchor {
  /** Model units to dp; this keeps the resting mark at 120 dp. */
  readonly scale: number;
  readonly centerX: number;
  readonly centerY: number;
  /** Scales the faces' outward travel to fill short and large viewports. */
  readonly viewportScale: number;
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

const radians = (degrees: number) => (degrees * Math.PI) / 180;

/** S5 geometry for its 990 ms canvas tear and face flight. */
export const launchRevealGeometry = (
  elapsedMs: number,
  width: number,
  height: number
) => {
  const anchor = launchDieAnchor(width, height);
  const time = Math.max(0, elapsedMs);
  const prep = smoothStep(time / 155);
  const snap = smoothStep((time - 145) / 107);
  const faceScale = anchor.scale * (1 - 0.15 * prep + 0.53 * snap);
  const pieces = sourceFaces.map((_, visibleIndex) => {
    const trajectory = trajectories[visibleIndex]!;
    const progress = clampProgress(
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
      x,
      y,
      rotation,
      axis,
      tilt,
      faceSize,
      gray,
      progress,
      angle,
    };
  });

  return { ...anchor, pieces, frame: clampProgress(time / revealDuration) };
};

type Point = [number, number];
type Geometry = ReturnType<typeof launchRevealGeometry>;

const byAngle = trajectories
  .map((_, i) => i)
  .sort((a, b) => trajectories[a]!.angle - trajectories[b]!.angle);

/** One even-odd opening. Each tip follows its face. A pair of collinear
 * tangents rounds the valley where adjacent wakes meet, without a blur. */
export function canvasOpening(frame: Geometry) {
  const v: Point[] = [];
  const i: Point[] = [];
  const o: Point[] = [];
  const point = (x: number, y: number, angle: number, radius: number) => {
    v.push([x, y]);
    const dx = -Math.sin(angle) * radius;
    const dy = Math.cos(angle) * radius;
    i.push([-dx, -dy]);
    o.push([dx, dy]);
  };
  const { centerX, centerY, viewportScale } = frame;
  for (const [index, key] of byAngle.entries()) {
    const face = frame.pieces[key]!;
    const next = frame.pieces[byAngle[(index + 1) % byAngle.length]!]!;
    const reach = smoothStep(face.progress / 0.09);
    point(
      centerX + (face.x - centerX) * reach,
      centerY + (face.y - centerY) * reach,
      face.angle,
      reach * 3 * viewportScale
    );
    const progress = (face.progress + next.progress) / 2;
    const angle =
      (face.angle + next.angle) / 2 + (next.angle < face.angle ? Math.PI : 0);
    const distance = Math.min(
      Math.hypot(face.x - centerX, face.y - centerY),
      Math.hypot(next.x - centerX, next.y - centerY)
    );
    const radius =
      distance *
      (0.25 + 0.67 * smoothStep((progress - 0.09) / 0.82)) *
      smoothStep(progress / 0.13);
    point(
      centerX + Math.cos(angle) * radius,
      centerY + Math.sin(angle) * radius,
      angle,
      Math.min(radius * 0.21, 21 * viewportScale)
    );
  }
  return { c: true, v, i, o };
}

const fixed = <T>(k: T) => ({ a: 0, k });
const transform = {
  o: fixed(100),
  r: fixed(0),
  p: fixed([0, 0]),
  a: fixed([0, 0]),
  s: fixed([100, 100]),
};
const navy = [
  ...[1, 3, 5].map(
    (start) => Number.parseInt(color.navy.slice(start, start + 2), 16) / 255
  ),
  1,
];
const endFrame = 60;

/** Build a single native timeline. The player interpolates the sampled
 * transforms and the outline without crossing back into React each frame. */
export function revealAnimation(width: number, height: number) {
  // Extra samples around the snap keep the staggered departures distinct.
  const keys = [
    0,
    3,
    6,
    9,
    11,
    13,
    14,
    15,
    16,
    17,
    18,
    ...Array.from({ length: 21 }, (_, i) => 20 + i * 2),
  ];
  const frames = keys.map((t) =>
    launchRevealGeometry((t * revealDuration) / endFrame, width, height)
  );
  const keyed = <T>(value: (frame: Geometry) => T) => ({
    a: 1,
    k: frames.map((frame, index) => ({
      t: keys[index]!,
      s: value(frame),
      o: { x: 0, y: 0 },
      i: { x: 1, y: 1 },
    })),
  });
  const layer = (ind: number, nm: string) => ({
    ind,
    nm,
    ty: 4,
    ip: 0,
    op: endFrame,
    st: 0,
    sr: 1,
    ks: transform,
  });
  const faces = sourceFaces.map((shape, index) => {
    const trajectory = trajectories[index]!;
    const face = (frame: Geometry) => frame.pieces[index]!;
    // Rotate into the tumble axis inside the group, then tilt and
    // rotate back on the layer. The order matches the resting SVG.
    const axis = face(frames[0]!).axis;
    return {
      ...layer(index + 1, `Face ${index}`),
      ks: {
        ...transform,
        p: keyed((f) => [face(f).x, face(f).y]),
        r: keyed((f) => [face(f).rotation + axis]),
        s: keyed((f) => [
          face(f).faceSize * 100 * Math.cos(face(f).tilt),
          face(f).faceSize * 100,
        ]),
      },
      shapes: [
        {
          ty: "gr",
          it: [
            { ty: "sh", ks: fixed(shape) },
            {
              ty: "fl",
              o: fixed(100),
              r: 1,
              c: keyed((f) => [face(f).gray / 255, face(f).gray / 255, 1, 1]),
            },
            {
              ty: "st",
              o: keyed((f) => [face(f).progress > 0 ? 100 : 0]),
              w: fixed(4),
              lc: 2,
              lj: 2,
              c: fixed(navy),
            },
            {
              ty: "tr",
              ...transform,
              a: fixed([trajectory.x, trajectory.y]),
              r: fixed(-axis),
            },
          ],
        },
      ],
    };
  });
  const canvas = {
    ...layer(faces.length + 1, "Canvas"),
    shapes: [
      {
        ty: "rc",
        p: fixed([width / 2, height / 2]),
        s: fixed([width + 8, height + 8]),
        r: fixed(0),
      },
      { ty: "sh", ks: keyed((f) => [canvasOpening(f)]) },
      { ty: "fl", o: fixed(100), r: 2, c: fixed(navy) },
    ],
  };
  return {
    v: "5.7.4",
    fr: (endFrame * 1000) / revealDuration,
    ip: 0,
    op: endFrame,
    w: width,
    h: height,
    assets: [],
    layers: [...faces, canvas],
  };
}

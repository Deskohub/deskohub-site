import {
  type LoadingDieFaceFrame,
  loadingDieBox,
  loadingDieSample,
} from "@deskohub/brand-motion/loading-die";
import { useEffect, useEffectEvent, useRef, useState } from "react";
import { StyleSheet, useWindowDimensions, View } from "react-native";
import Svg, {
  Defs,
  FeColorMatrix,
  FeComposite,
  FeGaussianBlur,
  Filter,
  G,
  Mask,
  Path,
  Rect,
} from "react-native-svg";
import {
  launchDieAnchor,
  launchRevealGeometry,
} from "./launch-motion-presentation";
import { useReducedMotion } from "./reduced-motion";
import { color } from "./tokens";

export type LaunchMotionPhase = "loading" | "settling" | "error" | "revealing";

export interface LaunchMotionProps {
  readonly phase: LaunchMotionPhase;
  readonly onSettled?: (() => void) | undefined;
  readonly onRevealed?: (() => void) | undefined;
}

interface MotionFrame {
  readonly cycleMs: number;
  readonly tint: number;
  readonly elapsedMs: number;
  readonly opacity: number;
  readonly revealing: boolean;
}
const rest: MotionFrame = {
  cycleMs: 0,
  tint: 0,
  elapsedMs: 0,
  opacity: 1,
  revealing: false,
};
const cycleMs = 1600;
const hopMs = cycleMs / 2;
const revealMs = 990;
const reducedRevealMs = 180;
const dieBox = loadingDieBox("quickFlip");
const dieCenterX = dieBox.width / 2;
const dieCenterY = dieBox.dieCenterY;
const restFaces = loadingDieSample("quickFlip", 0).faces;
const clamp = (value: number) => Math.max(0, Math.min(1, value));
const smooth = (value: number) => {
  const progress = clamp(value);
  return progress * progress * (3 - 2 * progress);
};

const interpolateColor = (from: string, to: string, progress: number) => {
  const amount = clamp(progress);
  const channels = [1, 3, 5].map((start) => {
    const first = Number.parseInt(from.slice(start, start + 2), 16);
    const last = Number.parseInt(to.slice(start, start + 2), 16);
    return Math.round(first + (last - first) * amount)
      .toString(16)
      .padStart(2, "0");
  });
  return `#${channels.join("")}`;
};

/**
 * Each phase owns one clock. Preserve the current hop and tint across
 * interruptions, then stop requesting frames as soon as the die is at rest.
 * LaunchHost asks for a landing before switching to error or reveal.
 */
export function LaunchMotion({
  phase,
  onSettled,
  onRevealed,
}: LaunchMotionProps) {
  const { width, height, scale } = useWindowDimensions();
  const reduced = useReducedMotion();
  const [timedOut, setTimedOut] = useState(false);
  useEffect(() => {
    if (reduced !== undefined) return;
    const timeout = setTimeout(() => setTimedOut(true), 500);
    return () => clearTimeout(timeout);
  }, [reduced]);
  const animated = reduced === false;
  const waiting = reduced === undefined && !timedOut;
  const [frame, setFrame] = useState(rest);
  const current = useRef(rest);
  const finishLanding = useEffectEvent(() => onSettled?.());
  const finishReveal = useEffectEvent(() => onRevealed?.());
  useEffect(() => {
    if (waiting && phase === "revealing") return;
    const start = current.current;
    const publish = (next: MotionFrame) => {
      current.current = next;
      setFrame(next);
    };
    const restoreMs = 145 * start.tint;
    const landingMs = (hopMs - (start.cycleMs % hopMs)) % hopMs;
    let elapsed = 0;
    let last = performance.now();
    let request: number | undefined;
    function tick() {
      const now = performance.now();
      // Keep the burst visible if the first route blocks the JS thread.
      elapsed += phase === "revealing" ? Math.min(100, now - last) : now - last;
      last = now;
      switch (phase) {
        case "loading":
          if (!animated) {
            publish(rest);
            return;
          }
          if (elapsed < restoreMs) {
            publish({
              ...rest,
              tint: start.tint * (1 - smooth(elapsed / restoreMs)),
            });
          } else {
            publish({
              ...rest,
              cycleMs: (start.cycleMs + elapsed - restoreMs) % cycleMs,
            });
          }
          break;
        case "settling":
          if (!animated || elapsed >= Math.max(landingMs, restoreMs)) {
            publish(rest);
            finishLanding();
            return;
          }
          publish({
            ...rest,
            cycleMs: start.cycleMs + Math.min(elapsed, landingMs),
            tint:
              elapsed < restoreMs
                ? start.tint * (1 - smooth(elapsed / restoreMs))
                : 0,
          });
          break;
        case "error": {
          const tint = animated
            ? start.tint + (1 - start.tint) * smooth(elapsed / 185)
            : 1;
          publish({ ...rest, tint });
          if (tint >= 1) return;
          break;
        }
        case "revealing": {
          const duration = animated ? revealMs : reducedRevealMs;
          if (elapsed >= duration) {
            finishReveal();
            return;
          }
          publish({
            ...rest,
            elapsedMs: elapsed,
            revealing: animated,
            opacity: animated ? 1 : 1 - smooth(elapsed / duration),
          });
          break;
        }
      }
      request = requestAnimationFrame(tick);
    }
    tick();
    return () => {
      if (request !== undefined) cancelAnimationFrame(request);
    };
  }, [phase, animated, waiting]);

  const revealing = frame.revealing;
  // Cover subpixel rounding at the edges of the scaled mask. Keep the
  // solid background until the first face starts moving.
  const maskScale = scale * (1 + 4 / Math.min(width, height));
  const background =
    revealing && frame.elapsedMs > 222 ? "transparent" : color.navy;
  const opacity = frame.opacity;

  const anchor = launchDieAnchor(width, height);
  const anchorTransform = `translate(${anchor.centerX} ${anchor.centerY}) scale(${anchor.scale}) translate(${-dieCenterX} ${-dieCenterY})`;
  const dieFrame = revealing
    ? undefined
    : loadingDieSample("quickFlip", ((frame.cycleMs % cycleMs) * 60) / 1000);
  const reveal = revealing
    ? launchRevealGeometry(frame.elapsedMs, width, height)
    : undefined;
  const centerFill = interpolateColor(color.white, color.danger, frame.tint);
  const rounding = revealing ? 13 * smooth((frame.elapsedMs - 246) / 155) : 0;

  return (
    <View
      pointerEvents="none"
      accessibilityElementsHidden
      importantForAccessibility="no-hide-descendants"
      style={[
        StyleSheet.absoluteFill,
        { backgroundColor: background, opacity },
      ]}
    >
      {/* The blur and luminance mask run on a bitmap. Render just that
       * layer at one sample per dp, keeping the die faces at native density. */}
      {reveal && (
        <View
          style={[
            styles.mask,
            {
              width: width / scale,
              height: height / scale,
              left: (width - width / scale) / 2,
              top: (height - height / scale) / 2,
              transform: [{ scale: maskScale }],
            },
          ]}
        >
          <Svg
            width={width / scale}
            height={height / scale}
            viewBox={`0 0 ${width} ${height}`}
            preserveAspectRatio="none"
          >
            <Defs>
              <Filter
                id="launchTearRound"
                filterUnits="userSpaceOnUse"
                x={-60}
                y={-60}
                width={width + 120}
                height={height + 120}
              >
                <FeGaussianBlur stdDeviation={rounding} />
                <FeColorMatrix
                  type="matrix"
                  values="0 0 0 0 0 0 0 0 0 0 0 0 0 0 0 0 0 0 36 -17.5"
                />
                <FeComposite in2="SourceGraphic" operator="over" />
              </Filter>
              <Mask
                id="launchCanvasTears"
                x={0}
                y={0}
                width={width}
                height={height}
                maskUnits="userSpaceOnUse"
                maskType="luminance"
              >
                <Rect x={0} y={0} width={width} height={height} fill="white" />
                <G filter="url(#launchTearRound)">
                  {reveal.pieces
                    .filter((piece) => piece.tear)
                    .map((piece) => (
                      <Path
                        key={`tear-${piece.key}`}
                        d={piece.tear}
                        fill="black"
                      />
                    ))}
                </G>
              </Mask>
            </Defs>
            <Rect
              x={0}
              y={0}
              width={width}
              height={height}
              fill={color.navy}
              mask="url(#launchCanvasTears)"
            />
          </Svg>
        </View>
      )}
      <Svg
        width={width}
        height={height}
        viewBox={`0 0 ${width} ${height}`}
        preserveAspectRatio="none"
      >
        {reveal ? (
          reveal.pieces.map((piece) => (
            <Path
              key={`face-${piece.key}`}
              d={piece.path}
              stroke={piece.tear ? color.navy : "none"}
              strokeLinejoin="round"
              strokeWidth={piece.tear ? 4 : 0}
              fill={piece.fill}
              transform={piece.transform}
            />
          ))
        ) : (
          <G transform={anchorTransform}>
            <G transform={dieFrame?.transform}>
              {(dieFrame?.faces ?? restFaces).map(
                (face: LoadingDieFaceFrame, index) =>
                  face.visible ? (
                    <Path
                      key={restFaces[index]?.path}
                      d={face.path}
                      fill={
                        frame.tint > 0 && index === 0 ? centerFill : color.white
                      }
                    />
                  ) : null
              )}
            </G>
          </G>
        )}
      </Svg>
    </View>
  );
}
const styles = StyleSheet.create({ mask: { position: "absolute" } });

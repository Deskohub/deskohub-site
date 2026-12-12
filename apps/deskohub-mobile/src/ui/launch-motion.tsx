import {
  type LoadingDieFaceFrame,
  loadingDieBox,
  loadingDieSample,
} from "@deskohub/brand-motion/loading-die";
import LottieView from "lottie-react-native";
import {
  useCallback,
  useEffect,
  useEffectEvent,
  useMemo,
  useRef,
  useState,
} from "react";
import { StyleSheet, useWindowDimensions, View } from "react-native";
import Svg, { G, Path } from "react-native-svg";

import { launchDieAnchor, revealAnimation } from "./launch-motion-presentation";
import { clampProgress, smoothStep } from "./motion-easing";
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
  readonly opacity: number;
}
const rest: MotionFrame = {
  cycleMs: 0,
  tint: 0,
  opacity: 1,
};
const cycleMs = 1600;
const hopMs = cycleMs / 2;
const reducedRevealMs = 180;
const dieBox = loadingDieBox("quickFlip");
const dieCenterX = dieBox.width / 2;
const dieCenterY = dieBox.dieCenterY;
const restFaces = loadingDieSample("quickFlip", 0).faces;
const interpolateColor = (from: string, to: string, progress: number) => {
  const amount = clampProgress(progress);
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
  const { width, height } = useWindowDimensions();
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
    if (phase === "revealing" && (waiting || animated)) return;
    const start = current.current;
    const publish = (next: MotionFrame) => {
      current.current = next;
      setFrame(next);
    };
    const restoreMs = 145 * start.tint;
    const landingMs = (hopMs - (start.cycleMs % hopMs)) % hopMs;
    const started = performance.now();
    let request: number | undefined;
    function tick() {
      const elapsed = performance.now() - started;
      switch (phase) {
        case "loading":
          if (!animated) {
            publish(rest);
            return;
          }
          if (elapsed < restoreMs) {
            publish({
              ...rest,
              tint: start.tint * (1 - smoothStep(elapsed / restoreMs)),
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
                ? start.tint * (1 - smoothStep(elapsed / restoreMs))
                : 0,
          });
          break;
        case "error": {
          const tint = animated
            ? start.tint + (1 - start.tint) * smoothStep(elapsed / 185)
            : 1;
          publish({ ...rest, tint });
          if (tint >= 1) return;
          break;
        }
        case "revealing": {
          const duration = reducedRevealMs;
          if (elapsed >= duration) {
            finishReveal();
            return;
          }
          publish({
            ...rest,
            opacity: 1 - smoothStep(elapsed / duration),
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

  const revealing = phase === "revealing" && animated;
  const [ready, setReady] = useState(false);
  const markReady = useCallback(() => setReady(true), []);
  if (!revealing && ready) setReady(false);
  const covered = !revealing || !ready;
  const background = covered ? color.navy : "transparent";
  const opacity = revealing ? 1 : frame.opacity;

  const anchor = launchDieAnchor(width, height);
  const anchorTransform = `translate(${anchor.centerX} ${anchor.centerY}) scale(${anchor.scale}) translate(${-dieCenterX} ${-dieCenterY})`;
  const dieFrame = loadingDieSample(
    "quickFlip",
    ((frame.cycleMs % cycleMs) * 60) / 1000
  );
  const centerFill = interpolateColor(color.white, color.danger, frame.tint);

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
      {covered && (
        <Svg
          width={width}
          height={height}
          viewBox={`0 0 ${width} ${height}`}
          preserveAspectRatio="none"
        >
          <G transform={anchorTransform}>
            <G transform={dieFrame.transform}>
              {dieFrame.faces.map((face: LoadingDieFaceFrame, index) =>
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
        </Svg>
      )}
      {revealing && (
        <NativeReveal
          width={Math.ceil(width)}
          height={Math.ceil(height)}
          onReady={markReady}
          onRevealed={onRevealed}
        />
      )}
    </View>
  );
}

// Keep the resting logo underneath until the native player has a composition.
// Even a failed load or missing native completion event must release the app.
function NativeReveal({
  width,
  height,
  onReady,
  onRevealed,
}: {
  readonly width: number;
  readonly height: number;
  readonly onReady: () => void;
  readonly onRevealed: LaunchMotionProps["onRevealed"];
}) {
  const animation = useMemo(
    () => revealAnimation(width, height),
    [width, height]
  );
  const finished = useRef(false);
  const finish = useCallback(() => {
    if (finished.current) return;
    finished.current = true;
    onRevealed?.();
  }, [onRevealed]);
  const timeout = useEffectEvent(finish);
  useEffect(() => {
    const timer = setTimeout(() => timeout(), 2500);
    return () => clearTimeout(timer);
  }, []);
  return (
    <LottieView
      style={StyleSheet.absoluteFill}
      source={animation}
      resizeMode="cover"
      autoPlay
      loop={false}
      renderMode="HARDWARE"
      onAnimationLoaded={onReady}
      onAnimationFinish={finish}
      onAnimationFailure={finish}
    />
  );
}

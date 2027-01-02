import {
  type LoadingDieFaceFrame,
  loadingDieBox,
  loadingDieSample,
} from "@deskohub/brand-motion/loading-die";
import { useEffect, useEffectEvent, useRef, useState } from "react";
import {
  Animated,
  Platform,
  StyleSheet,
  useWindowDimensions,
} from "react-native";
import Svg, { G, Path } from "react-native-svg";
import { launchDieAnchor } from "./launch-motion-presentation";
import { clampProgress, smoothStep } from "./motion-easing";
import { useReducedMotion } from "./reduced-motion";
import { color } from "./tokens";

export type LaunchMotionPhase =
  | "rest"
  | "loading"
  | "settling"
  | "error"
  | "revealing";

export interface LaunchMotionProps {
  readonly phase: LaunchMotionPhase;
  readonly onSettled?: (() => void) | undefined;
  readonly onRevealed?: (() => void) | undefined;
}

interface MotionFrame {
  readonly cycleMs: number;
  readonly tint: number;
}
const rest: MotionFrame = {
  cycleMs: 0,
  tint: 0,
};
const cycleMs = 1600;
const hopMs = cycleMs / 2;
/** The app takes no touches until the reveal ends, so keep it short. */
const revealMs = 180;
/** Hands over the app even if the fade never starts or never reports back. */
const revealLimitMs = 230;
/** How far the die swells towards the viewer as it fades. */
const revealScale = 1.06;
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
 * LaunchHost asks for a landing before switching to error or reveal. The
 * reveal crossfades the resting die into the app on the native driver, so
 * mounting the first screen can't make it stutter.
 */
export function LaunchMotion({
  phase,
  onSettled,
  onRevealed,
}: LaunchMotionProps) {
  const { width, height } = useWindowDimensions();
  const reduced = useReducedMotion();
  const animated = reduced === false;
  const [frame, setFrame] = useState(rest);
  const current = useRef(rest);
  const finishLanding = useEffectEvent(() => onSettled?.());
  const finishReveal = useEffectEvent(() => onRevealed?.());
  const [opacity] = useState(() => new Animated.Value(1));
  useEffect(() => {
    if (phase !== "revealing") {
      // A required update can cover the app again partway through a reveal.
      opacity.setValue(1);
      return;
    }
    let released = false;
    const release = () => {
      if (released) return;
      released = true;
      finishReveal();
    };
    const limit = setTimeout(release, revealLimitMs);
    let fade: Animated.CompositeAnimation | undefined;
    // LaunchHost hides the native splash in this same commit. Start a frame
    // later, so the splash doesn't cover the beginning of the fade.
    const request = requestAnimationFrame(() => {
      fade = Animated.timing(opacity, {
        toValue: 0,
        duration: revealMs,
        easing: smoothStep,
        useNativeDriver: Platform.OS !== "web",
      });
      fade.start(release);
    });
    return () => {
      released = true;
      clearTimeout(limit);
      cancelAnimationFrame(request);
      fade?.stop();
    };
  }, [phase, opacity]);
  useEffect(() => {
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
        case "rest":
        case "revealing":
          publish(rest);
          return;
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
      }
      request = requestAnimationFrame(tick);
    }
    tick();
    return () => {
      if (request !== undefined) cancelAnimationFrame(request);
    };
  }, [phase, animated]);

  const anchor = launchDieAnchor(width, height);
  const anchorTransform = `translate(${anchor.centerX} ${anchor.centerY}) scale(${anchor.scale}) translate(${-dieCenterX} ${-dieCenterY})`;
  const dieFrame = loadingDieSample(
    "quickFlip",
    ((frame.cycleMs % cycleMs) * 60) / 1000
  );
  const centerFill = interpolateColor(color.white, color.danger, frame.tint);

  return (
    <Animated.View
      pointerEvents="none"
      accessibilityElementsHidden
      importantForAccessibility="no-hide-descendants"
      // Android would otherwise fade the die and the navy separately, and
      // the navy would show through the die.
      renderToHardwareTextureAndroid={phase === "revealing"}
      style={[StyleSheet.absoluteFill, styles.overlay, { opacity }]}
    >
      <Animated.View
        style={{
          transform: [
            {
              scale: opacity.interpolate({
                inputRange: [0, 1],
                outputRange: [animated ? revealScale : 1, 1],
              }),
            },
          ],
        }}
      >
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
      </Animated.View>
    </Animated.View>
  );
}

const styles = StyleSheet.create({ overlay: { backgroundColor: color.navy } });

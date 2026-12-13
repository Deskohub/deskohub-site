import LottieView from "lottie-react-native";
import { useCallback, useEffect, useEffectEvent, useMemo, useRef } from "react";
import { StyleSheet } from "react-native";
import { revealAnimation } from "./launch-motion-presentation";

// Keep the resting logo underneath until the native player has a composition.
// Even a failed load or missing native completion event must release the app.
export function NativeReveal({
  width,
  height,
  onReady,
  onRevealed,
}: {
  readonly width: number;
  readonly height: number;
  readonly onReady: () => void;
  readonly onRevealed: (() => void) | undefined;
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

import { Redirect } from "expo-router";
import { Profiler, useEffect, useRef, useState } from "react";
import { Platform, Pressable, StyleSheet, View } from "react-native";
import { LaunchMotion } from "../../src/ui/launch-motion";
import { useReducedMotion } from "../../src/ui/reduced-motion";
import { ScreenShown } from "../../src/ui/screen-shown";
import { Text } from "../../src/ui/text";
import { color } from "../../src/ui/tokens";

export default function RevealBenchmarkRoute() {
  if (!__DEV__ || Platform.OS === "web") return <Redirect href="/" />;
  return <RevealBenchmark />;
}

const repetitions = 5;

function RevealBenchmark() {
  const reduced = useReducedMotion();
  const [results, setResults] = useState<{ run: number; line: string }[]>([]);
  const [running, setRunning] = useState(false);
  const [playing, setPlaying] = useState(false);
  const samples = useRef<{ time: number; cost: number }[]>([]);
  useEffect(() => {
    if (!running || playing) return;
    const timer = setTimeout(() => {
      samples.current = [];
      setPlaying(true);
    }, 750);
    return () => clearTimeout(timer);
  }, [running, playing]);
  const finish = () => {
    const frames = samples.current;
    const first = frames[0]?.time ?? performance.now();
    const reactMs = frames.reduce((sum, frame) => sum + frame.cost, 0);
    const duration = Math.round(performance.now() - first);
    setResults([
      ...results,
      {
        run: results.length + 1,
        line: `${duration} ms · ${frames.length} commits · ${reactMs.toFixed(1)} ms React`,
      },
    ]);
    setPlaying(false);
    if (results.length + 1 >= repetitions) setRunning(false);
  };
  const button = running ? "Running…" : "Run five reveals";
  return (
    <View style={styles.screen}>
      <ScreenShown />
      <Text>Reveal · elapsed / commits / React time</Text>
      {results.map(({ run, line }) => (
        <Text key={run}>{line}</Text>
      ))}
      <Pressable
        disabled={running || reduced !== false}
        accessibilityRole="button"
        onPress={() => {
          setResults([]);
          setRunning(true);
        }}
      >
        <Text tone="action">
          {reduced ? "Disable reduced motion to benchmark" : button}
        </Text>
      </Pressable>
      {playing && (
        <Profiler
          id="reveal"
          onRender={(_, __, cost) => {
            samples.current.push({ time: performance.now(), cost });
          }}
        >
          <LaunchMotion phase="revealing" onRevealed={finish} />
        </Profiler>
      )}
    </View>
  );
}

const styles = StyleSheet.create({
  screen: {
    flex: 1,
    backgroundColor: color.paper,
    alignItems: "center",
    justifyContent: "center",
    gap: 16,
  },
});

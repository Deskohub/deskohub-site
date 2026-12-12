import { expect, test } from "bun:test";
import {
  type LaunchConditions,
  landed,
  launchStage,
  mountRoutes,
  revealed,
} from "./launch-flow";

const ready: LaunchConditions = {
  phase: "done",
  restored: true,
  requirement: undefined,
  activity: "idle",
  web: false,
};
test("an ordinary launch reveals once, after restoration; the web opens directly", () => {
  expect(launchStage("pending", { ...ready, restored: false })).toBe("pending");
  expect(launchStage("pending", { ...ready, web: true })).toBe("done");
  expect(launchStage("pending", ready)).toBe("revealing");
  expect(launchStage(revealed("revealing"), ready)).toBe("done");
});
test("restoring behind C1 keeps its overlay until live routes can mount", () => {
  const loading = launchStage("pending", { ...ready, phase: "updating" });
  expect(launchStage(loading, { ...ready, restored: false })).toBe("loading");
  const settling = launchStage(loading, ready);
  expect(mountRoutes(settling)).toBeTrue();
  expect(landed(settling)).toBe("revealing");
});
test.each(["native", "js"] as const)(
  "a %s failure lands on red, ignores stale completions and stays gated during retry",
  (requirement) => {
    const gate = { ...ready, requirement };
    const active = launchStage("done", gate);
    const error = { ...gate, activity: "error" as const };
    const landing = launchStage(active, error);
    expect(landing).toBe("landing");
    expect(launchStage(landed(landing), error)).toBe("error");
    expect(launchStage("error", gate)).toBe(active);
    for (const stage of [active, landing, landed(landing)])
      expect(mountRoutes(revealed(stage))).toBeFalse();
  }
);

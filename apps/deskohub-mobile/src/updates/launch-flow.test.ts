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
  prolonged: false,
};
test("an ordinary launch reveals once, after restoration; the web opens directly", () => {
  expect(launchStage("pending", { ...ready, restored: false })).toBe("pending");
  expect(launchStage("pending", { ...ready, web: true })).toBe("done");
  expect(launchStage("pending", ready)).toBe("revealing");
  expect(launchStage(revealed("revealing"), ready)).toBe("done");
});
test("a prolonged launch waits on the still logo and reveals without landing", () => {
  const slow = { ...ready, prolonged: true };
  expect(launchStage("pending", { ...slow, restored: false })).toBe("waiting");
  expect(launchStage("pending", { ...slow, phase: "checking" })).toBe(
    "waiting"
  );
  expect(mountRoutes("waiting")).toBeFalse();
  expect(launchStage("waiting", slow)).toBe("revealing");
  // The answer and the delay can arrive in one render.
  expect(launchStage("pending", slow)).toBe("revealing");
  expect(launchStage("pending", { ...slow, restored: false, web: true })).toBe(
    "pending"
  );
});
test("an update that ends without a restart lands while other work runs", () => {
  // The delay has long passed when a download gives up.
  const restoring = { ...ready, restored: false, prolonged: true };
  const parking = launchStage("loading", restoring);
  expect(parking).toBe("parking");
  expect(mountRoutes(parking)).toBeFalse();
  expect(launchStage(parking, ready)).toBe("settling");
  expect(launchStage(landed(parking), restoring)).toBe("waiting");
  expect(launchStage(landed(parking), ready)).toBe("revealing");
});
test.each(["waiting", "parking"] as const)(
  "a requirement found while %s closes the launch",
  (stage) => {
    const gate = { ...ready, requirement: "native" as const };
    expect(launchStage(stage, gate)).toBe("required");
    expect(launchStage(stage, { ...gate, activity: "error" })).toBe(
      stage === "waiting" ? "error" : "landing"
    );
  }
);
test("restoring behind C1 keeps its overlay until live routes can mount", () => {
  const loading = launchStage("pending", { ...ready, phase: "updating" });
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

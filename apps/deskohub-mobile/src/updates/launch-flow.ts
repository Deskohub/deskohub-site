import type { LaunchUpdatePhase } from "./launch-update";
import type { UpdateActivity } from "./update-activity";

export type LaunchStage =
  | "pending"
  | "loading"
  | "required"
  | "landing"
  | "error"
  | "settling"
  | "revealing"
  | "done";
export interface LaunchConditions {
  readonly phase: LaunchUpdatePhase;
  readonly requirement: "native" | "js" | undefined;
  readonly activity: UpdateActivity["kind"];
  readonly restored: boolean;
  readonly web: boolean;
}

/** Preserve the same loader across check, restoration, and the final landing.
 * A new requirement supersedes even an in-flight reveal. */
export function launchStage(
  stage: LaunchStage,
  { phase, requirement, activity, restored, web }: LaunchConditions
): LaunchStage {
  if (requirement) {
    if (activity === "error") {
      if (stage === "error" || stage === "landing") return stage;
      return stage === "loading" || stage === "required" || stage === "settling"
        ? "landing"
        : "error";
    }
    return requirement === "native" ? "required" : "loading";
  }
  if (phase === "updating") return "loading";
  if (phase === "checking" || !restored) return stage;
  if (stage === "pending") return web ? "done" : "revealing";
  if (stage === "loading") return "settling";
  return stage;
}

export function landed(stage: LaunchStage): LaunchStage {
  if (stage === "landing") return "error";
  return stage === "settling" ? "revealing" : stage;
}

export const revealed = (stage: LaunchStage): LaunchStage =>
  stage === "revealing" ? "done" : stage;
export const mountRoutes = (stage: LaunchStage) =>
  stage === "settling" || stage === "revealing" || stage === "done";

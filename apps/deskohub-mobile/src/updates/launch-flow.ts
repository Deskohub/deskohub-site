import type { LaunchUpdatePhase } from "./launch-update";
import type { UpdateActivity } from "./update-activity";

/**
 * How long the native splash may hide a check or the session read before the
 * same still logo appears with a status line. With `captionFadeMs` the line is
 * fully visible within 400 ms of mounting; a faster launch never shows it.
 */
export const launchFeedbackDelayMs = 250;
export const captionFadeMs = 120;

/**
 * `waiting` keeps the die still, so the launch can reveal the moment it is
 * ready. `parking` lands the die of an update that ended without a restart
 * while other launch work still runs, then waits the same way.
 */
export type LaunchStage =
  | "pending"
  | "waiting"
  | "parking"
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
  /** The launch has outlasted `launchFeedbackDelayMs`. */
  readonly prolonged: boolean;
}

/** Preserve the same loader across check, restoration, and the final landing.
 * A new requirement supersedes even an in-flight reveal. */
export function launchStage(
  stage: LaunchStage,
  { phase, requirement, activity, restored, web, prolonged }: LaunchConditions
): LaunchStage {
  if (requirement) {
    if (activity === "error") {
      if (stage === "error" || stage === "landing") return stage;
      return stage === "loading" ||
        stage === "parking" ||
        stage === "required" ||
        stage === "settling"
        ? "landing"
        : "error";
    }
    return requirement === "native" ? "required" : "loading";
  }
  if (phase === "updating") return "loading";
  if (phase === "checking" || !restored) {
    if (stage === "pending" && prolonged && !web) return "waiting";
    return stage === "loading" ? "parking" : stage;
  }
  if (stage === "pending") return web ? "done" : "revealing";
  if (stage === "waiting") return "revealing";
  if (stage === "loading" || stage === "parking") return "settling";
  return stage;
}

export function landed(stage: LaunchStage): LaunchStage {
  if (stage === "landing") return "error";
  if (stage === "parking") return "waiting";
  return stage === "settling" ? "revealing" : stage;
}

export const revealed = (stage: LaunchStage): LaunchStage =>
  stage === "revealing" ? "done" : stage;
export const mountRoutes = (stage: LaunchStage) =>
  stage === "settling" || stage === "revealing" || stage === "done";

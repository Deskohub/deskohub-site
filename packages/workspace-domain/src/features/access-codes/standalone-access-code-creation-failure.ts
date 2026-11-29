import type { AdministrationStandaloneAccessCodeCleanupTarget } from "@deskohub/workspace-admin-api";
import { Match } from "effect";
import type { StandaloneAccessCodeCreationOutcome } from "./standalone-access-code";

/**
 * Plain-data failure of a standalone access-code creation attempt. Target
 * bearing outcomes must name the exact earlier attempt the operator has to
 * clean up at the lock; unrelated outcomes stay target-free.
 */
export type StandaloneAccessCodeCreationFailure =
  | {
      readonly outcome: "ambiguous";
      readonly cleanupTarget: AdministrationStandaloneAccessCodeCleanupTarget;
    }
  | {
      readonly outcome: "cleanup-required";
      readonly cleanupTarget: AdministrationStandaloneAccessCodeCleanupTarget;
    }
  | { readonly outcome: "rejected" }
  | { readonly outcome: "in-progress" }
  | { readonly outcome: "unavailable" }
  | { readonly outcome: "reconciled" };

/**
 * Maps a creation error into the transportable failure shape. A missing
 * cleanup target for a target-bearing outcome returns `null`, which the
 * action boundary must treat as a defect instead of inventing a target.
 */
export const toStandaloneAccessCodeCreationFailure = (error: {
  readonly outcome: StandaloneAccessCodeCreationOutcome;
  readonly cleanupTarget?: AdministrationStandaloneAccessCodeCleanupTarget;
}): StandaloneAccessCodeCreationFailure | null => {
  const targetBearingFailure = (
    outcome: "ambiguous" | "cleanup-required"
  ): StandaloneAccessCodeCreationFailure | null =>
    error.cleanupTarget === undefined
      ? null
      : { outcome, cleanupTarget: error.cleanupTarget };

  return Match.value(error.outcome).pipe(
    Match.when("ambiguous", targetBearingFailure),
    Match.when("cleanup-required", targetBearingFailure),
    Match.when("rejected", (outcome) => ({ outcome })),
    Match.when("in-progress", (outcome) => ({ outcome })),
    Match.when("unavailable", (outcome) => ({ outcome })),
    Match.when("reconciled", (outcome) => ({ outcome })),
    Match.exhaustive
  );
};

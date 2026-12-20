import "server-only";

import { Effect } from "effect";
import * as evaluationMode from "./feature-flag-evaluation-mode.server";
import * as requestEvaluation from "./request-flag-evaluation.server";
import {
  unclassifiedFlag,
  type WorkspaceFeatureFlagSources,
} from "./workspace-feature-flag.service";

/**
 * The Next.js server's flag sources: classifications through a `"use cache"`
 * function, evaluations shared across the request.
 */
export const nextServerFeatureFlagSources: WorkspaceFeatureFlagSources = {
  globalValues: (keys) =>
    evaluationMode.getGlobalWorkspaceFeatureFlagValues(keys),
  globalValue: (key) => evaluationMode.getGlobalWorkspaceFeatureFlagValue(key),
  constancy: (key) => evaluationMode.getWorkspaceFeatureFlagConstancy(key),
  liveConstantValue: (key) =>
    evaluationMode
      .readLiveWorkspaceFeatureFlagConstantValue(key)
      .pipe(Effect.mapError(unclassifiedFlag)),
  makeRequestFlags: () => {
    const run = requestEvaluation.makeRunEvaluations();
    return {
      evaluate: (keys) => requestEvaluation.evaluateRequestFlags(run, keys),
      isEnabled: (key) =>
        requestEvaluation
          .evaluateRequestFlags(run, [key])
          .pipe(
            Effect.flatMap((flags) =>
              requestEvaluation.isFlagEnabled(flags, key)
            )
          ),
    };
  },
};

/** Only readers inside a Next cache can cap that cache's own lifetime. */
export const snapshotFeatureFlagSources: WorkspaceFeatureFlagSources = {
  ...nextServerFeatureFlagSources,
  constancy: (key) =>
    evaluationMode.getWorkspaceFeatureFlagConstancy(key, "snapshot"),
};

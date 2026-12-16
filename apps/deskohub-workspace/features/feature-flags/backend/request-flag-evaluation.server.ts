import "server-only";

import { makeRequestFlagEvaluation } from "@deskohub/workspace-backend/features/feature-flags/backend/request-flag-evaluation";
import { Effect } from "effect";
import * as evaluationMode from "./feature-flag-evaluation-mode.server";
import { nodeFeatureFlags } from "./node";
import { remoteEvaluationPolicy } from "./remote-evaluation-policy.server";
import { getCurrentFeatureFlagAudience } from "./subject";

export {
  globalReleaseEvaluationLifetime,
  isFlagEnabled,
  makeRunEvaluations,
  unavailableGlobalReleaseEvaluationLifetime,
} from "@deskohub/workspace-backend/features/feature-flags/backend/request-flag-evaluation";

/** The Next.js server's request flag evaluation, shared by every request it serves. */
export const { evaluateRequestFlags } = makeRequestFlagEvaluation({
  audience: Effect.suspend(() => getCurrentFeatureFlagAudience()),
  classification: () => evaluationMode.classifyNextWorkspaceFeatureFlags(),
  featureFlags: Effect.sync(() => nodeFeatureFlags),
  remoteEvaluationPolicy,
});

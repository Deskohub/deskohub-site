import type * as Redacted from "effect/Redacted";
import { verifyPreviewFrontendRuntime } from "./preview-frontend-runtime";
import {
  previewGenerationHeader,
  previewProbePath,
  taggedCloudRunOrigin,
} from "./preview-generation";
import type { PreviewProofTarget } from "./preview-proof-target";

// The origin must come from verified provider discovery for this deployment.
// The local Vercel values can disqualify a target, never select a destination.
export const previewProbeTarget = (input: {
  readonly expected: PreviewProofTarget;
  readonly deploymentOrigin: string;
  readonly env: Readonly<Record<string, string | undefined>>;
  readonly databaseUrl: Redacted.Redacted<string>;
}) => {
  try {
    const identity = verifyPreviewFrontendRuntime(input);
    if (!identity) return undefined;
    const { resources, version } = identity.desired;
    const audience = resources.service_origins.api;
    const tagged = taggedCloudRunOrigin(audience, version.revision_tag);
    if (!tagged) return undefined;
    return {
      audience,
      invoker: resources.service_accounts["frontend-invoker"],
      url: `${tagged}${previewProbePath}`,
      requestHeaders: { [previewGenerationHeader]: identity.generation },
    };
  } catch {
    return undefined;
  }
};

import * as Redacted from "effect/Redacted";
import * as Schema from "effect/Schema";
import {
  previewDatabaseEndpoint,
  previewFrontendOrigin,
  previewGenerationHeader,
  previewProbePath,
  taggedCloudRunOrigin,
} from "./preview-generation";
import {
  deskohubRepositoryId,
  type PreviewProofTarget,
  previewProofIdentity,
} from "./preview-proof-target";

// The origin must come from verified provider discovery for this deployment.
// The local Vercel values can disqualify a target, never select a destination.
export const previewProbeTarget = (input: {
  readonly expected: PreviewProofTarget;
  readonly deploymentOrigin: string;
  readonly env: Readonly<Record<string, string | undefined>>;
  readonly databaseUrl: Redacted.Redacted<string>;
}) => {
  try {
    const { expected, deploymentOrigin, env, databaseUrl } = input;
    const identity = previewProofIdentity(expected);
    if (!identity || !Redacted.isRedacted(databaseUrl)) return undefined;
    const bindings = {
      VERCEL_ENV: "preview",
      VERCEL_GIT_PROVIDER: "github",
      VERCEL_GIT_REPO_ID: String(deskohubRepositoryId),
      VERCEL_GIT_COMMIT_REF: expected.headRef,
      VERCEL_GIT_COMMIT_SHA: expected.commitSha,
      VERCEL_DEPLOYMENT_ID: expected.deploymentId,
    };
    for (const [key, value] of Object.entries(bindings)) {
      if (!Object.hasOwn(env, key) || env[key] !== value) return undefined;
    }
    const host = env.VERCEL_URL;
    if (
      !Object.hasOwn(env, "VERCEL_URL") ||
      !Schema.is(Schema.String)(host) ||
      !deploymentOrigin ||
      previewFrontendOrigin(host) !== deploymentOrigin ||
      previewDatabaseEndpoint(Redacted.value(databaseUrl)) !==
        expected.databaseEndpoint
    ) {
      return undefined;
    }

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

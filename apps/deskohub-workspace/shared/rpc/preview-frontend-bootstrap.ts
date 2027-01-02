import "server-only";
import { federatedAccessToken } from "@deskohub/google-oidc";
import { readPreviewDeploymentRecord } from "@deskohub/workspace-cloud-run/preview-deployment-record";
import type { PreviewStartupInput } from "@deskohub/workspace-cloud-run/preview-environment-binding";
import {
  PreviewCommitSha,
  PreviewDeploymentId,
  previewDatabaseEndpoint,
  previewFrontendOrigin,
} from "@deskohub/workspace-cloud-run/preview-generation";
import {
  deskohubRepositoryId,
  PreviewHeadRef,
} from "@deskohub/workspace-cloud-run/preview-proof-target";
import { Effect, Predicate, Redacted, Schema, type Scope } from "effect";
import { frontendWorkloadIdentityProvider } from "./preview-frontend-identity";
import {
  frontendSessionDependencies,
  type PreviewFrontendSession,
  previewFrontendSession,
  type SessionDependencies,
} from "./preview-frontend-session";
import { PreviewBackendUnavailable } from "./workspace-backend-preview.server";

interface Dependencies extends SessionDependencies {
  readonly requestRecord: typeof globalThis.fetch;
}
type LocalDeployment = Pick<PreviewStartupInput, "env" | "databaseUrl">;

const refused = () =>
  new PreviewBackendUnavailable({ reason: "authorization" });

// These fields only locate the candidate record and rule out ineligible hosts.
// The provider authorizes the signed deployment and the session compares the
// controller's decoded target against this exact copy of the local settings.
const localDeployment = (
  input: LocalDeployment,
  dependencies: Dependencies
) => {
  try {
    if (
      !Object.hasOwn(input, "env") ||
      !Object.hasOwn(input, "databaseUrl") ||
      Reflect.ownKeys(input).length !== 2
    )
      return;
    const { env, databaseUrl } = input;
    const fields = [
      "VERCEL_GIT_PULL_REQUEST_ID",
      "VERCEL_DEPLOYMENT_ID",
      "VERCEL_ENV",
      "VERCEL_GIT_PROVIDER",
      "VERCEL_GIT_REPO_ID",
      "VERCEL_GIT_COMMIT_REF",
      "VERCEL_GIT_COMMIT_SHA",
      "VERCEL_URL",
    ] as const;
    const selected: Record<string, string> = {};
    for (const key of fields) {
      if (!Object.hasOwn(env, key)) return;
      const value = env[key];
      if (!Predicate.isString(value)) return;
      selected[key] = value;
    }
    const publicOrigin = previewFrontendOrigin(selected.VERCEL_URL);
    const label = selected.VERCEL_GIT_PULL_REQUEST_ID;
    const deploymentId = selected.VERCEL_DEPLOYMENT_ID;
    if (
      !label ||
      !/^[1-9][0-9]{0,8}$/.test(label) ||
      !Schema.is(PreviewDeploymentId)(deploymentId) ||
      selected.VERCEL_ENV !== "preview" ||
      selected.VERCEL_GIT_PROVIDER !== "github" ||
      selected.VERCEL_GIT_REPO_ID !== String(deskohubRepositoryId) ||
      !Schema.is(PreviewHeadRef)(selected.VERCEL_GIT_COMMIT_REF) ||
      selected.VERCEL_GIT_COMMIT_REF.startsWith("dependabot/") ||
      !Schema.is(PreviewCommitSha)(selected.VERCEL_GIT_COMMIT_SHA) ||
      !publicOrigin ||
      !Redacted.isRedacted(databaseUrl) ||
      !previewDatabaseEndpoint(Redacted.value(databaseUrl)) ||
      !Object.hasOwn(dependencies, "requestRecord")
    )
      return;
    const { requestRecord } = dependencies;
    const session = frontendSessionDependencies(dependencies);
    if (!session || !Predicate.isFunction(requestRecord)) return;
    return {
      publicOrigin,
      prNumber: Number(label),
      deploymentId,
      env: Object.freeze(selected),
      databaseUrl,
      requestRecord,
      session,
    };
  } catch {
    return;
  }
};

const readDeployment = (
  snapshot: ReturnType<typeof localDeployment>
): Effect.Effect<
  PreviewFrontendSession,
  PreviewBackendUnavailable,
  Scope.Scope
> => {
  if (!snapshot) return Effect.fail(refused());
  const { prNumber, deploymentId, env, databaseUrl, requestRecord, session } =
    snapshot;
  const { getSubjectToken } = session;
  return Effect.gen(function* () {
    const accessToken = yield* federatedAccessToken({
      workloadIdentityProvider: frontendWorkloadIdentityProvider,
      getSubjectToken: () => getSubjectToken(),
      httpClient: session.httpClient,
    }).pipe(Effect.mapError(refused));
    const binding = yield* Effect.tryPromise({
      try: () =>
        readPreviewDeploymentRecord({
          prNumber,
          deploymentId,
          accessToken,
          request: requestRecord,
        }),
      catch: refused,
    });
    if (!binding) return yield* refused();
    return yield* previewFrontendSession(
      { binding, env, databaseUrl },
      session
    );
  });
};

/** Capture the request origin and the startup checks from one deployment snapshot. */
export const preparePreviewFrontendBootstrap = (
  input: LocalDeployment,
  dependencies: Dependencies
) => {
  const snapshot = localDeployment(input, dependencies);
  return {
    publicOrigin: snapshot?.publicOrigin,
    start: readDeployment(snapshot),
  };
};

/** A fresh, private record read on each server startup, before any invoker mint. */
export const previewFrontendBootstrap = (
  input: LocalDeployment,
  dependencies: Dependencies
) => preparePreviewFrontendBootstrap(input, dependencies).start;

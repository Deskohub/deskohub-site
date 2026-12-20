import { desiredPreviewEnvironment } from "@deskohub/workspace-cloud-run/preview-environment";
import type { PreviewEnvironmentProofInput } from "@deskohub/workspace-cloud-run/preview-environment-proof";
import {
  type PreviewRole,
  previewBackendBranchTag,
  previewDatabaseEndpoint,
  previewGenerationHeader,
  previewProbePath,
  previewRpcPath,
  taggedCloudRunOrigin,
} from "@deskohub/workspace-cloud-run/preview-generation";
import {
  deskohubRepositoryId,
  type PreviewProofTarget,
  previewProofIdentity,
} from "@deskohub/workspace-cloud-run/preview-proof-target";
import { Effect, Redacted } from "effect";
import { HttpRouter, HttpServerResponse } from "effect/http";
import { previewEnvironmentRoutes } from "./preview-environment-routes";

// Synthetic Neon URL: no real endpoint or credential.
export const databaseUrl =
  "postgresql://synthetic:synthetic-secret@ep-synthetic-route-000001.eu-central-1.aws.neon.tech/neondb?sslmode=require";
export const otherDatabaseUrl =
  "postgresql://synthetic:synthetic-secret@ep-synthetic-route-000002.eu-central-1.aws.neon.tech/neondb?sslmode=require";

export const endpointOf = (url: string) => {
  const value = previewDatabaseEndpoint(url);
  if (!value) throw new Error("synthetic URL must parse");
  return value;
};

export const target = (
  overrides: Partial<PreviewProofTarget> = {}
): PreviewProofTarget => ({
  prNumber: 1878,
  headRef: "feat/1878-preview-runtime-router",
  commitSha: "a".repeat(40),
  deploymentId: "dpl_Synthetic1878",
  neonBranchId: "br-synthetic-route-1878",
  databaseEndpoint: endpointOf(databaseUrl),
  ...overrides,
});

/** The env the per-PR stack declares, derived here without the verifier. */
export const declaredEnv = (
  role: PreviewRole,
  expected = target()
): Record<string, string | undefined> => {
  const desired = desiredPreviewEnvironment({
    repository_id: deskohubRepositoryId,
    pr_number: expected.prNumber,
    head_ref: expected.headRef,
    head_sha: expected.commitSha,
  });
  const tag = `c-${expected.commitSha.slice(0, 16)}`;
  const service = desired.resources.services[role];
  return {
    K_SERVICE: service,
    K_REVISION: `${service}-${tag}`,
    PORT: "8080",
    WORKSPACE_SERVICE_ROLE: role,
    WORKSPACE_DEPLOYMENT_STAGE: "preview",
    WORKSPACE_PREVIEW_COMMIT_SHA: expected.commitSha,
    WORKSPACE_PREVIEW_DEPLOYMENT_ID: expected.deploymentId,
    WORKSPACE_PREVIEW_BRANCH_TAG: previewBackendBranchTag(expected.headRef),
    WORKSPACE_PREVIEW_NEON_BRANCH_ID: expected.neonBranchId,
    WORKSPACE_PREVIEW_DATABASE_ENDPOINT: expected.databaseEndpoint,
    WORKSPACE_PREVIEW_WORKER_ORIGIN: taggedCloudRunOrigin(
      desired.resources.service_origins["tasks-worker"],
      tag
    ),
  };
};

export const generationOf = (expected = target()) => {
  const generation = previewProofIdentity(expected)?.generation;
  if (!generation) throw new Error("synthetic target must have an identity");
  return generation;
};

/** The probe body the per-PR API declares, derived without the verifier. */
export const declaredProof = (expected = target()) => {
  const desired = desiredPreviewEnvironment({
    repository_id: deskohubRepositoryId,
    pr_number: expected.prNumber,
    head_ref: expected.headRef,
    head_sha: expected.commitSha,
  });
  const workerTag = `c-${expected.commitSha.slice(0, 16)}`;
  return {
    commitSha: expected.commitSha,
    generation: generationOf(expected),
    cloudRunRevision: `${desired.resources.services.api}-${workerTag}`,
    workerTag,
  };
};

export const routeInput = (
  role: PreviewRole,
  overrides: Partial<PreviewEnvironmentProofInput> = {}
): PreviewEnvironmentProofInput => ({
  expected: target(),
  role,
  env: declaredEnv(role),
  databaseUrl: Redacted.make(databaseUrl),
  ...overrides,
});

/** A synthetic RPC handler that records each build and each dispatch. */
export const syntheticRpc = (
  method: Parameters<typeof HttpRouter.add>[0] = "POST"
) => {
  const builds: string[] = [];
  const dispatches: string[] = [];
  const apiRoutes = (path: typeof previewRpcPath) => {
    builds.push(path);
    return HttpRouter.add(method, path, (request) =>
      Effect.sync(() => {
        dispatches.push(`${request.method} ${request.url}`);
        return HttpServerResponse.text("synthetic rpc reply");
      })
    );
  };
  return { apiRoutes, builds, dispatches };
};

export type SyntheticRpc = ReturnType<typeof syntheticRpc>;
type Handler = (request: Request) => Promise<Response>;

const disposers: Array<() => Promise<void>> = [];

/** Disposes every handler `serve` started. */
export const disposeHandlers = async () => {
  await Promise.all(disposers.splice(0).map((dispose) => dispose()));
};

/** Builds the router for any input, typed or not, as a host would. */
export const build = <Input>(
  input: Input,
  rpc: SyntheticRpc = syntheticRpc()
) =>
  Reflect.apply(previewEnvironmentRoutes, undefined, [
    input,
    rpc.apiRoutes,
  ]) as ReturnType<typeof previewEnvironmentRoutes<never, never>>;

/** Serves an already built router in memory. */
export const serveRoutes = (routes: ReturnType<typeof build>): Handler => {
  const { handler, dispose } = HttpRouter.toWebHandler(routes, {
    disableLogger: true,
  });
  disposers.push(dispose);
  return handler;
};

export const serve = <Input>(input: Input, rpc?: SyntheticRpc) =>
  serveRoutes(build(input, rpc));

export const get = (handler: Handler, path: string, headers?: HeadersInit) =>
  handler(new Request(`http://localhost${path}`, { headers }));

export const probe = (
  handler: Handler,
  generation: string = generationOf(),
  init: RequestInit = {}
) =>
  handler(
    new Request(`http://localhost${previewProbePath}`, {
      headers: { [previewGenerationHeader]: generation },
      ...init,
    })
  );

export const callRpc = (
  handler: Handler,
  generation: string | null = generationOf(),
  init: RequestInit & { path?: string } = {}
) =>
  handler(
    new Request(`http://localhost${init.path ?? previewRpcPath}`, {
      method: "POST",
      body: "{}",
      headers:
        generation === null ? {} : { [previewGenerationHeader]: generation },
      ...init,
    })
  );

export const headerRecord = (response: Response) =>
  Object.fromEntries(
    [...response.headers].map(([name, value]) => [name, value])
  );

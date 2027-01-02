import {
  type PreviewApiRouteInput,
  previewApiRoutes,
} from "@deskohub/workspace-cloud-run/preview-api-routes";
import { desiredPreviewEnvironment } from "@deskohub/workspace-cloud-run/preview-environment";
import { encodePreviewEnvironmentBinding } from "@deskohub/workspace-cloud-run/preview-environment-binding";
import { previewBackendBranchTag } from "@deskohub/workspace-cloud-run/preview-generation";
import type { PreviewProbeRequest } from "@deskohub/workspace-cloud-run/preview-probe-exchange";
import {
  deskohubRepositoryId,
  type PreviewProofTarget,
} from "@deskohub/workspace-cloud-run/preview-proof-target";
import {
  Caller,
  CallerContext,
  CampaignUnsubscribeRejected,
  CampaignUnsubscribeToken,
  decodeCallerHeaders,
  EmailPreferencesRpcs,
  layerCallerContextClient,
  layerWorkspaceRpcProtocol,
  makeWorkspaceRpcClient,
  RequirePassPageHost,
  RequireReservationPricingHost,
  WorkspaceRpcSerialization,
} from "@deskohub/workspace-rpc";
import { Effect, Layer, Option, Redacted } from "effect";
import { FetchHttpClient, HttpRouter } from "effect/http";
import { RpcServer } from "effect/rpc";
import {
  originOf,
  syntheticDatabaseUrl,
} from "./preview-cache-receiver.test-utils";
import type { PreviewRpcTarget } from "./preview-frontend-startup";

/** The canonical binding record a trusted controller delivers for a target. */
export const bindingFor = (
  expected: PreviewProofTarget,
  origin = originOf(expected)
) => {
  const bytes = encodePreviewEnvironmentBinding({
    expected,
    deployment: { id: expected.deploymentId, origin },
  });
  if (!bytes) throw new Error("synthetic binding must encode");
  return bytes;
};

const desiredFor = (expected: PreviewProofTarget) =>
  desiredPreviewEnvironment({
    repository_id: deskohubRepositoryId,
    pr_number: expected.prNumber,
    head_ref: expected.headRef,
    head_sha: expected.commitSha,
  });

/** Who may call the PR's tagged API, derived here without the verifier. */
export const apiCallerOf = (expected: PreviewProofTarget) => {
  const { resources, version } = desiredFor(expected);
  const audience = resources.service_origins.api;
  return {
    invoker: resources.service_accounts["frontend-invoker"],
    audience,
    origin: audience.replace("https://", `https://${version.revision_tag}---`),
  };
};

/** The container env the per-PR stack declares for the API revision. */
export const apiEnv = (expected: PreviewProofTarget) => {
  const { resources, version } = desiredFor(expected);
  const tag = version.revision_tag;
  const service = resources.services.api;
  return {
    K_SERVICE: service,
    K_REVISION: `${service}-${tag}`,
    WORKSPACE_SERVICE_ROLE: "api",
    WORKSPACE_DEPLOYMENT_STAGE: "preview",
    WORKSPACE_PREVIEW_COMMIT_SHA: expected.commitSha,
    WORKSPACE_PREVIEW_DEPLOYMENT_ID: expected.deploymentId,
    WORKSPACE_PREVIEW_BRANCH_TAG: previewBackendBranchTag(expected.headRef),
    WORKSPACE_PREVIEW_NEON_BRANCH_ID: expected.neonBranchId,
    WORKSPACE_PREVIEW_DATABASE_ENDPOINT: expected.databaseEndpoint,
    WORKSPACE_PREVIEW_WORKER_ORIGIN: resources.service_origins[
      "tasks-worker"
    ].replace("https://", `https://${tag}---`),
  };
};

export const previewCaller = {
  correlationId: "72823c14-d2de-4a19-94ec-8b70ad590242",
  locale: "cs-CZ",
  clientAddress: Option.none(),
  userAgent: Option.none(),
} satisfies typeof Caller.Service;

/** A stand-in API that answers prices without proving its host. */
export const previewPricingHostLayer = Layer.succeed(
  RequireReservationPricingHost,
  (call) => call
);

/** A stand-in API that answers pass pages without proving its host. */
export const previewPassPageHostLayer = Layer.succeed(
  RequirePassPageHost,
  (call) => call
);

export const previewCallerLayer = Layer.succeed(CallerContext)(
  (effect, { headers }) =>
    decodeCallerHeaders(headers).pipe(
      Effect.flatMap((value) => Effect.provideService(effect, Caller, value))
    )
);

/**
 * The PR's real preview API routes, probe and RPC, built from the env its
 * stack declares. The returned transport stands in for the authenticated
 * frontend invoker: it answers only the API's own invoker and audience, and
 * records every request it receives.
 */
export const servePreviewApi = (
  expected: PreviewProofTarget,
  container: Pick<PreviewApiRouteInput, "env" | "databaseUrl"> = {
    env: apiEnv(expected),
    databaseUrl: Redacted.make(syntheticDatabaseUrl),
  }
) => {
  const unsubscribed: string[] = [];
  const handlers = EmailPreferencesRpcs.toLayer({
    "EmailPreferences.openPreferences": () =>
      Effect.fail(new CampaignUnsubscribeRejected()),
    "EmailPreferences.unsubscribeOneClick": ({ token }) =>
      Effect.sync(() => {
        unsubscribed.push(token);
        return "withdrawn" as const;
      }),
  });
  const routes = previewApiRoutes(
    { expected, env: container.env, databaseUrl: container.databaseUrl },
    (path) =>
      RpcServer.layerHttp({
        group: EmailPreferencesRpcs,
        path,
        protocol: "http",
        disableFatalDefects: true,
      }).pipe(
        Layer.provide(
          Layer.mergeAll(
            previewCallerLayer,
            handlers,
            WorkspaceRpcSerialization
          )
        )
      )
  );
  const api = HttpRouter.toWebHandler(routes, { disableLogger: true });
  const allowed = apiCallerOf(expected);
  const requests: PreviewProbeRequest[] = [];
  const send = async (request: PreviewProbeRequest) => {
    requests.push(request);
    if (
      request.invoker !== allowed.invoker ||
      request.audience !== allowed.audience
    ) {
      return new Response(null, { status: 403 });
    }
    return api.handler(new Request(request.url, request.init));
  };
  return { api, send, requests, unsubscribed, dispose: api.dispose };
};

/** One preview RPC through the prepared target, sent to `handler`. */
export const unsubscribeThrough = (
  target: PreviewRpcTarget,
  handler: (request: Request) => Promise<Response>,
  token: string
) => {
  const protocol = layerWorkspaceRpcProtocol({
    ...target,
    authorization: Effect.succeed(Redacted.make("synthetic")),
    invalidateAuthorization: () => Effect.void,
  }).pipe(Layer.provide(FetchHttpClient.layer));
  const fetch = Object.assign(
    (input: RequestInfo | URL, init?: RequestInit) =>
      handler(new Request(input, init)),
    { preconnect: () => {} }
  );
  return Effect.runPromise(
    makeWorkspaceRpcClient().pipe(
      Effect.flatMap((client) =>
        client.unsubscribeOneClick({
          token: CampaignUnsubscribeToken.make(token),
        })
      ),
      Effect.scoped,
      Effect.provide(
        Layer.mergeAll(protocol, layerCallerContextClient(previewCaller))
      ),
      Effect.provideService(FetchHttpClient.Fetch, fetch),
      Effect.catch((error) => Effect.succeed(error))
    )
  );
};

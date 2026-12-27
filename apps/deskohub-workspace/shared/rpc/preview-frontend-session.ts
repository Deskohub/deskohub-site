import "server-only";
import {
  encodePreviewEnvironmentBinding,
  type PreviewStartupInput,
  snapshotPreviewStartup,
} from "@deskohub/workspace-cloud-run/preview-environment-binding";
import {
  previewBackendBranchTag,
  previewGenerationHeader,
} from "@deskohub/workspace-cloud-run/preview-generation";
import {
  PreviewProbeFailure,
  type PreviewProbeRequest,
  type PreviewProbeTransport,
  sendPreviewProbe,
} from "@deskohub/workspace-cloud-run/preview-probe-exchange";
import { previewCacheHeaders } from "@deskohub/workspace-cloud-run/preview-probe-response";
import { previewProbeTarget } from "@deskohub/workspace-cloud-run/preview-probe-target";
import {
  type AnonymousCaller,
  BackendUnavailable,
  layerCallerContextClient,
  layerWorkspaceRpcProtocol,
  makeWorkspaceRpcClient,
} from "@deskohub/workspace-rpc";
import {
  type Duration,
  Effect,
  Layer,
  Predicate,
  Redacted,
  type Scope,
} from "effect";
import { FetchHttpClient, HttpClient } from "effect/http";
import { installedMockCheckout } from "@/features/checkout/backend/payment/payment-provider-selection";
import type { PreviewCacheReceiverDependencies } from "./preview-cache-receiver";
import {
  frontendIdentityDependencies,
  type PreviewFrontendIdentity,
  type PreviewFrontendIdentityDependencies,
  previewFrontendIdentity,
} from "./preview-frontend-identity";
import {
  readPreviewProbeAccess,
  registerPreviewFrontendSession,
} from "./preview-frontend-request-scope.server";
import {
  type PreviewFrontendStartup,
  previewFrontendStartup,
} from "./preview-frontend-startup";

import {
  PreviewBackendUnavailable,
  withPreviewBackendDeadline,
} from "./workspace-backend-preview.server";

export interface SessionDependencies
  extends PreviewFrontendIdentityDependencies,
    PreviewCacheReceiverDependencies {
  readonly sendApi: typeof globalThis.fetch;
}

type WorkspaceClient = Effect.Success<
  ReturnType<typeof makeWorkspaceRpcClient>
>;
export interface PreviewFrontendSession
  extends Pick<PreviewFrontendStartup, "probe" | "receive"> {
  readonly withClient: <A, E>(
    caller: AnonymousCaller,
    use: (client: WorkspaceClient) => Effect.Effect<A, E>,
    deadline?: Duration.Input
  ) => Effect.Effect<A, E | PreviewBackendUnavailable>;
}

const unavailable = () =>
  new PreviewBackendUnavailable({ reason: "authorization" });
const closed = () =>
  new Response(null, { status: 503, headers: previewCacheHeaders });

export const frontendSessionDependencies = (
  dependencies: SessionDependencies
) => {
  try {
    for (const field of [
      "sendApi",
      "googleIdentityKeys",
      "expireTag",
      "expirePath",
    ]) {
      if (!Object.hasOwn(dependencies, field)) return;
    }
    const { sendApi, googleIdentityKeys, expireTag, expirePath } = dependencies;
    if (
      ![sendApi, googleIdentityKeys, expireTag, expirePath].every(
        Predicate.isFunction
      )
    )
      return;
    const identity = frontendIdentityDependencies(dependencies);
    if (!identity) return;
    return Object.freeze({
      sendApi,
      googleIdentityKeys,
      expireTag,
      expirePath,
      ...identity,
    });
  } catch {
    return;
  }
};

const deploymentSnapshot = (
  input: PreviewStartupInput,
  dependencies: SessionDependencies
) => {
  try {
    const snapshot = snapshotPreviewStartup(input);
    if (!snapshot) return;
    const { expected, deployment, env, databaseUrl } = snapshot;
    const binding = encodePreviewEnvironmentBinding({ expected, deployment });
    const target = previewProbeTarget({
      expected,
      deploymentOrigin: deployment.origin,
      env,
      databaseUrl,
    });
    const generation = target?.requestHeaders[previewGenerationHeader];
    if (!binding || !target || !generation) return;
    const deps = frontendSessionDependencies(dependencies);
    if (!deps) return;
    const {
      sendApi,
      googleIdentityKeys,
      expireTag,
      expirePath,
      getSubjectToken,
      httpClient,
    } = deps;
    return {
      input: { binding, env, databaseUrl },
      target,
      request: Object.freeze({
        publicOrigin: deployment.origin,
        binding: Object.freeze({
          installed: true as const,
          commitSha: expected.commitSha,
          branchTag: previewBackendBranchTag(expected.headRef),
          generation,
        }),
      }),
      sendApi,
      receiver: { googleIdentityKeys, expireTag, expirePath },
      identity: { getSubjectToken, httpClient },
    };
  } catch {
    return;
  }
};
type Deployment = NonNullable<ReturnType<typeof deploymentSnapshot>>;

// The only caller is the probe prepared from the same immutable snapshot.
// Keep the ID token out of the public proof, including on rejected requests.
const probeTransport = (
  { sendApi, target }: Deployment,
  identity: PreviewFrontendIdentity
): PreviewProbeTransport =>
  Effect.fnUntraced(function* ({
    audience,
    invoker,
    init,
    url,
  }: PreviewProbeRequest) {
    if (
      target.audience !== audience ||
      target.invoker !== invoker ||
      target.url !== url ||
      init.method !== "GET"
    )
      return closed();
    const token = yield* identity.authorization.pipe(
      Effect.mapError(() => new PreviewProbeFailure({ reason: "transport" }))
    );
    const headers = new Headers(init.headers);
    headers.set("authorization", `Bearer ${Redacted.value(token)}`);
    const answer = yield* sendPreviewProbe(
      () => sendApi(url, { ...init, headers }),
      init.signal
    );
    if (answer.status === 401) yield* identity.invalidateAuthorization(token);
    return answer;
  });

// Supply the protected transport at the point of HTTP execution. Caller
// effects cannot replace it or inject headers via an ambient RequestInit.
const privateHttp = (sendApi: SessionDependencies["sendApi"]) =>
  Layer.effect(HttpClient.HttpClient)(
    HttpClient.HttpClient.pipe(
      Effect.map((client) =>
        HttpClient.transformResponse(client, (request) =>
          request.pipe(
            Effect.provideService(FetchHttpClient.Fetch, sendApi),
            Effect.provideService(FetchHttpClient.RequestInit, {
              cache: "no-store",
              credentials: "omit",
              redirect: "error",
            })
          )
        )
      )
    )
  ).pipe(Layer.provide(FetchHttpClient.layer));

const authenticatedClient = (
  startup: PreviewFrontendStartup,
  identity: PreviewFrontendIdentity,
  sendApi: SessionDependencies["sendApi"]
): PreviewFrontendSession["withClient"] =>
  Effect.fnUntraced(function* <A, E>(
    caller: AnonymousCaller,
    use: (client: WorkspaceClient) => Effect.Effect<A, E>
  ) {
    const target = yield* startup.rpcTarget.pipe(Effect.mapError(unavailable));
    const protocol = layerWorkspaceRpcProtocol({
      ...target,
      ...identity,
    }).pipe(Layer.provide(privateHttp(sendApi)));
    return yield* makeWorkspaceRpcClient().pipe(
      Effect.flatMap(use),
      Effect.scoped,
      Effect.provide(Layer.merge(protocol, layerCallerContextClient(caller))),
      Effect.mapError((error) =>
        error instanceof BackendUnavailable
          ? new PreviewBackendUnavailable({
              reason: error.reason,
              status: error.status,
            })
          : error
      ),
      Effect.catchDefect(() =>
        Effect.fail(new PreviewBackendUnavailable({ reason: "protocol" }))
      )
    );
  });

/**
 * One server-side deployment scope owns the identity used both for the fresh
 * API proof and for its RPCs. The client callback cannot choose the account,
 * headers or API URL. All providers are explicit, with no live defaults.
 */
export const previewFrontendSession = (
  input: PreviewStartupInput,
  dependencies: SessionDependencies
): Effect.Effect<
  PreviewFrontendSession,
  PreviewBackendUnavailable,
  Scope.Scope
> => {
  const deployment = deploymentSnapshot(input, dependencies);
  if (!deployment) return Effect.fail(unavailable());
  return Effect.gen(function* () {
    const identity = yield* previewFrontendIdentity(
      deployment.input,
      deployment.identity
    ).pipe(Effect.mapError(unavailable));
    const startup = previewFrontendStartup(deployment.input, {
      ...deployment.receiver,
      send: probeTransport(deployment, identity),
    });
    if (!startup) return yield* unavailable();
    let active = true;
    yield* Effect.addFinalizer(() =>
      Effect.sync(() => {
        active = false;
      })
    );
    const call = authenticatedClient(startup, identity, deployment.sendApi);
    const session: PreviewFrontendSession = {
      probe: (request) =>
        active ? startup.probe(request) : Promise.resolve(closed()),
      receive: (request) =>
        Effect.suspend(() =>
          active ? startup.receive(request) : Effect.succeed(closed())
        ),
      withClient: (caller, use, deadline = "25 seconds") =>
        Effect.suspend(() =>
          active
            ? withPreviewBackendDeadline(call(caller, use), deadline)
            : Effect.fail(unavailable())
        ),
    };
    Object.freeze(session);
    registerPreviewFrontendSession(session, {
      probeAuthorized: yield* readPreviewProbeAccess,
      mockCheckout: yield* installedMockCheckout,
      isActive: () => active,
      publicOrigin: deployment.request.publicOrigin,
      binding: deployment.request.binding,
    });
    return session;
  });
};

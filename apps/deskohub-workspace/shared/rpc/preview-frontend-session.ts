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
import type { PreviewCacheReceiverDependencies } from "./preview-cache-receiver";
import {
  frontendIdentityDependencies,
  type PreviewFrontendIdentity,
  type PreviewFrontendIdentityDependencies,
  previewFrontendIdentity,
} from "./preview-frontend-identity";
import {
  previewOperationActive,
  readPreviewFrontendSettings,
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
  extends Pick<PreviewFrontendStartup, "probe"> {
  readonly receive: (request: Request) => Effect.Effect<Response>;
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
const sendProbe = Effect.fnUntraced(function* (
  { sendApi, target }: Deployment,
  identity: PreviewFrontendIdentity,
  isActive: () => boolean,
  { audience, invoker, init, url }: PreviewProbeRequest
) {
  if (
    !isActive() ||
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
  const send = activeTransport(sendApi, isActive);
  const answer = yield* sendPreviewProbe(
    () => send(url, { ...init, headers }),
    init.signal
  );
  if (answer.status === 401) yield* identity.invalidateAuthorization(token);
  return answer;
});

// Check every send, including a retry after refreshing credentials. A
// successful probe doesn't extend the lifetime of the request that made it.
const activeTransport = (
  sendApi: SessionDependencies["sendApi"],
  isActive: () => boolean
): SessionDependencies["sendApi"] =>
  Object.assign(
    (input: RequestInfo | URL, init?: RequestInit) =>
      isActive() ? sendApi(input, init) : Promise.resolve(closed()),
    { preconnect: () => {} }
  );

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
  sendApi: SessionDependencies["sendApi"],
  isActive: () => boolean
): PreviewFrontendSession["withClient"] =>
  Effect.fnUntraced(function* <A, E>(
    caller: AnonymousCaller,
    use: (client: WorkspaceClient) => Effect.Effect<A, E>
  ) {
    const target = yield* startup.rpcTarget.pipe(Effect.mapError(unavailable));
    if (!isActive()) return yield* unavailable();
    const protocol = layerWorkspaceRpcProtocol({
      ...target,
      ...identity,
    }).pipe(Layer.provide(privateHttp(activeTransport(sendApi, isActive))));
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
      send: (request) =>
        sendProbe(
          deployment,
          identity,
          previewOperationActive(session),
          request
        ),
    });
    if (!startup) return yield* unavailable();
    let active = true;
    yield* Effect.addFinalizer(() =>
      Effect.sync(() => {
        active = false;
      })
    );
    const session: PreviewFrontendSession = {
      probe: async (request) => {
        const isActive = previewOperationActive(session);
        if (!isActive()) return closed();
        const response = await startup.probe(request);
        return isActive() ? response : closed();
      },
      receive: (request) => {
        const isActive = previewOperationActive(session);
        return Effect.suspend(() =>
          isActive()
            ? startup.receive(request, isActive)
            : Effect.succeed(closed())
        );
      },
      withClient: (caller, use, deadline = "25 seconds") => {
        const isActive = previewOperationActive(session);
        const call = authenticatedClient(
          startup,
          identity,
          deployment.sendApi,
          isActive
        );
        return Effect.suspend(() =>
          isActive()
            ? withPreviewBackendDeadline(call(caller, use), deadline)
            : Effect.fail(unavailable())
        );
      },
    };
    Object.freeze(session);
    registerPreviewFrontendSession(session, {
      ...(yield* readPreviewFrontendSettings),
      isActive: () => active,
      publicOrigin: deployment.request.publicOrigin,
      binding: deployment.request.binding,
    });
    return session;
  });
};

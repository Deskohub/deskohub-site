import "server-only";

import { isIP } from "node:net";
import { GoogleIdToken } from "@deskohub/google-oidc";
import type { SupportedLocale } from "@deskohub/i18n/locale-registry";
import { consentedVisitorIdentity } from "@deskohub/workspace-backend/shared/backend/analytics/visitor-identity";
import { shareAcrossRequests } from "@deskohub/workspace-backend/shared/share-across-requests";
import {
  type AnonymousCaller,
  allowlistCallerCookies,
  BackendUnavailable,
  layerCallerContextClient,
  layerWorkspaceRpcProtocol,
  makeWorkspaceRpcClient,
  maxCallerVisitorIdLength,
} from "@deskohub/workspace-rpc";
import {
  developmentApiOrigin,
  developmentApiSecret,
} from "@deskohub/workspace-rpc/development";
import { getVercelOidcToken } from "@vercel/oidc";
import {
  Config,
  Context,
  type Duration,
  Effect,
  Layer,
  Option,
  type Redacted,
  Schema,
} from "effect";
import { FetchHttpClient } from "effect/http";
import type { RpcClient } from "effect/rpc";
import { cookieStoreFromHeader } from "posthog-node";
import { env } from "@/env";
import { resolveWorkspaceLocale } from "@/features/i18n/locale-resolution";
import { trustedClientAddressHeaders } from "@/shared/deployment/trusted-client-address";
import {
  inProcessRpcProtocol,
  servesBackendInProcess,
} from "./in-process-workspace-rpc.server";
import { currentPreviewFrontendRequest } from "./preview-frontend-request-scope.server";
import {
  failPreviewBackend,
  type PreviewBackendUnavailable,
  previewBackendTarget,
  type WorkspacePreviewBinding,
  withPreviewBackendDeadline,
} from "./workspace-backend-preview.server";

const httpsOrigin = Schema.String.check(
  Schema.makeFilter(
    (value) =>
      value.startsWith("https://") &&
      URL.canParse(value) &&
      new URL(value).origin === value
  )
);

const googleIdentitySegment = Schema.String.check(
  Schema.isPattern(/^[a-z0-9][a-z0-9-]*$/)
);

const rpcConfig = Config.all({
  audience: Config.schema(httpsOrigin, "WORKSPACE_API_ORIGIN"),
  projectNumber: Config.schema(
    Schema.String.check(Schema.isPattern(/^\d+$/)),
    "WORKSPACE_GCP_PROJECT_NUMBER"
  ),
  pool: Config.schema(googleIdentitySegment, "WORKSPACE_WIF_POOL"),
  provider: Config.schema(googleIdentitySegment, "WORKSPACE_WIF_PROVIDER"),
  serviceAccount: Config.schema(
    Schema.String.check(
      Schema.isPattern(/^[\w.-]+@[\w.-]+\.iam\.gserviceaccount\.com$/)
    ),
    "WORKSPACE_FRONTEND_SERVICE_ACCOUNT"
  ),
});

const unavailable = () => new BackendUnavailable({ reason: "authorization" });

const googleIdTokens = shareAcrossRequests(
  GoogleIdToken.Default.pipe(Layer.provide(FetchHttpClient.layer))
);

const cloudRunBackend = Effect.gen(function* () {
  const { audience, projectNumber, pool, provider, serviceAccount } =
    yield* Effect.mapError(rpcConfig, unavailable);
  const tokens = yield* GoogleIdToken;
  const identity = {
    serviceAccount,
    audience,
    workloadIdentityProvider: `//iam.googleapis.com/projects/${projectNumber}/locations/global/workloadIdentityPools/${pool}/providers/${provider}`,
  };
  return {
    audience,
    authorization: tokens
      .get({
        ...identity,
        getSubjectToken: () => getVercelOidcToken(),
      })
      .pipe(Effect.mapError(unavailable)),
    invalidateAuthorization: (token: Redacted.Redacted<string>) =>
      tokens.evict(identity, token),
  };
}).pipe(Effect.provide(googleIdTokens));

const developmentBackend = Config.all({
  mode: Config.schema(Schema.Literal("development"), "NODE_ENV"),
  environment: Config.schema(Schema.Literal("development"), "VERCEL_ENV"),
  stage: Config.schema(
    Schema.Literal("development"),
    "WORKSPACE_DEPLOYMENT_STAGE"
  ).pipe(Config.withDefault("development")),
  vercel: Config.schema(Schema.Literal(""), "VERCEL").pipe(
    Config.withDefault("")
  ),
  secret: developmentApiSecret,
}).pipe(
  Effect.mapError(unavailable),
  Effect.map(({ secret }) => ({
    audience: developmentApiOrigin,
    authorization: Effect.succeed(secret),
    invalidateAuthorization: () => Effect.void,
  }))
);

export const authenticatedWorkspaceBackend = Config.String(
  "WORKSPACE_API_ORIGIN"
).pipe(
  Effect.mapError(unavailable),
  Effect.flatMap((origin) =>
    origin === developmentApiOrigin ? developmentBackend : cloudRunBackend
  )
);

/**
 * The device's analytics consent, for which the backend evaluates its release
 * switches. An identifier the caller headers can't carry is left out.
 */
const analyticsConsentOf = (headers: Pick<Headers, "get">) => {
  const visitor = consentedVisitorIdentity(headers);
  if (visitor === undefined) return {};
  const { distinctId } = visitor;
  return {
    analyticsConsent:
      distinctId !== undefined && distinctId.length <= maxCallerVisitorIdLength
        ? { visitorId: distinctId }
        : {},
  };
};

const callerFromHeaders = (
  headers: Pick<Headers, "get">,
  locale: SupportedLocale,
  scope: "caller" | "protected-reservation" | "customer"
): AnonymousCaller => {
  const [trustedHeader] = trustedClientAddressHeaders(env);
  const clientAddress = trustedHeader ? headers.get(trustedHeader) : null;
  const userAgent = headers.get("user-agent");
  const signatureAgent = headers.get("signature-agent");

  return {
    correlationId: crypto.randomUUID(),
    cookie: allowlistCallerCookies(headers.get("cookie"), scope),
    locale,
    clientAddress: Option.fromNullishOr(clientAddress).pipe(
      Option.filter((address) => isIP(address) !== 0)
    ),
    userAgent: Option.fromNullishOr(userAgent).pipe(
      Option.filter((value) => value.length > 0 && value.length <= 2048)
    ),
    ...analyticsConsentOf(headers),
    ...(signatureAgent && signatureAgent.length <= 2048 && { signatureAgent }),
  };
};

const requestCaller = ({ headers, url }: Request): AnonymousCaller =>
  callerFromHeaders(
    headers,
    resolveWorkspaceLocale(
      {
        pathname: new URL(url).pathname,
        cookies: cookieStoreFromHeader(headers.get("cookie") ?? ""),
        headers,
      },
      undefined
    ),
    "caller"
  );

export const RequestCaller = {
  request: requestCaller,
  customer: (headers: Pick<Headers, "get">, locale: SupportedLocale) =>
    callerFromHeaders(headers, locale, "customer"),
  protectedReservation: (
    headers: Pick<Headers, "get">,
    locale: SupportedLocale
  ) => callerFromHeaders(headers, locale, "protected-reservation"),
  public: (locale: SupportedLocale): Omit<AnonymousCaller, "cookie"> => ({
    correlationId: crypto.randomUUID(),
    locale,
    clientAddress: Option.none(),
    userAgent: Option.none(),
  }),
};

export const workspaceRpcCaller = RequestCaller.request;

export type WorkspaceRpcClient = Effect.Success<
  ReturnType<typeof makeWorkspaceRpcClient>
>;

/** Runs one call against a client connected for its caller. */
interface IWorkspaceRpcConnection {
  readonly use: <A, E>(
    caller: AnonymousCaller,
    preview: WorkspacePreviewBinding | undefined,
    call: (client: WorkspaceRpcClient) => Effect.Effect<A, E>
  ) => Effect.Effect<A, E | BackendUnavailable | PreviewBackendUnavailable>;
}

/**
 * How the website reaches the Workspace backend: over its authenticated RPC
 * transport, or through the same RPC handlers in this process where a
 * deployment outside production names no backend origin. Production without
 * one is refused. A test may supply its own client. Each call gets its own
 * client scope and caller headers.
 */
export const WorkspaceRpcConnection =
  Context.Reference<IWorkspaceRpcConnection>(
    "@deskohub-workspace/WorkspaceRpcConnection",
    {
      defaultValue: () => ({
        use: Effect.fnUntraced(function* <A, E>(
          caller: AnonymousCaller,
          preview: WorkspacePreviewBinding | undefined,
          call: (client: WorkspaceRpcClient) => Effect.Effect<A, E>
        ) {
          const run = <E2>(transport: Layer.Layer<RpcClient.Protocol, E2>) =>
            makeWorkspaceRpcClient().pipe(
              Effect.flatMap(call),
              Effect.scoped,
              Effect.provide(
                Layer.merge(transport, layerCallerContextClient(caller))
              )
            );
          if (preview === undefined && (yield* servesBackendInProcess)) {
            return yield* run(inProcessRpcProtocol);
          }
          const { audience, ...auth } = yield* authenticatedWorkspaceBackend;
          const target = preview
            ? yield* previewBackendTarget(audience, preview)
            : { url: audience };
          return yield* run(
            layerWorkspaceRpcProtocol({
              ...target,
              ...auth,
            }).pipe(Layer.provide(FetchHttpClient.layer))
          );
        }),
      }),
    }
  );

/**
 * Runs one backend call for this request: over a fresh or cacheable fetch, as
 * `policy` says, within its deadline, with any defect as an unavailable backend.
 */
export const withWorkspaceRpcClient = <A, E>(
  caller: AnonymousCaller,
  preview: WorkspacePreviewBinding | undefined,
  use: (client: WorkspaceRpcClient) => Effect.Effect<A, E>,
  policy: "standard" | "protected-reservation" | "availability" = "standard",
  previewDeadline?: Duration.Input
) =>
  Effect.suspend(() => {
    const scoped = currentPreviewFrontendRequest();
    if (scoped) {
      if (
        !scoped.isActive() ||
        (preview !== undefined && preview !== scoped.record.binding)
      ) {
        return failPreviewBackend({ reason: "authorization" });
      }
      return scoped.record.session.withClient(caller, use, previewDeadline);
    }
    // A binding copied out of a request cannot select the pilot client.
    if (preview && Object.hasOwn(preview, "installed"))
      return failPreviewBackend({ reason: "authorization" });

    const call = Effect.flatMap(WorkspaceRpcConnection, (connection) =>
      connection.use(caller, preview, use)
    ).pipe(
      Effect.provideService(FetchHttpClient.RequestInit, {
        cache: policy === "protected-reservation" ? "no-store" : undefined,
      }),
      Effect.catchDefect(
        (
          defect
        ): Effect.Effect<
          never,
          BackendUnavailable | PreviewBackendUnavailable
        > => {
          let causeName = "NonErrorDefect";
          if (Schema.isSchemaError(defect)) {
            causeName = "SchemaError";
          } else if (defect instanceof TypeError) {
            causeName = "TypeError";
          } else if (defect instanceof RangeError) {
            causeName = "RangeError";
          } else if (defect instanceof Error) {
            causeName = "Error";
          }
          const details = { reason: "protocol" as const, causeName };
          return preview
            ? failPreviewBackend(details)
            : Effect.logWarning("Workspace RPC defect", {
                reason: details.reason,
                causeType: causeName,
              }).pipe(
                Effect.andThen(
                  Effect.fail(new BackendUnavailable({ reason: "protocol" }))
                )
              );
        }
      )
    );
    if (preview) {
      return withPreviewBackendDeadline(
        call.pipe(
          Effect.catch(
            (error): Effect.Effect<never, E | PreviewBackendUnavailable> =>
              error instanceof BackendUnavailable
                ? failPreviewBackend({
                    reason: error.reason,
                    status: error.status,
                    causeName: error.causeName ?? "BackendUnavailable",
                  })
                : Effect.fail(error)
          )
        ),
        previewDeadline ?? "25 seconds"
      );
    }
    return policy === "availability"
      ? call.pipe(
          Effect.timeoutOrElse({
            duration: "25 seconds",
            orElse: () =>
              Effect.fail(new BackendUnavailable({ reason: "protocol" })),
          })
        )
      : call;
  });

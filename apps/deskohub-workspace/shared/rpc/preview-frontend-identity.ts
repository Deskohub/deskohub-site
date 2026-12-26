import "server-only";

import { GoogleIdToken } from "@deskohub/google-oidc";
import { previewFrontendProvider } from "@deskohub/workspace-cloud-run/preview-environment";
import {
  type PreviewStartupInput,
  snapshotPreviewStartup,
} from "@deskohub/workspace-cloud-run/preview-environment-binding";
import { previewProbeTarget } from "@deskohub/workspace-cloud-run/preview-probe-target";
import { BackendUnavailable } from "@deskohub/workspace-rpc";
import {
  Cause,
  Context,
  Effect,
  Layer,
  Predicate,
  type Redacted,
  Ref,
  type Scope,
} from "effect";
import { HttpClient } from "effect/http";

export interface PreviewFrontendIdentityDependencies {
  /** Loads this deployment's Vercel OIDC token when a mint starts. */
  readonly getSubjectToken: () => Promise<string>;
  /** Carries the STS and IAM Credentials requests, and nothing else. */
  readonly httpClient: HttpClient.HttpClient;
}

export interface PreviewFrontendIdentity {
  /** The deployment's ID token for the PR's tagged API, cached until expiry. */
  readonly authorization: Effect.Effect<
    Redacted.Redacted<string>,
    BackendUnavailable
  >;
  /** Drops the cached token only when it is exactly `rejectedToken`. */
  readonly invalidateAuthorization: (
    rejectedToken: Redacted.Redacted<string>
  ) => Effect.Effect<void>;
}

const unavailable = () => new BackendUnavailable({ reason: "authorization" });

/** The Google identity the approved binding assigns this deployment. */
export const frontendWorkloadIdentityProvider = `//iam.googleapis.com/${previewFrontendProvider}`;

const resolveIdentity = (input: PreviewStartupInput) => {
  const snapshot = snapshotPreviewStartup(input);
  if (!snapshot) return undefined;
  const target = previewProbeTarget({
    expected: snapshot.expected,
    deploymentOrigin: snapshot.deployment.origin,
    env: snapshot.env,
    databaseUrl: snapshot.databaseUrl,
  });
  if (!target) return undefined;
  return Object.freeze({
    serviceAccount: target.invoker,
    audience: target.audience,
    workloadIdentityProvider: frontendWorkloadIdentityProvider,
  });
};

/** Reads each own dependency once; undefined unless both are usable. */
export const frontendIdentityDependencies = (
  dependencies: PreviewFrontendIdentityDependencies
) => {
  if (
    !Object.hasOwn(dependencies, "getSubjectToken") ||
    !Object.hasOwn(dependencies, "httpClient")
  )
    return undefined;
  const { getSubjectToken, httpClient } = dependencies;
  return Predicate.isFunction(getSubjectToken) &&
    HttpClient.isHttpClient(httpClient)
    ? { getSubjectToken, httpClient }
    : undefined;
};

/**
 * Authorizes one Vercel preview deployment as its PR's frontend invoker. The
 * approved binding record, checked against this deployment's origin, Vercel
 * settings and database, is the only source of the identity; the caller
 * binds the result only to that PR's probe and RPC transport. Reads every
 * argument once, at the call. Sends nothing until `authorization` runs, and
 * then only through `httpClient`. Each run keeps its own token cache, so two
 * deployments of one PR never share a token, and refuses authorization once
 * its scope closes. Fails with authorization unavailable for any invalid,
 * unreadable or mismatched input or dependency, and never throws.
 */
export const previewFrontendIdentity = (
  input: PreviewStartupInput,
  dependencies: PreviewFrontendIdentityDependencies
): Effect.Effect<PreviewFrontendIdentity, BackendUnavailable, Scope.Scope> => {
  try {
    const identity = resolveIdentity(input);
    const injected = identity && frontendIdentityDependencies(dependencies);
    if (!identity || !injected) return Effect.fail(unavailable());
    const { getSubjectToken, httpClient } = injected;
    const request = Object.freeze({
      ...identity,
      getSubjectToken: () => getSubjectToken(),
    });
    return Effect.gen(function* () {
      const scope = yield* Effect.scope;
      // A private memo map, so no other build can hand this run its cache.
      const context = yield* Layer.buildWithMemoMap(
        GoogleIdToken.Default.pipe(
          Layer.provide(Layer.succeed(HttpClient.HttpClient, httpClient))
        ),
        Layer.makeMemoMapUnsafe(),
        scope
      );
      const tokens = Context.get(context, GoogleIdToken);
      const open = yield* Ref.make(true);
      // Added last, so it runs first when the scope closes.
      yield* Effect.addFinalizer(() => Ref.set(open, false));
      const whileOpen = <A>(effect: Effect.Effect<A, BackendUnavailable>) =>
        Effect.flatMap(Ref.get(open), (isOpen) =>
          isOpen ? effect : Effect.fail(unavailable())
        );
      const authorization = whileOpen(
        tokens.get(request).pipe(Effect.mapError(unavailable))
      ).pipe(
        Effect.tap(() => whileOpen(Effect.void)),
        // A closing scope interrupts its in-flight mint. That, and any
        // defect, is a refusal; the caller's own interruption stays one.
        Effect.catchCause((cause) =>
          Cause.hasInterruptsOnly(cause)
            ? whileOpen(Effect.failCause(cause))
            : Effect.fail(unavailable())
        )
      );
      return Object.freeze({
        authorization,
        invalidateAuthorization: (rejectedToken: Redacted.Redacted<string>) =>
          tokens
            .evict(identity, rejectedToken)
            .pipe(Effect.catchDefect(() => Effect.void)),
      });
    }).pipe(Effect.catchDefect(() => Effect.fail(unavailable())));
  } catch {
    return Effect.fail(unavailable());
  }
};

import "server-only";

import {
  type PreviewStartupInput,
  snapshotPreviewStartup,
} from "@deskohub/workspace-cloud-run/preview-environment-binding";
import { previewFrontendRoute } from "@deskohub/workspace-cloud-run/preview-frontend-route";
import {
  type PreviewProbeFailure,
  type PreviewProbeTransport,
  PreviewProbeTransportService,
  preparePreviewRpcTarget,
} from "@deskohub/workspace-cloud-run/preview-probe-exchange";
import { previewProbeTarget } from "@deskohub/workspace-cloud-run/preview-probe-target";
import { Effect, Predicate } from "effect";
import {
  type PreviewCacheReceiverDependencies,
  previewCacheReceiver,
} from "./preview-cache-receiver";

export interface PreviewFrontendStartupDependencies
  extends PreviewCacheReceiverDependencies {
  /** Sends every probe to the tagged API. It owns authentication. */
  readonly send: PreviewProbeTransport;
}

/** The options for one preview RPC call to the verified tagged API. */
export type PreviewRpcTarget = Effect.Success<
  ReturnType<typeof preparePreviewRpcTarget>
>;

export interface PreviewFrontendStartup {
  /** Answers the deployment's probe route with a fresh API proof. */
  readonly probe: (request: Request) => Promise<Response>;
  /** Receives the PR worker's cache invalidations. */
  readonly receive: (request: Request) => Effect.Effect<Response>;
  /** Each run verifies the tagged API afresh before giving RPC options. */
  readonly rpcTarget: Effect.Effect<PreviewRpcTarget, PreviewProbeFailure>;
}

/** Reads each dependency once; undefined unless all of them are functions. */
const snapshotDependencies = (
  dependencies: PreviewFrontendStartupDependencies
) => {
  if (
    !["send", "googleIdentityKeys", "expireTag", "expirePath"].every((key) =>
      Object.hasOwn(dependencies, key)
    )
  )
    return undefined;
  const { send, googleIdentityKeys, expireTag, expirePath } = dependencies;
  return [send, googleIdentityKeys, expireTag, expirePath].every(
    Predicate.isFunction
  )
    ? { send, googleIdentityKeys, expireTag, expirePath }
    : undefined;
};

/**
 * Binds a PR's Vercel preview deployment to its approved backend once, at
 * startup. The binding record is the only source of the expected target and
 * the approved deployment; the local Vercel settings and database URL can
 * only disqualify it. Reads every argument once and keeps private copies, so
 * later changes to the arguments reach nothing. Offline: sends nothing until
 * a returned handler runs, and only ever through `send`. Returns undefined
 * for any invalid, unreadable or missing input or dependency, or any local
 * mismatch, and never throws.
 */
export const previewFrontendStartup = (
  input: PreviewStartupInput,
  dependencies: PreviewFrontendStartupDependencies
): PreviewFrontendStartup | undefined => {
  try {
    const snapshot = snapshotPreviewStartup(input);
    const injected = snapshotDependencies(dependencies);
    if (!snapshot || !injected) return undefined;
    const { expected, deployment, env, databaseUrl } = snapshot;
    const frontend = Object.freeze({
      expected,
      deploymentOrigin: deployment.origin,
      env,
      databaseUrl,
    });
    if (!previewProbeTarget(frontend)) return undefined;
    const { send, ...receiverDependencies } = injected;
    return Object.freeze({
      probe: previewFrontendRoute(frontend, send),
      receive: previewCacheReceiver(snapshot, receiverDependencies),
      rpcTarget: preparePreviewRpcTarget(frontend).pipe(
        Effect.provideService(PreviewProbeTransportService, send)
      ),
    });
  } catch {
    return undefined;
  }
};

import "server-only";

import { AsyncLocalStorage } from "node:async_hooks";
import { isMatchingSecret } from "@deskohub/secret-comparison";
import { Config, Effect, Option, Predicate, Redacted } from "effect";
import type { PreviewFrontendSession } from "./preview-frontend-session";
import type { WorkspacePreviewBinding } from "./workspace-backend-preview.server";

type ProbeAccess = (request: Request) => boolean;

const readBypass = Config.option(
  Config.Redacted("VERCEL_AUTOMATION_BYPASS_SECRET")
).pipe(Effect.orElseSucceed(() => Option.none()));

const probeAccess =
  (configured: Effect.Success<typeof readBypass>): ProbeAccess =>
  (request) => {
    const presented = request.headers.get("x-vercel-protection-bypass");
    return (
      presented !== null &&
      presented.length > 0 &&
      Option.isSome(configured) &&
      isMatchingSecret(presented, Redacted.value(configured.value))
    );
  };

export const readPreviewProbeAccess = Effect.map(readBypass, probeAccess);

// An installation only supports an explicit mock provider on a protected
// preview. Never resolve a fallback provider from a later request.
const configuredForMockCheckout = Effect.gen(function* () {
  const host = yield* Config.String("VERCEL_ENV");
  const stage = yield* Config.String("WORKSPACE_DEPLOYMENT_STAGE").pipe(
    Config.withDefault("")
  );
  if (host !== "preview" || (stage && stage !== "preview")) return false;
  if ((yield* Config.String("WORKSPACE_PAYMENT_PROVIDER")) !== "mock")
    return false;
  const { vercelHostStage } = yield* Effect.promise(() => import("@/env"));
  return vercelHostStage !== "production";
}).pipe(Effect.catchCause(() => Effect.succeed(false)));

/** Both decisions belong to the same deployment. Retain no raw settings. */
export const readPreviewFrontendSettings = Effect.gen(function* () {
  const bypass = yield* readBypass;
  return {
    probeAuthorized: probeAccess(bypass),
    mockCheckout:
      Option.isSome(bypass) &&
      Redacted.value(bypass.value).trim().length > 0 &&
      (yield* configuredForMockCheckout),
  };
});

interface Installation {
  readonly probeAuthorized: ProbeAccess;
  readonly mockCheckout: boolean;
  readonly session: PreviewFrontendSession;
  readonly isActive: () => boolean;
  readonly publicOrigin: string;
  readonly binding: WorkspacePreviewBinding;
}

interface PreviewRequest {
  readonly record: Installation;
  readonly isActive: () => boolean;
}

const installations = new WeakMap<PreviewFrontendSession, Installation>();
const requests = new AsyncLocalStorage<PreviewRequest>();

export const registerPreviewFrontendSession = (
  session: PreviewFrontendSession,
  metadata: Omit<Installation, "session">
): void => {
  installations.set(session, Object.freeze({ ...metadata, session }));
};

export const currentPreviewFrontendRequest = () => requests.getStore();

// Capture the lifetime before waiting for a probe, credentials or a body.
// Outside an HTTP request the session itself owns the operation.
export const previewOperationActive = (session: PreviewFrontendSession) => {
  const record = installations.get(session);
  const request = requests.getStore();
  if (!record || (request && request.record !== record)) return () => false;
  return (request ?? record).isActive;
};

/** Only a registered, open session on its own deployment can enter. */
export const runWithPreviewFrontendRequest = <A>(
  session: PreviewFrontendSession,
  request: Request,
  run: () => Promise<A>
): Promise<A> | undefined => {
  const record = installations.get(session);
  const parent = requests.getStore();
  if (
    !record?.isActive() ||
    !Predicate.isFunction(run) ||
    (parent && (parent.record !== record || !parent.isActive()))
  )
    return;
  try {
    if (!(request instanceof Request)) return;
    const url = URL.parse(request.url);
    if (
      url?.protocol !== "https:" ||
      url.username ||
      url.password ||
      url.origin !== record.publicOrigin
    )
      return;
  } catch {
    return;
  }

  // Async work can outlive a response. Keep a closed scope visible to it
  // so a late call cannot use a different backend from ambient config.
  let open = true;
  const scope = Object.freeze({
    record,
    isActive: () => open && (parent ?? record).isActive(),
  });
  return requests.run(scope, async () => {
    try {
      return await run();
    } finally {
      open = false;
    }
  });
};

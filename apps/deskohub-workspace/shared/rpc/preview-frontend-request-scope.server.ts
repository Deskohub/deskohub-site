import "server-only";

import { AsyncLocalStorage } from "node:async_hooks";
import { isMatchingSecret } from "@deskohub/secret-comparison";
import { Config, Effect, Option, Predicate, Redacted } from "effect";
import type { PreviewFrontendSession } from "./preview-frontend-session";
import type { WorkspacePreviewBinding } from "./workspace-backend-preview.server";

type ProbeAccess = (request: Request) => boolean;

/** Read under the frontend host's configuration. Keep the value out of the installation record. */
export const readPreviewProbeAccess: Effect.Effect<ProbeAccess> = Config.option(
  Config.Redacted("VERCEL_AUTOMATION_BYPASS_SECRET")
).pipe(
  Effect.map(
    (configured): ProbeAccess =>
      (request) => {
        const presented = request.headers.get("x-vercel-protection-bypass");
        return (
          presented !== null &&
          presented.length > 0 &&
          Option.isSome(configured) &&
          isMatchingSecret(presented, Redacted.value(configured.value))
        );
      }
  ),
  Effect.orElseSucceed(() => () => false)
);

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

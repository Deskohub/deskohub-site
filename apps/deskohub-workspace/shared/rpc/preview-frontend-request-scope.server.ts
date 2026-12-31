import "server-only";

import { AsyncLocalStorage } from "node:async_hooks";
import { isMatchingSecret } from "@deskohub/secret-comparison";
import { ownDataFields } from "@deskohub/workspace-cloud-run/data-fields";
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

/**
 * Next.js evaluates server modules once for `instrumentation.ts` and again
 * for the app bundles. Every copy must see the same installations and the same
 * request context, or a request served by one copy would look ordinary to
 * another. So both live on `globalThis`, once per realm, in a slot that cannot
 * be replaced.
 *
 * The state names no current deployment or request: a record is reachable only
 * with its own session, and a scope only from inside its request.
 */
const scopeStateKey = Symbol.for(
  "@deskohub-workspace/preview-frontend-request-scope"
);

// Raise this when `Installation` or `PreviewRequest` changes shape, so copies
// from different builds refuse each other.
const scopeStateVersion = 1;

interface ScopeState {
  readonly installations: WeakMap<PreviewFrontendSession, Installation>;
  readonly requests: AsyncLocalStorage<PreviewRequest>;
}

// The immutable descriptor lets a bundle reuse its checked copy. Don't
// cache absence. Another bundle can install a session after the first read.
let checkedState: ScopeState | undefined;

const compatibleSlot = (
  slot: PropertyDescriptor
): slot is { readonly value: ScopeState } => {
  if (slot.writable || slot.configurable || !Object.hasOwn(slot, "value"))
    return false;
  const state: unknown = slot.value;
  if (!Predicate.isObject(state) || !Object.isFrozen(state)) return false;
  const fields = ownDataFields(state);
  return (
    fields?.version === scopeStateVersion &&
    fields.installations instanceof WeakMap &&
    fields.requests instanceof AsyncLocalStorage
  );
};

const existingScopeState = (): ScopeState | undefined => {
  if (checkedState) return checkedState;
  const slot = Object.getOwnPropertyDescriptor(globalThis, scopeStateKey);
  if (!slot) return;
  if (!compatibleSlot(slot)) {
    // Returning undefined here would select the ordinary deployment.
    throw new Error("The shared preview request state is incompatible");
  }
  checkedState = slot.value;
  return checkedState;
};

// Only a verified installation creates the state.
const installScopeState = (): ScopeState => {
  const existing = existingScopeState();
  if (existing) return existing;
  const state: ScopeState = {
    installations: new WeakMap(),
    requests: new AsyncLocalStorage(),
  };
  Object.defineProperty(globalThis, scopeStateKey, {
    value: Object.freeze({ version: scopeStateVersion, ...state }),
  });
  return state;
};

export const registerPreviewFrontendSession = (
  session: PreviewFrontendSession,
  metadata: Omit<Installation, "session">
): void => {
  installScopeState().installations.set(
    session,
    Object.freeze({ ...metadata, session })
  );
};

export const currentPreviewFrontendRequest = () =>
  existingScopeState()?.requests.getStore();

// Capture the lifetime before waiting for a probe, credentials or a body.
// Outside an HTTP request the session itself owns the operation.
export const previewOperationActive = (session: PreviewFrontendSession) => {
  const state = existingScopeState();
  const record = state?.installations.get(session);
  const request = state?.requests.getStore();
  if (!record || (request && request.record !== record)) return () => false;
  return (request ?? record).isActive;
};

// A cold host can reject a request for another deployment before it asks
// for an identity. Check the URL again against the verified session on entry.
export const matchesPreviewFrontendRequest = (
  request: Request,
  publicOrigin: string | undefined
) => {
  if (!publicOrigin) return false;
  const parent = currentPreviewFrontendRequest();
  if (
    parent &&
    (!parent.isActive() || parent.record.publicOrigin !== publicOrigin)
  )
    return false;
  try {
    if (!(request instanceof Request)) return false;
    const url = URL.parse(request.url);
    return (
      url?.protocol === "https:" &&
      !url.username &&
      !url.password &&
      url.origin === publicOrigin
    );
  } catch {
    return false;
  }
};

/** Only a registered, open session on its own deployment can enter. */
export const runWithPreviewFrontendRequest = <A>(
  session: PreviewFrontendSession,
  request: Request,
  run: () => Promise<A>
): Promise<A> | undefined => {
  const state = existingScopeState();
  const record = state?.installations.get(session);
  const parent = state?.requests.getStore();
  if (
    !state ||
    !record?.isActive() ||
    !Predicate.isFunction(run) ||
    (parent && parent.record !== record) ||
    !matchesPreviewFrontendRequest(request, record.publicOrigin)
  )
    return;
  // Async work can outlive a response. Keep a closed scope visible to it
  // so a late call cannot use a different backend from ambient config.
  let open = true;
  const scope = Object.freeze({
    record,
    isActive: () => open && (parent ?? record).isActive(),
  });
  return state.requests.run(scope, async () => {
    try {
      return await run();
    } finally {
      open = false;
    }
  });
};

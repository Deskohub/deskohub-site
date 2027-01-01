import "server-only";

import { CurrentAdministrationCaller } from "@deskohub/workspace-admin-api";
import type { StandardSchemaV1 } from "@standard-schema/spec";
import { Data, Effect, Layer, Option, Predicate, Result } from "effect";
import { notFound } from "next/navigation";
import { connection } from "next/server";
import type {
  FlattenedValidationErrors,
  ValidationErrors,
} from "next-safe-action";
import type { SingleInputActionFn } from "next-safe-action/hooks";
import { AdministrationActionLog } from "@/features/admin-cli/administration-action-log.service";
import {
  type AdministrationRpcChange,
  recordAdministrationAction,
} from "@/features/admin-cli/administration-action-record.server";
import type { AdministrationPath } from "@/features/administration/administration-href";
import type { Locale } from "@/features/i18n";
import { revalidateLocalizedPath } from "@/features/i18n/server/revalidate-localized-path";
import type { QueuePublisher } from "@/shared/backend/queue/queue-publisher";
import { VercelQueuePublisher } from "@/shared/backend/queue/vercel-queue-publisher";
import {
  defineWorkspaceAction,
  type WorkspaceActionContext,
  type WorkspaceActionFailureCopy,
  type WorkspaceActionOptions,
} from "@/shared/backend/workspace-action";
import {
  runWorkspaceEffect,
  runWorkspaceEffectOrElse,
} from "@/shared/backend/workspace-effect";
import { withAdministrationBackend } from "@/shared/rpc/administration-transport.server";
import { currentPreviewFrontendRequest } from "@/shared/rpc/preview-frontend-request-scope.server";
import { administrationBackend } from "@/shared/rpc/workspace-backend-preview.server";
import type { WorkspaceRpcClient } from "@/shared/rpc/workspace-rpc-client.server";
import {
  PublicSafeActionError,
  type SafeActionFailure,
} from "@/shared/utils/safe-action-client";
import { CurrentAdministrator } from "../backend/current-administrator";
import {
  type AdministratorUnauthorizedError,
  administratorUnauthorized,
  authorizeAdministratorPage,
  redirectToAdministratorSignIn,
  requireAdministratorAuthorization,
} from "./administrator-authorization.server";

/**
 * The record an administration page shows doesn't exist. A page query fails
 * with it to answer the request with the ordinary 404.
 */
export class AdministrationRecordNotFound extends Data.TaggedError(
  "AdministrationRecordNotFound"
) {}

const isAdministrationRecordNotFound = Predicate.isTagged(
  "AdministrationRecordNotFound"
);

/**
 * The administration action couldn't be recorded, so it didn't run. It is
 * the runtime's failure, not the handler's, so it reads as the action's
 * fallback copy.
 */
class AdministrationActionUnrecorded extends Data.TaggedError(
  "AdministrationActionUnrecorded"
)<{
  readonly cause: unknown;
}> {}

/** Next.js refused to revalidate a page a successful action changed. */
class AdministrationRevalidationError extends Data.TaggedError(
  "AdministrationRevalidationError"
)<{
  readonly cause: unknown;
}> {}

/** A cache refresh a successful action asked for could not start. */
class AdministrationRefreshError extends Data.TaggedError(
  "AdministrationRefreshError"
)<{
  readonly cause: unknown;
}> {}

const actingAs = <R, LE>(
  capabilities: Layer.Layer<R, LE, CurrentAdministrator | QueuePublisher>,
  administrator: CurrentAdministrator["Service"]
) =>
  Layer.provideMerge(
    capabilities,
    Layer.merge(
      Layer.succeed(CurrentAdministrator, administrator),
      VercelQueuePublisher
    )
  );

/**
 * Acts as the administrator through the Admin UI channel, so a handler that
 * records provenance or scopes requests reads the same caller the
 * administration API provides.
 */
const callingFromAdminUi = <R, LE>(
  capabilities: Layer.Layer<
    R,
    LE,
    CurrentAdministrator | CurrentAdministrationCaller | QueuePublisher
  >,
  administrator: CurrentAdministrator["Service"]
) =>
  Layer.provideMerge(
    capabilities,
    Layer.mergeAll(
      Layer.succeed(CurrentAdministrator, administrator),
      Layer.succeed(CurrentAdministrationCaller, {
        actor: administrator,
        channel: { _tag: "AdminUi" },
      }),
      VercelQueuePublisher
    )
  );

interface InstalledAdministrationPage<A> {
  readonly locale: Locale;
  /** Only protected backend reads. The API checks the caller for each operation. */
  readonly query: (client: WorkspaceRpcClient) => Effect.Effect<A, unknown>;
}

const runInstalledPage = async <A>(
  operation: string,
  { locale, query }: InstalledAdministrationPage<A>
): Promise<A> => {
  await connection();
  const answer = await withAdministrationBackend(locale, query).pipe(
    Effect.map((value) => ({ kind: "ready", value }) as const),
    Effect.catchIf(Predicate.isTagged("CallerUnauthenticated"), () =>
      Effect.succeed({ kind: "signed-out" } as const)
    ),
    Effect.catchIf(
      (failure) =>
        Predicate.isTagged(failure, "CallerForbidden") ||
        isAdministrationRecordNotFound(failure),
      () => Effect.succeed({ kind: "not-found" } as const)
    ),
    runWorkspaceEffect(operation, { boundary: "route" })
  );
  if (answer.kind === "signed-out") return redirectToAdministratorSignIn();
  if (answer.kind === "not-found") notFound();
  return answer.value;
};

/**
 * Runs an administration page's query as the administrator the page gate
 * authorized. The gate runs once per request, so every loader of a page
 * shares one session read; a signed-out visitor goes to sign-in and an
 * account without the grant gets the ordinary 404. A query that fails with
 * {@link AdministrationRecordNotFound} answers with the 404 too.
 */
export const runAdministrationPage = async <A, E, R, LE>(
  operation: string,
  query: Effect.Effect<
    A,
    E | AdministrationRecordNotFound,
    R | CurrentAdministrator
  >,
  capabilities: Layer.Layer<R, LE, CurrentAdministrator | QueuePublisher>,
  installed?: InstalledAdministrationPage<NoInfer<A>>
): Promise<A> => {
  if (installed && currentPreviewFrontendRequest() !== undefined)
    return runInstalledPage(operation, installed);
  const administrator = await authorizeAdministratorPage();
  const found = await query.pipe(
    Effect.map(Option.some),
    Effect.catchIf(isAdministrationRecordNotFound, () => Effect.succeedNone),
    Effect.provide(actingAs(capabilities, administrator)),
    runWorkspaceEffect(operation, { boundary: "route" })
  );
  if (Option.isNone(found)) notFound();
  return found.value;
};

export interface AdministrationActionOptions<
  S extends StandardSchemaV1,
  A,
  E,
  R,
  LE,
  InstalledFailure = never,
> extends WorkspaceActionOptions<S> {
  /** Copy for the runtime's own failures, from the area's catalog. */
  readonly failureCopy: WorkspaceActionFailureCopy;
  /**
   * What the action's record says it changes, which `administrationRpcChange`
   * answers for the RPC the handler calls when the Workspace backend runs the
   * operation. The RPC's classification decides whether it is a read, so no
   * action can call its own change one.
   */
  readonly change: (
    input: StandardSchemaV1.InferOutput<S>,
    context: WorkspaceActionContext<S>
  ) => AdministrationRpcChange;
  /** Opt in only with a protected RPC. The API owns authorization and the audit log. */
  readonly installed?: (
    input: StandardSchemaV1.InferOutput<S>,
    context: WorkspaceActionContext<S>,
    client: WorkspaceRpcClient
  ) => Effect.Effect<NoInfer<A>, InstalledFailure>;
  /** What the handler needs besides the acting administrator and caller. */
  readonly capabilities: Layer.Layer<
    R,
    LE,
    CurrentAdministrator | CurrentAdministrationCaller | QueuePublisher
  >;
  /**
   * The public message for a failure, in the action's locale, or undefined to
   * keep it private and show `fallback`. It also words a caller who isn't an
   * administrator, unless `unauthorizedResult` answers them.
   */
  readonly publicFailure?: (
    failure: E | LE | InstalledFailure | AdministratorUnauthorizedError,
    locale: Locale
  ) => string | undefined;
  /**
   * The result for a caller who isn't an administrator, for a client that
   * reads refusals as data. Without it, the refusal is a failure.
   */
  readonly unauthorizedResult?: A;
  /**
   * The administration pages a successful run changed. They are revalidated
   * in every locale after the action settles, outside its fiber: a fiber
   * resumed by a database callback can run under another request's Next.js
   * work store, where `revalidatePath` throws because that request is
   * rendering. If Next.js refuses one, the action answers with
   * `failureCopy.unexpected`, although the change itself was made.
   */
  readonly revalidates?: (
    input: StandardSchemaV1.InferOutput<S>,
    result: A
  ) => readonly AdministrationPath[];
  /**
   * Starts refreshing what a successful run made stale besides its pages,
   * such as a tagged data cache. It runs after the action settles, outside its
   * fiber, for the same reason as `revalidates`. A refresh is best effort: if
   * it throws, the failure is logged and the action still succeeds.
   */
  readonly refreshes?: (
    input: StandardSchemaV1.InferOutput<S>,
    result: A
  ) => void;
}

type AdministrationValidationErrors<S extends StandardSchemaV1> =
  FlattenedValidationErrors<ValidationErrors<S>>;

/** An operator action, as the Admin UI calls it. */
type AdministrationAction<S extends StandardSchemaV1, A> = SingleInputActionFn<
  string,
  S,
  AdministrationValidationErrors<S>,
  A
>;

interface SettledAdministrationAction<A> {
  readonly result: A;
  readonly locale: Locale;
  readonly revalidates: readonly AdministrationPath[];
  readonly refresh: () => void;
}

/**
 * Applies what a successful run changed. It runs synchronously in the
 * action's own async context, so Next.js sees the request that ran the action.
 */
const applySettledChanges = <A>({
  refresh,
  revalidates,
}: SettledAdministrationAction<A>) => ({
  refreshed: Result.try({
    try: refresh,
    catch: (cause) => new AdministrationRefreshError({ cause }),
  }),
  revalidated: Result.try({
    try: () => {
      for (const path of revalidates) revalidateLocalizedPath(path);
    },
    catch: (cause) => new AdministrationRevalidationError({ cause }),
  }),
});

const unrecorded = (cause: unknown) =>
  new AdministrationActionUnrecorded({ cause });

/**
 * Records the change around `effect` when this process runs the operation.
 * When the Workspace backend does, its administrator gate records it, so a
 * change has one row wherever it runs. The row comes first: if it can't be
 * written, nothing runs.
 */
const recorded = Effect.fnUntraced(function* <A, E, R>(
  { change }: AdministrationRpcChange,
  effect: Effect.Effect<A, E, R>
) {
  if (Option.isNone(change)) return yield* effect;
  const { transport } = yield* administrationBackend.pipe(
    Effect.mapError(unrecorded)
  );
  if (transport !== "local") return yield* effect;
  return yield* recordAdministrationAction(
    change.value,
    effect,
    Effect.mapError(unrecorded)
  ).pipe(
    Effect.provide(
      Layer.catch(AdministrationActionLog.Live, (cause) =>
        Layer.effect(AdministrationActionLog, Effect.fail(unrecorded(cause)))
      )
    )
  );
});

/**
 * Defines an operator action of the Admin UI. The handler runs only for an
 * administrator: anyone else fails closed, without a redirect, before the
 * handler or its capabilities start. The handler acts as that
 * `CurrentAdministrator`, called through the Admin UI channel as
 * `CurrentAdministrationCaller`, its failures are worded through `publicFailure`,
 * and the pages and caches it changed are refreshed after it settles. A
 * change is recorded before it runs, and how it ended after.
 */
export const defineAdministrationAction = <
  S extends StandardSchemaV1,
  A,
  E extends SafeActionFailure,
  R,
  LE extends SafeActionFailure,
  InstalledFailure extends SafeActionFailure = never,
>(
  options: AdministrationActionOptions<S, A, E, R, LE, InstalledFailure>,
  handler: (
    input: StandardSchemaV1.InferOutput<S>,
    context: WorkspaceActionContext<S>
  ) => Effect.Effect<
    A,
    E,
    R | CurrentAdministrator | CurrentAdministrationCaller
  >
) => {
  const {
    capabilities,
    change,
    installed,
    publicFailure,
    refreshes,
    revalidates,
    unauthorizedResult,
    ...workspaceOptions
  } = options;

  const toPublicFailure =
    (locale: Locale) =>
    (
      failure:
        | E
        | LE
        | InstalledFailure
        | AdministratorUnauthorizedError
        | AdministrationActionUnrecorded
        | PublicSafeActionError
    ) => {
      if (
        failure instanceof PublicSafeActionError ||
        failure instanceof AdministrationActionUnrecorded
      ) {
        return failure;
      }
      const message = publicFailure?.(failure, locale);
      return message === undefined
        ? failure
        : new PublicSafeActionError({ message, cause: failure });
    };

  const action = defineWorkspaceAction(workspaceOptions, (input, context) => {
    const settle = (
      run: Effect.Effect<
        A,
        | E
        | LE
        | InstalledFailure
        | AdministratorUnauthorizedError
        | AdministrationActionUnrecorded
        | PublicSafeActionError
      >
    ) =>
      run.pipe(
        Effect.map(
          (result): SettledAdministrationAction<A> => ({
            result,
            locale: context.locale,
            revalidates: revalidates?.(input, result) ?? [],
            refresh: () => refreshes?.(input, result),
          })
        ),
        Effect.catchFilter(
          (failure) =>
            unauthorizedResult !== undefined &&
            Predicate.isTagged(failure, "AdministratorUnauthorizedError")
              ? Result.succeed(unauthorizedResult)
              : Result.fail(failure),
          (result) =>
            Effect.succeed<SettledAdministrationAction<A>>({
              result,
              locale: context.locale,
              revalidates: [],
              refresh: () => undefined,
            })
        ),
        Effect.mapError(toPublicFailure(context.locale))
      );

    if (installed && currentPreviewFrontendRequest() !== undefined) {
      return withAdministrationBackend(context.locale, (client) =>
        settle(
          installed(input, context, client).pipe(
            Effect.mapError((failure) =>
              Predicate.isTagged(failure, "CallerUnauthenticated") ||
              Predicate.isTagged(failure, "CallerForbidden")
                ? administratorUnauthorized()
                : failure
            )
          )
        )
      );
    }

    return settle(
      requireAdministratorAuthorization.pipe(
        Effect.flatMap((administrator) =>
          recorded(change(input, context), handler(input, context)).pipe(
            Effect.provide(callingFromAdminUi(capabilities, administrator))
          )
        )
      )
    );
  });

  const administrationAction: AdministrationAction<S, A> = async (input) => {
    const settled = await action(input);
    if (settled.data === undefined) return settled;
    const { data } = settled;

    const { refreshed, revalidated } = applySettledChanges(data);
    if (Result.isFailure(refreshed) || Result.isFailure(revalidated)) {
      await Effect.gen(function* () {
        if (Result.isFailure(refreshed)) {
          yield* Effect.logWarning("Administration cache refresh failed").pipe(
            Effect.annotateLogs({ error: refreshed.failure })
          );
        }
        if (Result.isFailure(revalidated)) {
          yield* Effect.logError("Action failed").pipe(
            Effect.annotateLogs({ error: revalidated.failure })
          );
        }
      }).pipe(
        // The change was made, so logging must not change the answer.
        runWorkspaceEffectOrElse(workspaceOptions.operation, {
          boundary: "action",
          failureCode: "administration_settlement_log_failed",
          orElse: () => undefined,
        })
      );
    }
    if (Result.isFailure(revalidated)) {
      return {
        serverError: workspaceOptions.failureCopy.unexpected(
          {},
          { locale: data.locale }
        ),
      };
    }
    return { ...settled, data: data.result };
  };
  return administrationAction;
};

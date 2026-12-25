import { expect, mock, test } from "bun:test";
import { testEmailAddress } from "@deskohub/test-email";
import {
  AdministrationInstant,
  AdministrationProviderCredentialId,
  AdministrationStandaloneAccessCodeAttemptId,
  AdministrationStandaloneAccessCodeName,
  AdministrationStandaloneAccessCodePin,
  AdministrationWorkspaceSiteLocalWholeHourDateTime,
  CurrentAdministrationCaller,
} from "@deskohub/workspace-admin-api";
import { customerAccountIdSchema } from "@deskohub/workspace-domain/features/account/customer-account";
import {
  Caller,
  CallerContext,
  CallerForbidden,
  layerCallerContextClient,
  RequireAdministrator,
  StandaloneAccessCodeRpcs,
} from "@deskohub/workspace-rpc";
import { ConfigProvider, Effect, Layer, Option, Schema } from "effect";
import { RpcTest } from "effect/rpc";
import { WorkspaceDatabase } from "../../db/database.service";
import {
  databaseClient,
  databasePostgresLayer,
} from "../../db/database-client";
import { inMemoryAdministrationActionLog } from "../../shared/testing/administration-action-log-fixtures";
import {
  capturedCloudLog,
  databaseFailure,
  databaseFailureCauses,
  expectFailureLogged,
} from "../../shared/testing/cloud-log-fixtures";
import { CallerContextLive } from "../../workspace-rpc-handlers";
import {
  RequireAdministratorLive,
  WorkspaceSessionAuthority,
} from "../account/auth/rpc-session";
import { AccountRoleGrants } from "../administrators/backend/account-role-grants.service";
import { ReviewAccounts } from "../review-accounts/backend/review-accounts.repository";
import {
  StandaloneAccessCodeAdministration,
  StandaloneAccessCodeCreationError,
} from "./backend/standalone-access-code-administration.service";
import {
  StandaloneAccessCodeRpcHandlers,
  standaloneAccessCodeRpcHandlersWith,
} from "./standalone-access-code-rpc-handlers";

/** The handlers over the services each test provides. */
const StandaloneAccessCodeRpcHandlersOver = Layer.unwrap(
  Effect.map(StandaloneAccessCodeAdministration, (service) =>
    standaloneAccessCodeRpcHandlersWith((effect) =>
      Effect.provideService(effect, StandaloneAccessCodeAdministration, service)
    )
  )
);

const actionLog = inMemoryAdministrationActionLog();

const actor = {
  accountId: Schema.decodeSync(customerAccountIdSchema)("synthetic-admin"),
  email: testEmailAddress("standalone-access-code-admin"),
};

const attemptId = Schema.decodeSync(
  AdministrationStandaloneAccessCodeAttemptId
)("01980000-0000-7000-8000-000000000042");
const name = Schema.decodeSync(AdministrationStandaloneAccessCodeName)(
  "Booth A"
);
const siteHour = Schema.decodeSync(
  AdministrationWorkspaceSiteLocalWholeHourDateTime
);
const request = {
  attemptId,
  name,
  startsAt: siteHour("2026-09-10T10:00"),
  endsAt: siteHour("2026-09-10T12:00"),
};

const createdOutcome = {
  outcome: "created" as const,
  attemptId,
  providerCredentialId: Schema.decodeSync(AdministrationProviderCredentialId)(
    "fixture-pin-id"
  ),
  name,
  startsAt: request.startsAt,
  endsAt: request.endsAt,
  issuedAt: AdministrationInstant.make("2026-09-10T09:00:00.000Z"),
  pin: Schema.decodeSync(AdministrationStandaloneAccessCodePin)("7654321"),
};

const asAdministrator = Layer.succeed(RequireAdministrator, (effect) =>
  Effect.provideService(effect, CurrentAdministrationCaller, {
    actor,
    channel: { _tag: "AdminUi" },
  })
);
const asCustomer = Layer.succeed(RequireAdministrator, () =>
  Effect.fail(new CallerForbidden())
);

const caller = {
  correlationId: crypto.randomUUID(),
  locale: "cs-CZ",
  clientAddress: Option.none(),
  userAgent: Option.none(),
} as const;

const run = <A, E>(
  gate: Layer.Layer<RequireAdministrator>,
  create: StandaloneAccessCodeAdministration["Service"]["create"],
  use: (
    create: (
      payload: typeof request & {
        readonly providerCredentialRemovedAttemptId?: typeof attemptId;
      }
    ) => Effect.Effect<unknown, unknown>
  ) => Effect.Effect<A, E>
) =>
  Effect.runPromise(
    RpcTest.makeClient(StandaloneAccessCodeRpcs).pipe(
      Effect.flatMap((client) =>
        use((payload) =>
          client["AdminAccess.createStandaloneAccessCode"](payload)
        )
      ),
      Effect.scoped,
      Effect.provide(
        StandaloneAccessCodeRpcHandlersOver.pipe(
          Layer.provideMerge(gate),
          Layer.provideMerge(
            // The group's CallerContext resolves the caller; here it is fixed.
            Layer.merge(
              Layer.succeed(CallerContext, (effect) =>
                Effect.provideService(effect, Caller, caller)
              ),
              layerCallerContextClient(caller)
            )
          ),
          Layer.provide(
            Layer.succeed(StandaloneAccessCodeAdministration, { create })
          )
        )
      )
    )
  );

test("creates as the gate's administrator and records the caller's channel", async () => {
  const create = mock<StandaloneAccessCodeAdministration["Service"]["create"]>(
    () => Effect.succeed(createdOutcome)
  );
  const result = await run(asAdministrator, create, (createCode) =>
    createCode({ ...request, providerCredentialRemovedAttemptId: attemptId })
  );

  expect(result).toEqual({
    result: { status: "succeeded", outcome: createdOutcome },
    invalidated: [],
  });
  expect(create).toHaveBeenCalledTimes(1);
  expect(create.mock.calls[0]?.[0]).toEqual({
    attemptId,
    actor,
    source: "admin-ui",
    request: { name, startsAt: request.startsAt, endsAt: request.endsAt },
    providerCredentialRemovedAttemptId: attemptId,
  });
});

test("answers a provider rejection as a failed creation", async () => {
  const create = mock(() =>
    Effect.fail(
      new StandaloneAccessCodeCreationError({
        attemptId,
        outcome: "rejected",
        message: "provider rejected",
      })
    )
  );
  const result = await run(asAdministrator, create, (createCode) =>
    createCode(request)
  );
  expect(result).toEqual({
    result: { status: "failed", outcome: { outcome: "rejected" } },
    invalidated: [],
  });
});

test("carries the cleanup target of an ambiguous attempt", async () => {
  const cleanupTarget = { attemptId, name };
  const create = mock(() =>
    Effect.fail(
      new StandaloneAccessCodeCreationError({
        attemptId,
        outcome: "ambiguous",
        cleanupTarget,
        message: "ambiguous",
      })
    )
  );
  const result = await run(asAdministrator, create, (createCode) =>
    createCode(request)
  );
  expect(result).toEqual({
    result: {
      status: "failed",
      outcome: { outcome: "ambiguous", cleanupTarget },
    },
    invalidated: [],
  });
});

test("reports a target-bearing outcome without its target as unavailable", async () => {
  const create = mock(() =>
    Effect.fail(
      new StandaloneAccessCodeCreationError({
        attemptId,
        outcome: "cleanup-required",
        message: "cleanup required",
      })
    )
  );
  const failure = await run(asAdministrator, create, (createCode) =>
    Effect.flip(createCode(request))
  );
  expect(failure).toMatchObject({ _tag: "StandaloneAccessCodeUnavailable" });
});

test("refuses a non-administrator before creating anything", async () => {
  const create = mock(() => Effect.succeed(createdOutcome));
  const failure = await run(asCustomer, create, (createCode) =>
    Effect.flip(createCode(request))
  );
  expect(failure).toMatchObject({ _tag: "CallerForbidden" });
  expect(create).not.toHaveBeenCalled();
});

/** Calls through the real session gate, which reads the role grant. */
const runGated = <A, E>(
  granted: boolean,
  handlers: Layer.Layer<Layer.Success<typeof StandaloneAccessCodeRpcHandlers>>,
  use: (
    create: (payload: typeof request) => Effect.Effect<unknown, unknown>
  ) => Effect.Effect<A, E>
) =>
  Effect.runPromise(
    RpcTest.makeClient(StandaloneAccessCodeRpcs).pipe(
      Effect.flatMap((client) =>
        use((payload) =>
          client["AdminAccess.createStandaloneAccessCode"](payload)
        )
      ),
      Effect.scoped,
      Effect.provide(
        Layer.mergeAll(
          handlers,
          RequireAdministratorLive.pipe(
            Layer.provide(
              Layer.merge(
                Layer.mock(AccountRoleGrants)({
                  has: () => Effect.succeed(granted),
                }),
                actionLog.layer
              )
            )
          ),
          CallerContextLive.pipe(
            Layer.provide(
              Layer.merge(
                Layer.succeed(WorkspaceSessionAuthority, {
                  getSession: async () => ({
                    user: {
                      id: actor.accountId,
                      email: actor.email,
                      emailVerified: true,
                      name: "Synthetic administrator",
                      createdAt: new Date(0),
                      updatedAt: new Date(0),
                      deletionRequestedAt: null,
                    },
                  }),
                }),
                Layer.mock(ReviewAccounts)({
                  isReviewAccount: () => Effect.succeed(false),
                })
              )
            )
          ),
          layerCallerContextClient({
            ...caller,
            cookie: "__Secure-better-auth.session_token=synthetic-session",
          })
        )
      )
    )
  );

test("creates through the real gate only for a granted administrator", async () => {
  const create = mock<StandaloneAccessCodeAdministration["Service"]["create"]>(
    () => Effect.succeed(createdOutcome)
  );
  const handlers = StandaloneAccessCodeRpcHandlersOver.pipe(
    Layer.provide(Layer.succeed(StandaloneAccessCodeAdministration, { create }))
  );

  const refused = await runGated(false, handlers, (createCode) =>
    Effect.flip(createCode(request))
  );
  expect(refused).toMatchObject({ _tag: "CallerForbidden" });
  expect(create).not.toHaveBeenCalled();

  const created = await runGated(true, handlers, (createCode) =>
    createCode(request)
  );
  expect(created).toEqual({
    result: { status: "succeeded", outcome: createdOutcome },
    invalidated: [],
  });
  expect(create.mock.calls[0]?.[0]).toMatchObject({
    actor,
    source: "admin-ui",
  });
});

test("logs why a creation was unavailable, which its answer leaves out", async () => {
  const log = capturedCloudLog();
  const create = mock(() =>
    Effect.fail(
      new StandaloneAccessCodeCreationError({
        attemptId,
        outcome: "unavailable",
        message: "unavailable",
        cause: databaseFailure(),
      })
    )
  );
  const handlers = StandaloneAccessCodeRpcHandlersOver.pipe(
    Layer.provide(Layer.succeed(StandaloneAccessCodeAdministration, { create }))
  );
  const result = await runGated(true, handlers, (createCode) =>
    createCode(request).pipe(Effect.provide(log.layer))
  );
  expect(result).toEqual({
    result: { status: "failed", outcome: { outcome: "unavailable" } },
    invalidated: [],
  });
  expectFailureLogged(log.lines, {
    rpc: "AdminAccess.createStandaloneAccessCode",
    answer: "StandaloneAccessCodeCreationError",
    causes: databaseFailureCauses,
  });
});

test("answers unavailable when the lock's target device is not configured", async () => {
  const log = capturedCloudLog();
  const handlers = StandaloneAccessCodeRpcHandlers.pipe(
    // A pool that never connects: the refusal comes before any attempt is logged.
    Layer.provide(
      Layer.effect(
        WorkspaceDatabase,
        Effect.map(databaseClient, WorkspaceDatabase.make)
      ).pipe(
        Layer.provide(
          databasePostgresLayer({
            connectionString: "postgres://127.0.0.1:1/synthetic",
            maxConnections: 1,
            applicationName: "standalone-access-code-rpc-handlers-test",
          })
        )
      )
    ),
    Layer.provide(
      ConfigProvider.layer(
        ConfigProvider.fromUnknown({ WORKSPACE_DEPLOYMENT_STAGE: "sandbox" })
      )
    )
  );
  const failure = await runGated(true, handlers, (createCode) =>
    Effect.flip(createCode(request)).pipe(Effect.provide(log.layer))
  );
  expect(failure).toMatchObject({ _tag: "StandaloneAccessCodeUnavailable" });
  expectFailureLogged(log.lines, {
    rpc: "AdminAccess.createStandaloneAccessCode",
    answer: "StandaloneAccessCodeUnavailable",
    causes: ["Die"],
  });
});

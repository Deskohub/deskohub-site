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
import { Effect, Layer, Option, Schema } from "effect";
import { RpcTest } from "effect/rpc";
import {
  StandaloneAccessCodeAdministration,
  StandaloneAccessCodeCreationError,
} from "./backend/standalone-access-code-administration.service";
import { standaloneAccessCodeRpcHandlers } from "./standalone-access-code-rpc-handlers";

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
        standaloneAccessCodeRpcHandlers.pipe(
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

  expect(result).toEqual({ status: "succeeded", outcome: createdOutcome });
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
    status: "failed",
    outcome: { outcome: "rejected" },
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
    status: "failed",
    outcome: { outcome: "ambiguous", cleanupTarget },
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

import { describe, expect, test } from "bun:test";
import { testEmailAddress } from "@deskohub/test-email";
import {
  CustomerAccountAccessError,
  customerAccountIdSchema,
} from "@deskohub/workspace-domain/features/account/customer-account";
import { orderIdSchema } from "@deskohub/workspace-domain/features/order/order";
import { layerCallerContextClient, PassesRpcs } from "@deskohub/workspace-rpc";
import { Effect, Layer, Option } from "effect";
import { RpcTest } from "effect/rpc";
import { SqlClient } from "effect/sql";
import { WorkspaceDatabase } from "../../db/database.service";
import {
  databaseClient,
  databasePostgresLayer,
} from "../../db/database-client";
import { WorkspaceDatabaseAdvisoryLock } from "../../db/postgres-advisory-lock";
import { ServerAnalytics } from "../../shared/backend/analytics/server-analytics.service";
import { SealedStateTokenError } from "../../shared/sealed-state-error";
import { CallerContextLive } from "../../workspace-rpc-handlers";
import { RequireCustomerLive } from "../account/auth/rpc-session";
import { ReviewAccounts } from "../review-accounts/backend/review-accounts.repository";
import { makePassesRpcHandlers } from "./passes-rpc-handlers";

const orderId = orderIdSchema.make("72823c14-d2de-4a19-94ec-8b70ad590242");
const holderAccountId = customerAccountIdSchema.make("synthetic-holder");
const email = testEmailAddress("passes-gift-rpc");

// A pool that never connects: the stubbed resolver issues no query.
const untouchedDatabase = Layer.merge(
  Layer.effect(
    WorkspaceDatabase,
    Effect.map(databaseClient, WorkspaceDatabase.make)
  ),
  Layer.effect(
    WorkspaceDatabaseAdvisoryLock,
    Effect.map(SqlClient.SqlClient, (client) =>
      WorkspaceDatabaseAdvisoryLock.make({ client, maxConnections: 1 })
    )
  )
).pipe(
  Layer.provide(
    databasePostgresLayer({
      connectionString: "postgres://127.0.0.1:1/synthetic",
      maxConnections: 1,
      applicationName: "passes-rpc-handlers-test",
    })
  )
);

type HandlerOverrides = NonNullable<
  Parameters<typeof makePassesRpcHandlers>[0]
>;

const passesClient = RpcTest.makeClient(PassesRpcs, { flatten: true });

const callPasses = <A, E>(
  overrides: HandlerOverrides,
  call: (client: Effect.Success<typeof passesClient>) => Effect.Effect<A, E>
) =>
  Effect.runPromise(
    passesClient.pipe(
      Effect.flatMap(call),
      Effect.exit,
      Effect.scoped,
      Effect.provide(
        Layer.mergeAll(
          makePassesRpcHandlers(overrides).pipe(
            Layer.provide(
              Layer.merge(
                ReviewAccounts.Default,
                Layer.succeed(ServerAnalytics, { capture: () => Effect.void })
              )
            )
          ),
          CallerContextLive,
          RequireCustomerLive,
          layerCallerContextClient({
            correlationId: crypto.randomUUID(),
            locale: "cs-CZ",
            clientAddress: Option.none(),
            userAgent: Option.none(),
          })
        ).pipe(Layer.provide(untouchedDatabase))
      )
    )
  );

const run = (
  resolveGiftInvitation: NonNullable<HandlerOverrides["resolveGiftInvitation"]>,
  secret: string
) =>
  callPasses({ resolveGiftInvitation }, (client) =>
    client("Passes.resolveEntryPackGiftInvitation", { secret })
  );

const failedWith = (error: Readonly<Record<string, string | undefined>>) =>
  expect.objectContaining({
    _tag: "Failure",
    cause: expect.objectContaining({
      reasons: [
        expect.objectContaining({ error: expect.objectContaining(error) }),
      ],
    }),
  });

describe("Passes.resolveEntryPackGiftInvitation", () => {
  test("returns the invitation the anonymous gift link resolves to", async () => {
    const secrets: string[] = [];
    const exit = await run((secret) => {
      secrets.push(secret);
      return Effect.succeed({ orderId, email, holderAccountId });
    }, "gift-secret");

    expect(secrets).toEqual(["gift-secret"]);
    expect(exit).toEqual(
      expect.objectContaining({
        _tag: "Success",
        value: { orderId, email, holderAccountId },
      })
    );
  });

  test("an unusable link resolves to null", async () => {
    const exit = await run(() => Effect.succeed(undefined), "stale-secret");

    expect(exit).toEqual(
      expect.objectContaining({ _tag: "Success", value: null })
    );
  });

  test("a ledger failure surfaces only as PassesUnavailable", async () => {
    const exit = await run(
      () =>
        Effect.fail(
          new SealedStateTokenError({
            code: "invalid-secret",
            message: "internal detail",
          })
        ),
      "gift-secret"
    );

    expect(JSON.stringify(exit)).not.toContain("internal detail");
    expect(exit).toEqual(failedWith({ _tag: "PassesUnavailable" }));
  });
});

describe("Passes.resendEntryPackInvitation", () => {
  test("queues the submitted order for the caller", async () => {
    const orders: string[] = [];
    const exit = await callPasses(
      {
        resendGiftInvitation: (submitted) => {
          orders.push(submitted);
          return Effect.succeed("queued");
        },
      },
      (client) => client("Passes.resendEntryPackInvitation", { orderId })
    );

    expect(orders).toEqual([orderId]);
    expect(exit).toEqual(
      expect.objectContaining({ _tag: "Success", value: "queued" })
    );
  });

  test("a review or signed-out standing answers unavailable", async () => {
    const exit = await callPasses(
      { resendGiftInvitation: () => Effect.succeed("unavailable") },
      (client) => client("Passes.resendEntryPackInvitation", { orderId })
    );

    expect(exit).toEqual(
      expect.objectContaining({ _tag: "Success", value: "unavailable" })
    );
  });

  test("an account refusal surfaces only as PassesUnavailable", async () => {
    const exit = await callPasses(
      {
        resendGiftInvitation: () =>
          Effect.fail(
            new CustomerAccountAccessError({
              reason: "link-required",
              linkReason: "deletion-requested",
            })
          ),
      },
      (client) => client("Passes.resendEntryPackInvitation", { orderId })
    );

    expect(exit).toEqual(failedWith({ _tag: "PassesUnavailable" }));
  });

  test("rejects a malformed order ID before the handler runs", async () => {
    const orders: string[] = [];
    const exit = await callPasses(
      {
        resendGiftInvitation: (submitted) => {
          orders.push(submitted);
          return Effect.succeed("queued");
        },
      },
      (client) =>
        client("Passes.resendEntryPackInvitation", { orderId: "not-a-uuid" })
    );

    expect(exit).toEqual(expect.objectContaining({ _tag: "Failure" }));
    expect(orders).toEqual([]);
  });
});

describe("Passes.cancelUnlimitedAutoRenewal", () => {
  test("cancels the submitted order's renewal", async () => {
    const orders: string[] = [];
    const exit = await callPasses(
      {
        cancelAutoRenewal: (submitted) => {
          orders.push(submitted);
          return Effect.succeed("cancelled");
        },
      },
      (client) => client("Passes.cancelUnlimitedAutoRenewal", { orderId })
    );

    expect(orders).toEqual([orderId]);
    expect(exit).toEqual(
      expect.objectContaining({ _tag: "Success", value: "cancelled" })
    );
  });

  test("a renewal the caller does not own answers unavailable", async () => {
    const exit = await callPasses(
      { cancelAutoRenewal: () => Effect.succeed("unavailable") },
      (client) => client("Passes.cancelUnlimitedAutoRenewal", { orderId })
    );

    expect(exit).toEqual(
      expect.objectContaining({ _tag: "Success", value: "unavailable" })
    );
  });

  test.each([
    {
      refusal: new CustomerAccountAccessError({ reason: "unauthenticated" }),
      expected: { reason: "unauthenticated" },
    },
    {
      refusal: new CustomerAccountAccessError({
        reason: "link-required",
        linkReason: "deletion-requested",
      }),
      expected: { reason: "link-required", linkReason: "deletion-requested" },
    },
  ])(
    "keeps the account refusal $expected.reason",
    async ({ refusal, expected }) => {
      const exit = await callPasses(
        { cancelAutoRenewal: () => Effect.fail(refusal) },
        (client) => client("Passes.cancelUnlimitedAutoRenewal", { orderId })
      );

      expect(exit).toEqual(
        failedWith({ _tag: "AccountAccessRefused", ...expected })
      );
    }
  );
});

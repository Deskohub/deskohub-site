import { describe, expect, test } from "bun:test";
import { testEmailAddress } from "@deskohub/test-email";
import { customerAccountIdSchema } from "@deskohub/workspace-domain/features/account/customer-account";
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
import { SealedStateTokenError } from "../../shared/sealed-state-error";
import { CallerContextLive } from "../../workspace-rpc-handlers";
import { RequireCustomerLive } from "../account/auth/rpc-session";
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

const run = (
  resolveGiftInvitation: NonNullable<
    NonNullable<
      Parameters<typeof makePassesRpcHandlers>[0]
    >["resolveGiftInvitation"]
  >,
  secret: string
) =>
  Effect.runPromise(
    RpcTest.makeClient(PassesRpcs, { flatten: true }).pipe(
      Effect.flatMap((client) =>
        client("Passes.resolveEntryPackGiftInvitation", { secret })
      ),
      Effect.exit,
      Effect.scoped,
      Effect.provide(
        Layer.mergeAll(
          makePassesRpcHandlers({ resolveGiftInvitation }),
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
    expect(exit).toEqual(
      expect.objectContaining({
        _tag: "Failure",
        cause: expect.objectContaining({
          reasons: [
            expect.objectContaining({
              error: expect.objectContaining({ _tag: "PassesUnavailable" }),
            }),
          ],
        }),
      })
    );
  });
});

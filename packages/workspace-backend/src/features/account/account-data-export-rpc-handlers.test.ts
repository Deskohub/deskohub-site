import { expect, test } from "bun:test";
import {
  AccountDataExportRpcs,
  layerCallerContextClient,
} from "@deskohub/workspace-rpc";
import { ConfigProvider, Effect, Layer, Option } from "effect";
import { RpcTest } from "effect/rpc";
import { SqlClient } from "effect/sql";
import { WorkspaceDatabase } from "../../db/database.service";
import {
  databaseClient,
  databasePostgresLayer,
} from "../../db/database-client";
import { WorkspaceDatabaseAdvisoryLock } from "../../db/postgres-advisory-lock";
import { CallerContextLive } from "../../workspace-rpc-handlers";
import { ReviewAccounts } from "../review-accounts/backend/review-accounts.repository";
import { AccountDataExportRpcHandlers } from "./account-data-export-rpc-handlers";
import { RequireCustomerLive } from "./auth/rpc-session";

// A pool that never connects: a signed-out caller is refused before any query.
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
      applicationName: "account-data-export-rpc-handlers-test",
    })
  )
);

// The provider is configured but never asked: a signed-out caller stops first.
const syntheticDotyposConfig = ConfigProvider.layer(
  ConfigProvider.fromEnvRecord({
    DOTYPOS_API_URL: "https://dotypos.invalid",
    DOTYPOS_API_TIMEOUT: "1000",
    DOTYPOS_BRANCH_ID: "1",
    DOTYPOS_CLIENT_ID: "synthetic-client",
    DOTYPOS_CLIENT_SECRET: "synthetic-secret",
    DOTYPOS_CLOUD_ID: "1",
    DOTYPOS_EMPLOYEE_ID: "1",
    DOTYPOS_REFRESH_TOKEN: "synthetic-refresh",
  })
);

const exportClient = RpcTest.makeClient(AccountDataExportRpcs);

const signedOut = <A, E>(
  use: (client: Effect.Success<typeof exportClient>) => Effect.Effect<A, E>
) =>
  Effect.runPromise(
    exportClient.pipe(
      Effect.flatMap(use),
      Effect.scoped,
      Effect.provide(
        Layer.mergeAll(
          AccountDataExportRpcHandlers,
          CallerContextLive,
          RequireCustomerLive,
          layerCallerContextClient({
            correlationId: crypto.randomUUID(),
            locale: "cs-CZ",
            clientAddress: Option.none(),
            userAgent: Option.none(),
          })
        ).pipe(
          Layer.provide(
            Layer.mergeAll(
              untouchedDatabase,
              Layer.mock(ReviewAccounts, {}),
              syntheticDotyposConfig
            )
          )
        )
      )
    )
  );

test("refuses a signed-out export at the customer middleware", async () => {
  const failure = await signedOut((client) =>
    Effect.flip(client["AccountDataExport.snapshot"]())
  );
  expect(failure._tag).toBe("CallerUnauthenticated");
});

test("refuses a signed-out availability check at the customer middleware", async () => {
  const failure = await signedOut((client) =>
    Effect.flip(client["AccountDataExport.availability"]())
  );
  expect(failure._tag).toBe("CallerUnauthenticated");
});

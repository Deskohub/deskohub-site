import { expect, test } from "bun:test";
import {
  CustomerInvoicesRpcs,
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
import { RequireCustomerLive } from "./auth/rpc-session";
import { CustomerInvoicesRpcHandlers } from "./customer-invoices-rpc-handlers";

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
      applicationName: "customer-invoices-rpc-handlers-test",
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

const invoicesClient = RpcTest.makeClient(CustomerInvoicesRpcs);

const signedOut = <A, E>(
  use: (client: Effect.Success<typeof invoicesClient>) => Effect.Effect<A, E>
) =>
  Effect.runPromise(
    invoicesClient.pipe(
      Effect.flatMap(use),
      Effect.scoped,
      Effect.provide(
        Layer.mergeAll(
          CustomerInvoicesRpcHandlers,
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

test("refuses a signed-out invoice list at the customer middleware", async () => {
  const failure = await signedOut((client) =>
    Effect.flip(client["CustomerInvoices.list"]())
  );
  expect(failure._tag).toBe("CallerUnauthenticated");
});

test("refuses a signed-out invoice read before touching the database", async () => {
  const failure = await signedOut((client) =>
    Effect.flip(
      client["CustomerInvoices.invoice"]({ invoiceId: "synthetic-invoice" })
    )
  );
  expect(failure._tag).toBe("CallerUnauthenticated");
});

test("refuses a signed-out corrective document read", async () => {
  const failure = await signedOut((client) =>
    Effect.flip(
      client["CustomerInvoices.correctiveDocument"]({
        invoiceId: "synthetic-invoice",
      })
    )
  );
  expect(failure._tag).toBe("CallerUnauthenticated");
});

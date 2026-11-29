import { expect, test } from "bun:test";
import {
  CustomerAccountAccessError,
  customerAccountUnavailable,
} from "@deskohub/workspace-domain/features/account/customer-account";
import {
  AccountAccessRefused,
  AccountRpcs,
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
import {
  AccountRpcHandlers,
  accountAccessRefused,
} from "./account-rpc-handlers";
import { RequireCustomerLive } from "./auth/rpc-session";

test.each([
  {
    error: new CustomerAccountAccessError({
      reason: "link-required",
      linkReason: "deletion-requested",
    }),
    expected: { reason: "link-required", linkReason: "deletion-requested" },
  },
  {
    error: customerAccountUnavailable("dotypos.customer-lookup"),
    expected: { reason: "unavailable", code: "dotypos.customer-lookup" },
  },
  {
    error: { _tag: "ConfigError" },
    expected: { reason: "unavailable" },
  },
])("classifies $error._tag for the website", ({ error, expected }) => {
  const refusal = accountAccessRefused(error);
  expect(refusal).toBeInstanceOf(AccountAccessRefused);
  expect(refusal).toMatchObject(expected);
});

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
      applicationName: "account-rpc-handlers-test",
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

const accountClient = RpcTest.makeClient(AccountRpcs);

const signedOut = <A, E>(
  use: (client: Effect.Success<typeof accountClient>) => Effect.Effect<A, E>
) =>
  Effect.runPromise(
    accountClient.pipe(
      Effect.flatMap(use),
      Effect.scoped,
      Effect.provide(
        Layer.mergeAll(
          AccountRpcHandlers,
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

test("answers a signed-out customer link without identifiers", async () => {
  const link = await signedOut((client) => client["Account.customerLink"]());
  expect(link).toEqual({ accountId: null, dotyposCustomerId: null });
});

test("refuses a signed-out locale preference save", async () => {
  const failure = await signedOut((client) =>
    Effect.flip(client["Account.updateLocalePreference"]({ locale: "de-DE" }))
  );
  expect(failure).toMatchObject({
    _tag: "AccountAccessRefused",
    reason: "unauthenticated",
  });
});

test("refuses a signed-out ARES lookup before asking the registry", async () => {
  const failure = await signedOut((client) =>
    Effect.flip(client["Account.lookupAresBusiness"]({ ico: "27074358" }))
  );
  expect(failure).toMatchObject({
    _tag: "AccountAccessRefused",
    reason: "unauthenticated",
  });
});

test("refuses a signed-out profile save at the customer middleware", async () => {
  const failure = await signedOut((client) =>
    Effect.flip(
      client["Account.updateProfile"]({
        released: true,
        phoneRegion: "CZ",
        profile: { firstName: "Fixture" },
      })
    )
  );
  expect(failure._tag).toBe("CallerUnauthenticated");
});

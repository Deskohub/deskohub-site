import { Config, Effect, Layer, Redacted } from "effect";
import { SqlClient } from "effect/sql";
import { WorkspaceDatabase } from "./db/database.service";
import { databaseClient, databasePostgresLayer } from "./db/database-client";
import { WorkspaceDatabaseAdvisoryLock } from "./db/postgres-advisory-lock";
import { ContainerAuthLive } from "./features/account/auth/container-auth";
import { CustomerApiGateway } from "./features/customer-api/customer-api-gateway";
import { CampaignUnsubscribeService } from "./features/email-campaigns/backend/campaign-unsubscribe.service";
import { ReviewAccounts } from "./features/review-accounts/backend/review-accounts.repository";

const maxConnections = 8;

const postgres = Layer.unwrap(
  Config.Redacted("DATABASE_URL").pipe(
    Effect.map((url) =>
      databasePostgresLayer({
        connectionString: Redacted.value(url),
        maxConnections,
        applicationName: "deskohub-workspace-api",
      })
    )
  )
);

const database = Layer.merge(
  Layer.effect(
    WorkspaceDatabase,
    Effect.map(databaseClient, WorkspaceDatabase.make)
  ),
  Layer.effect(
    WorkspaceDatabaseAdvisoryLock,
    Effect.map(SqlClient.SqlClient, (client) =>
      WorkspaceDatabaseAdvisoryLock.make({ client, maxConnections })
    )
  )
).pipe(Layer.provide(postgres));

/** The Node API's request-independent dependencies, scoped to the process. */
export const WorkspaceBackendLive = Layer.mergeAll(
  CampaignUnsubscribeService.Configured,
  ContainerAuthLive,
  CustomerApiGateway.Unserved,
  ReviewAccounts.Default
).pipe(Layer.provideMerge(database));

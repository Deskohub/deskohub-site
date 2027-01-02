import { Config, Effect, Layer, Redacted } from "effect";
import { SqlClient } from "effect/sql";
import { WorkspaceDatabase } from "./database.service";
import {
  databaseClient,
  databasePostgresLayer,
  makeDatabasePool,
} from "./database-client";
import { databasePoolTimeouts } from "./database-pool-timeouts";
import { WorkspaceDatabaseAdvisoryLock } from "./postgres-advisory-lock";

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

/** The Workspace database of an API container, scoped to its process. */
export const ContainerWorkspaceDatabase = Layer.merge(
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

/** Better Auth's own pool in an API container, closed with its scope. */
export const acquireContainerAuthDatabasePool = (
  connectionString: Redacted.Redacted
) =>
  Effect.acquireRelease(
    Effect.sync(() =>
      makeDatabasePool({
        connectionString: Redacted.value(connectionString),
        ...databasePoolTimeouts,
        application_name: "deskohub-workspace-api-auth",
        max: 2,
      })
    ),
    (pool) => Effect.promise(() => pool.end())
  );

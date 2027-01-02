import { Config, Effect, Layer, Redacted } from "effect";
import { SqlClient } from "effect/sql";
import { onRuntimeShutdown } from "../shared/deployment/runtime-lifecycle";
import { shareUntilShutdown } from "../shared/share-across-requests";
import { WorkspaceDatabase } from "./database.service";
import { databaseClient, databasePostgresLayer } from "./database-client";
import { databaseIdleCloseMillis } from "./database-pool-timeouts";
import { attachDatabaseReleaseReporter } from "./database-release-reporter";
import { WorkspaceDatabaseAdvisoryLock } from "./postgres-advisory-lock";
import { configuredWriteWake } from "./recovery-wake";

/**
 * Connections per function instance. With Better Auth's pool (2,
 * `openAuthDatabasePool`) the two open at most 10, as the one pool they shared did.
 * Sections take at most half of the Workspace's (`WorkspaceDatabaseAdvisoryLock`).
 */
const workspaceDatabaseConnections = 8;

/** Every pool reports each released connection, so Vercel waits for them. */
export const reportDatabaseRelease = attachDatabaseReleaseReporter(
  databaseIdleCloseMillis
);

/** The Workspace's native pool, opened once per process. */
const workspacePostgresPool = shareUntilShutdown(
  Layer.unwrap(
    Effect.map(
      Effect.all([Config.Redacted("DATABASE_URL"), configuredWriteWake]),
      ([url, writeWake]) =>
        databasePostgresLayer({
          writeWake,
          connectionString: Redacted.value(url),
          maxConnections: workspaceDatabaseConnections,
          onRelease: reportDatabaseRelease,
        })
    )
  ).pipe(Layer.orDie)
);
const workspacePostgres = workspacePostgresPool.layer;
// A container closes the Workspace's connections, like Better Auth's, once
// its requests have drained.
onRuntimeShutdown({
  name: "database.workspace-pool",
  stage: "close",
  run: workspacePostgresPool.close,
});

export const workspaceDatabaseLayer = Layer.effect(
  WorkspaceDatabase,
  Effect.map(databaseClient, WorkspaceDatabase.make)
).pipe(Layer.provide(workspacePostgres));

export const workspaceDatabaseAdvisoryLockLayer = Layer.effect(
  WorkspaceDatabaseAdvisoryLock,
  Effect.map(SqlClient.SqlClient, (client) =>
    WorkspaceDatabaseAdvisoryLock.make({
      client,
      maxConnections: workspaceDatabaseConnections,
    })
  )
).pipe(Layer.provide(workspacePostgres));

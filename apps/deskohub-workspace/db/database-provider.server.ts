import "server-only";

import { reportDatabaseRelease } from "@deskohub/workspace-backend/db/database-provider";
import { Duration } from "effect";
import { env } from "@/env";
import { onRuntimeShutdown } from "@/shared/deployment/runtime-lifecycle";
import { makeDatabasePool } from "./database-client";
import {
  databaseIdleTimeout,
  databasePoolTimeouts,
} from "./database-pool-timeouts";

export {
  workspaceDatabaseAdvisoryLockLayer,
  workspaceDatabaseLayer,
} from "@deskohub/workspace-backend/db/database-provider";

/** Better Auth's share of the 10 connections per function instance. */
const authDatabaseConnections = 2;

/** Better Auth's own node-postgres pool (drizzle node-postgres). */
export const authDatabasePool = makeDatabasePool({
  connectionString: env.DATABASE_URL,
  ...databasePoolTimeouts,
  max: authDatabaseConnections,
  idleTimeoutMillis: Duration.toMillis(databaseIdleTimeout),
});
authDatabasePool.on("release", reportDatabaseRelease);
// A container closes Better Auth's connections last when it shuts down; on
// Vercel the hook never runs.
onRuntimeShutdown({
  name: "database.auth-pool",
  stage: "close",
  run: () => authDatabasePool.end(),
});

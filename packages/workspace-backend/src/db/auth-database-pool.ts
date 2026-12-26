import { onRuntimeShutdown } from "../shared/deployment/runtime-lifecycle";
import { makeDatabasePool } from "./database-client";
import { databasePoolTimeouts } from "./database-pool-timeouts";
import { reportDatabaseRelease } from "./database-provider";

/** Better Auth's share of the 10 connections per function instance. */
const authDatabaseConnections = 2;

/**
 * Opens Better Auth's own node-postgres pool (drizzle node-postgres) on a
 * website instance. The host opens it once per process.
 */
export const openAuthDatabasePool = (connectionString: string) => {
  const pool = makeDatabasePool({
    connectionString,
    ...databasePoolTimeouts,
    max: authDatabaseConnections,
  });
  pool.on("release", reportDatabaseRelease);
  // A container closes Better Auth's connections last when it shuts down; on
  // Vercel the hook never runs.
  onRuntimeShutdown({
    name: "database.auth-pool",
    stage: "close",
    run: () => pool.end(),
  });
  return pool;
};

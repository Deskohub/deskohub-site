import { Duration } from "effect";
import { onRuntimeShutdown } from "../shared/deployment/runtime-lifecycle";
import { makeDatabasePool } from "./database-client";
import {
  databaseIdleTimeout,
  databasePoolTimeouts,
} from "./database-pool-timeouts";
import { reportDatabaseRelease } from "./database-provider";

/** Better Auth's share of the 10 connections per function instance. */
const authDatabaseConnections = 2;

const databaseUrl = process.env.DATABASE_URL;
if (databaseUrl === undefined) {
  throw new Error("Better Auth's database pool needs DATABASE_URL.");
}

/** Better Auth's own node-postgres pool (drizzle node-postgres). */
export const authDatabasePool = makeDatabasePool({
  connectionString: databaseUrl,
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

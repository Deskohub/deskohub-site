import { randomBytes } from "node:crypto";
import { Client } from "pg";

const workerRole = "workspace_nightly_automation_worker";

export const fenceNightlyWorkerDatabase = async (client: Client) => {
  const { rowCount } = await client.query(
    "select 1 from pg_roles where rolname = $1",
    [workerRole]
  );
  if (rowCount === 0) return;

  // Commit NOLOGIN before terminating sessions. PostgreSQL then rejects new
  // connections from cancelled workers even if their container is still warm.
  await client.query(
    "alter role workspace_nightly_automation_worker nologin password null"
  );
  const remaining = await client.query(
    `with worker_sessions as materialized (
       select pid from pg_stat_activity
       where datname = current_database() and usename = $1
     )
     select pid from worker_sessions where not pg_terminate_backend(pid, 5000)`,
    [workerRole]
  );
  if (remaining.rowCount) {
    throw new Error("Could not terminate the previous nightly worker sessions");
  }
};

export const openNightlyWorkerDatabase = async (
  client: Client,
  connection: URL
) => {
  await fenceNightlyWorkerDatabase(client);
  const { rowCount } = await client.query(
    "select 1 from pg_roles where rolname = $1",
    [workerRole]
  );
  if (rowCount === 0) {
    await client.query(
      "create role workspace_nightly_automation_worker nologin"
    );
  }
  await client.query(
    "grant workspace_nightly_automation_worker to current_user with inherit true"
  );
  await client.query(
    "grant usage on schema public, auth to workspace_nightly_automation_worker"
  );
  await client.query(
    "grant select, insert, update, delete on all tables in schema public, auth to workspace_nightly_automation_worker"
  );
  await client.query(
    "grant usage, select on all sequences in schema public, auth to workspace_nightly_automation_worker"
  );
  const password = randomBytes(32).toString("hex");
  await client.query(
    `alter role workspace_nightly_automation_worker login password '${password}'`
  );
  const workerConnection = new URL(connection);
  workerConnection.username = workerRole;
  workerConnection.password = password;
  return workerConnection;
};

if (import.meta.main) {
  const [command, additional] = Bun.argv.slice(2);
  try {
    if (additional || (command !== "open" && command !== "fence")) {
      throw new Error("Expected open or fence");
    }
    const connection = new URL((await Bun.stdin.text()).trim());
    if (
      (connection.protocol !== "postgresql:" &&
        connection.protocol !== "postgres:") ||
      connection.username === workerRole ||
      [
        "user",
        "password",
        "host",
        "hostaddr",
        "port",
        "dbname",
        "options",
      ].some((name) => connection.searchParams.has(name))
    ) {
      throw new Error("Expected the direct preview database owner URL");
    }
    const client = new Client({
      connectionString: connection.href,
      connectionTimeoutMillis: 10_000,
      statement_timeout: 30_000,
    });
    try {
      await client.connect();
      if (command === "open") {
        const workerConnection = await openNightlyWorkerDatabase(
          client,
          connection
        );
        process.stdout.write(workerConnection.href);
      } else {
        await fenceNightlyWorkerDatabase(client);
      }
    } finally {
      await client.end();
    }
  } catch {
    console.error("Could not configure the nightly worker database role");
    process.exitCode = 1;
  }
}

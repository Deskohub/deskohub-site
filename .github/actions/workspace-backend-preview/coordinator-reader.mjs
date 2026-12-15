// The trusted caller supplies a new, connected node-postgres Client for each
// read. Do not reuse the allocator's connection or an existing transaction.
import { previewEnvironmentBranch } from "../../../packages/workspace-cloud-run/src/preview-environment.mjs";
import { leaseQuery, poolName, readPreviewLease } from "./branch-lease.mjs";

export function createLeaseQuery({ connect } = {}) {
  if (typeof connect !== "function") return undefined;
  return async (sql, values) => {
    let client;
    let result;
    let disconnected = false;
    try {
      if (sql !== leaseQuery || !Array.isArray(values) || values.length !== 2) return undefined;
      const [pool, branch] = values;
      if (pool !== poolName || previewEnvironmentBranch(branch).lease_branch !== branch) return undefined;
      client = await connect();
      // pg also emits connection failures outside the query promise.
      client.on("error", () => { disconnected = true; });
      await client.query("BEGIN READ ONLY");
      await client.query("SET LOCAL statement_timeout = '5s'");
      const primary = await client.query("SELECT NOT pg_catalog.pg_is_in_recovery() AS primary_server");
      if (primary.rows.length === 1 && primary.rows[0].primary_server === true) {
        const { rows } = await client.query(leaseQuery, [poolName, branch]);
        if (Array.isArray(rows)) result = { rows };
      }
    } catch {
      result = undefined;
    } finally {
      if (client) {
        try {
          await client.query("ROLLBACK");
        } catch {
          result = undefined;
        }
        try {
          await client.end();
        } catch {
          result = undefined;
        }
      }
    }
    return disconnected ? undefined : result;
  };
}

// Protected controllers accept a connector only. Never let a caller replace
// the transaction or interpret the coordinator row on their behalf.
export function createLeaseReader(connectCoordinator) {
  const query = createLeaseQuery({ connect: connectCoordinator });
  if (!query) return undefined;
  return (branch) => readPreviewLease({ branch, query });
}

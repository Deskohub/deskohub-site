// Read-only view of who currently holds a preview branch's E2E lease.
//
// The Workspace E2E allocator (`apps/deskohub-workspace/e2e/coordination`)
// leases a date shard per run and, with it, the run's preview branch
// exclusively. `readPreviewLease` answers one question for the trusted
// controller: which run attempt holds `branch` right now?
//
// It makes one fresh parameterized read through the injected
// `query(sql, values)`, which resolves `{ rows }` as node-postgres does. The
// read takes no lock and writes nothing, and there is no live default. It
// returns the lease only when the provisioned pool exists and exactly one
// acquired request for that pool and branch comes back with a well-formed
// owner and a shard inside the pool. A waiting request, a row for another
// pool or branch, a malformed row, more than one holder, a malformed branch
// or a failed read returns `undefined`; it never throws.
import { previewEnvironmentBranch } from "../../../packages/workspace-cloud-run/src/preview-environment.mjs";
import { decimalPattern } from "./build-record.mjs";
import { hasExactKeys, isObject } from "./inventory-evidence.mjs";

/** `allocationPoolName` in `apps/deskohub-workspace/e2e/coordination/allocation.ts`. */
export const poolName = "dotypos-sandbox";
const repositoryPattern = /^[A-Za-z0-9](?:[A-Za-z0-9-]{0,38})\/[A-Za-z0-9._-]{1,100}$/;
const rowKeys = [
  "pool_name",
  "shard_count",
  "repository",
  "run_id",
  "run_attempt",
  "preview_branch",
  "allocated_shard",
  "acquired",
];

export const leaseQuery = `
  select
    request.pool_name,
    pool.shard_count,
    request.repository,
    request.run_id::text as run_id,
    request.run_attempt::text as run_attempt,
    request.preview_branch,
    request.allocated_shard,
    request.acquired_at is not null as acquired
  from workspace_e2e_coordination.allocation_requests as request
  join workspace_e2e_coordination.allocation_pools as pool
    on pool.name = request.pool_name
  where request.pool_name = $1
    and request.preview_branch = $2
    and request.allocated_shard is not null
`;

const isShard = (value, shardCount) => Number.isInteger(value) && value >= 1 && value <= shardCount;

/** The row is an acquired request of this pool and branch with a valid owner. */
const isHeldLease = (row, branch) =>
  isObject(row) &&
  hasExactKeys(row, rowKeys) &&
  row.pool_name === poolName &&
  Number.isInteger(row.shard_count) &&
  row.shard_count >= 1 &&
  isShard(row.allocated_shard, row.shard_count) &&
  row.acquired === true &&
  typeof row.repository === "string" &&
  repositoryPattern.test(row.repository) &&
  typeof row.run_id === "string" &&
  decimalPattern.test(row.run_id) &&
  typeof row.run_attempt === "string" &&
  decimalPattern.test(row.run_attempt) &&
  row.preview_branch === branch;

/**
 * @param {{
 *   branch: string,
 *   query: (sql: string, values: readonly unknown[]) => Promise<{ rows: unknown[] }>,
 * }} input
 * @returns {Promise<{ repository: string, run_id: string, run_attempt: string, preview_branch: string } | undefined>}
 */
export async function readPreviewLease({ branch, query } = {}) {
  try {
    if (typeof query !== "function") return undefined;
    if (previewEnvironmentBranch(branch).lease_branch !== branch) return undefined;
    const result = await query(leaseQuery, [poolName, branch]);
    if (!isObject(result) || !Array.isArray(result.rows) || result.rows.length !== 1) return undefined;
    const [row] = result.rows;
    if (!isHeldLease(row, branch)) return undefined;
    return {
      repository: row.repository,
      run_id: row.run_id,
      run_attempt: row.run_attempt,
      preview_branch: row.preview_branch,
    };
  } catch {
    return undefined;
  }
}

import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { leaseQuery } from "./branch-lease.mjs";

// A dedicated client per sample. Refuse out-of-order queries or connection reuse.
export const coordinatorConnector = (lookup, { primary = true, rollback = true } = {}) => async () => {
  const statements = [
    "BEGIN READ ONLY", "SET LOCAL statement_timeout = '5s'",
    "SELECT NOT pg_catalog.pg_is_in_recovery() AS primary_server",
    ...(primary ? [leaseQuery] : []), "ROLLBACK",
  ];
  return Object.assign(new EventEmitter(), {
    async query(sql, values) {
      assert.equal(sql, statements.shift());
      if (sql === leaseQuery) return lookup(sql, values);
      if (sql.startsWith("SELECT")) return { rows: [{ primary_server: primary }] };
      if (sql === "ROLLBACK" && !rollback) throw new Error("rollback failed");
    },
    async end() {
      assert.deepEqual(statements, []);
    },
  });
};

import { expect, test } from "bun:test";
import { makeDatabasePool } from "./database-client";

test("an idle connection's failure leaves the process running", async () => {
  // The pool never connects; it only needs a connection string to build.
  const pool = makeDatabasePool({
    connectionString: "postgres://synthetic@localhost:5432/workspace",
    application_name: "workspace-test",
  });
  // What node-postgres emits when the pooler resets an idle connection.
  const reset = Object.assign(new Error("read ECONNRESET"), {
    code: "ECONNRESET",
  });
  try {
    expect(() => pool.emit("error", reset)).not.toThrow();
  } finally {
    await pool.end();
  }
});

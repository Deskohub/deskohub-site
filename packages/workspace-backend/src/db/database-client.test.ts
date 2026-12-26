import { expect, test } from "bun:test";
import { Logger, References } from "effect";
import { setStandaloneWorkspaceObservability } from "../shared/backend/standalone-workspace-observability";
import { makeDatabasePool } from "./database-client";

test("an idle connection's failure is logged and leaves the process running", async () => {
  const logged = Promise.withResolvers<{
    readonly logLevel: string;
    readonly annotations: unknown;
  }>();
  setStandaloneWorkspaceObservability(
    Logger.layer([
      Logger.make(({ logLevel, fiber }) => {
        logged.resolve({
          logLevel,
          annotations: fiber.getRef(References.CurrentLogAnnotations),
        });
      }),
    ])
  );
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
    expect(await logged.promise).toEqual({
      logLevel: "Warn",
      annotations: { boundary: "run", operation: "database.idle-connection" },
    });
  } finally {
    Reflect.deleteProperty(
      globalThis,
      Symbol.for("@deskohub-workspace/standalone-observability")
    );
    await pool.end();
  }
});

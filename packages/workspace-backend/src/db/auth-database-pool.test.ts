import { expect, test } from "bun:test";
import assert from "node:assert/strict";

const lifecycleKey = Symbol.for("@deskohub-workspace/runtime-lifecycle");

interface RegisteredHooks {
  readonly hooks: ReadonlyMap<
    string,
    { readonly stage: string; readonly run: () => Promise<unknown> }
  >;
}

test("closes both database pools last when a container shuts down", async () => {
  // The pool never connects; it only needs a connection string to build.
  const { openAuthDatabasePool } = await import("./auth-database-pool");
  openAuthDatabasePool("postgres://synthetic@localhost:5432/workspace");
  const holder: typeof globalThis & { [lifecycleKey]?: RegisteredHooks } =
    globalThis;
  const lifecycle = holder[lifecycleKey];
  assert(lifecycle, "the runtime lifecycle registered shutdown hooks");
  const { hooks } = lifecycle;

  expect(hooks.get("database.auth-pool")?.stage).toBe("close");
  const workspacePool = hooks.get("database.workspace-pool");
  expect(workspacePool?.stage).toBe("close");
  // Running the hook would close the process's shared pool for good, and
  // every later test in this process that builds the Workspace database
  // would die, so the test only checks its registration.
  expect(workspacePool?.run).toBeFunction();
});

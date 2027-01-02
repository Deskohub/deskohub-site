import { afterAll, beforeEach, expect, mock } from "bun:test";
import { Effect, Layer } from "effect";

/** Count attempts to open the website's database or Dotypos instead of the paired API. */
export const monitorWebsiteProviders = async () => {
  let localDbBuilds = 0;
  let localDotyposBuilds = 0;
  const { WorkspaceDatabase } = await import("@/db/database.service");
  const { makeRecordingWorkspaceDatabase } = await import(
    "@/shared/testing/workspace-recording-database.test-utils"
  );
  const recordedDatabase = await makeRecordingWorkspaceDatabase();
  const originalDatabaseLayer = WorkspaceDatabase.Default;
  WorkspaceDatabase.Default = Layer.unwrap(
    Effect.sync(() => {
      localDbBuilds += 1;
      return recordedDatabase.layer;
    })
  );

  const dotyposConfig = await import("@/shared/backend/config/dotypos.config");
  mock.module("@/shared/backend/config/dotypos.config", () => ({
    ...dotyposConfig,
    WorkspaceDotyposLayer: Layer.effectDiscard(
      Effect.sync(() => {
        localDotyposBuilds += 1;
      })
    ),
  }));

  afterAll(() => {
    WorkspaceDatabase.Default = originalDatabaseLayer;
  });
  beforeEach(() => {
    localDbBuilds = 0;
    localDotyposBuilds = 0;
  });
  return () => {
    expect(localDbBuilds).toBe(0);
    expect(localDotyposBuilds).toBe(0);
  };
};

import { describe, expect, test } from "bun:test";
import { Effect, Layer } from "effect";
import { WorkspaceDatabase } from "../../db/database.service";
import { WorkspaceDatabaseAdvisoryLock } from "../../db/postgres-advisory-lock";
import { CustomerPassContainerLayers } from "./customer-pass-container-layers";
import { CustomerPassLayers } from "./customer-pass-layers";

describe("CustomerPassContainerLayers", () => {
  test("hands out the pass Layers without reading provider configuration", async () => {
    const layers = await Effect.runPromise(
      Effect.service(CustomerPassLayers).pipe(
        Effect.provide(
          CustomerPassContainerLayers.pipe(
            Layer.provide(
              Layer.merge(
                Layer.mock(WorkspaceDatabase, {}),
                Layer.mock(WorkspaceDatabaseAdvisoryLock, {})
              )
            )
          )
        )
      )
    );

    expect(Object.keys(layers.purchases).sort()).toEqual([
      "availability",
      "begin",
      "payment",
      "reprice",
      "status",
    ]);
  });
});

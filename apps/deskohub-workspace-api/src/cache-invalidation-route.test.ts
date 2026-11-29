import { expect, test } from "bun:test";
import { ConfigProvider, Layer } from "effect";
import { HttpRouter } from "effect/http";
import { workspaceHttpRouterOptions } from "./http-server";
import { workspaceRoutes } from "./routes";

test("mounts cache invalidation on the tasks worker and requires its Google invoker", async () => {
  for (const role of ["api", "tasks-worker", "scheduler-worker"]) {
    const server = HttpRouter.toWebHandler(
      workspaceRoutes(() => Layer.empty).pipe(
        Layer.provide(
          ConfigProvider.layer(
            ConfigProvider.fromEnvRecord({
              WORKSPACE_DEPLOYMENT_STAGE: "production",
              WORKSPACE_SERVICE_ROLE: role,
            })
          )
        )
      ),
      workspaceHttpRouterOptions
    );
    try {
      const response = await server.handler(
        new Request(
          "http://localhost/api/queues/workspace/cache-invalidation",
          {
            method: "POST",
            body: "{}",
          }
        )
      );
      expect(response.status).toBe(role === "tasks-worker" ? 401 : 404);
    } finally {
      await server.dispose();
    }
  }
});

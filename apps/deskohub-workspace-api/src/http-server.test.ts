import { expect, test } from "bun:test";
import { ConfigProvider, Effect, Layer } from "effect";
import { HttpServer } from "effect/http";
import { WorkspaceHttpServer } from "./http-server";

test("the development API listens only on IPv4 loopback", async () => {
  const config = ConfigProvider.layer(
    ConfigProvider.fromEnvRecord({
      WORKSPACE_DEPLOYMENT_STAGE: "development",
      PORT: "0",
    })
  );
  const address = await HttpServer.HttpServer.pipe(
    Effect.map((server) => HttpServer.formatAddress(server.address)),
    Effect.provide(WorkspaceHttpServer.pipe(Layer.provide(config))),
    Effect.runPromise
  );
  expect(address).toMatch(/^http:\/\/127\.0\.0\.1:[1-9]\d*$/);
});

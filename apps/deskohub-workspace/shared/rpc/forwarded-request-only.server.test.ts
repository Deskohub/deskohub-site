import "@/shared/testing/workspace-test-env";

import { expect, mock, test } from "bun:test";
import { readRequestHeaders } from "@deskohub/workspace-backend/shared/request-headers";
import { Config, ConfigProvider, Effect, Layer } from "effect";
import { HttpRouter, HttpServerResponse } from "effect/http";

const nextHeaders = await import("next/headers");
mock.module("next/headers", () => ({
  ...nextHeaders,
  headers: async () => new Headers({ "x-visitor": "visitor" }),
}));
const { toWorkspaceWebHandler } = await import(
  "@/shared/backend/workspace-effect"
);
const { ForwardedRequestOnly, provideToRoutes } = await import(
  "./forwarded-request-only.server"
);

const read = Effect.all([
  readRequestHeaders.pipe(
    Effect.map((headers) => headers.get("x-visitor") ?? "none"),
    Effect.orElseSucceed(() => "refused")
  ),
  Config.String("SYNTHETIC_SETTING").pipe(
    Config.withDefault("unset"),
    Effect.orDie
  ),
]);

/** Answers what a route reads while it builds and while it serves. */
const routes = Layer.effectDiscard(
  Effect.gen(function* () {
    const router = yield* HttpRouter.HttpRouter;
    const built = yield* read;
    yield* router.add(
      "GET",
      "/",
      Effect.map(read, (served) =>
        HttpServerResponse.text([built, served].join(" "))
      )
    );
  })
);

const answer = async (served: typeof routes) =>
  (
    await toWorkspaceWebHandler(served)(new Request("http://workspace.test/"))
  ).text();

test("a website route reads the visitor's request from Next", async () => {
  expect(await answer(routes)).toBe("visitor,unset visitor,unset");
});

test("a backend this process serves reads its own settings and never the visitor's request", async () => {
  const settings = ConfigProvider.layerAdd(
    ConfigProvider.fromUnknown({ SYNTHETIC_SETTING: "set" })
  );
  expect(
    await answer(
      routes.pipe(provideToRoutes(Layer.merge(settings, ForwardedRequestOnly)))
    )
  ).toBe("refused,set refused,set");
});

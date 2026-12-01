import { expect, test } from "bun:test";
import { ConfigProvider, Layer } from "effect";
import { HttpRouter } from "effect/http";
import { fioAccountPollRoute } from "./fio-account-poll-route";
import { workspaceHttpRouterOptions } from "./http-server";

const poll = async (
  env: Record<string, string>,
  headers: Record<string, string> = {}
) => {
  const server = HttpRouter.toWebHandler(
    fioAccountPollRoute(false).pipe(
      Layer.provide(ConfigProvider.layer(ConfigProvider.fromEnvRecord(env)))
    ),
    workspaceHttpRouterOptions
  );
  try {
    const response = await server.handler(
      new Request("http://localhost/api/queues/workspace/fio-account-poll", {
        method: "POST",
        headers,
        body: "{}",
      })
    );
    return response.status;
  } finally {
    await server.dispose();
  }
};

test("rejects a Fio account poll when the tasks invoker is not configured", async () => {
  expect(await poll({})).toBe(401);
});

test("rejects a Fio account poll without the tasks invoker's token", async () => {
  expect(
    await poll(
      {
        WORKSPACE_TASKS_AUDIENCE: "https://tasks-worker.workspace.test",
        WORKSPACE_TASKS_INVOKER_EMAIL: "tasks-invoker",
      },
      { "x-cloudtasks-taskname": "poll-1" }
    )
  ).toBe(401);
});

test("rejects a Fio account poll whose bearer token is not Google-signed", async () => {
  expect(
    await poll(
      {
        WORKSPACE_TASKS_AUDIENCE: "https://tasks-worker.workspace.test",
        WORKSPACE_TASKS_INVOKER_EMAIL: "tasks-invoker",
      },
      { authorization: "Bearer not-a-token" }
    )
  ).toBe(401);
});

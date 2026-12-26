import { afterEach, describe, expect, test } from "bun:test";
import {
  backendRevisionHeader,
  cloudRunRevisionHeader,
  nightlyWorkerServices,
  type PreviewRole,
  previewGenerationHeader,
  previewProbePath,
  previewRpcPath,
} from "@deskohub/workspace-cloud-run/preview-generation";
import { workspaceQueueContracts } from "@deskohub/workspace-infrastructure/src/contracts/queue-contracts";
import { workspaceScheduleContracts } from "@deskohub/workspace-infrastructure/src/contracts/schedule-contracts";
import { Redacted } from "effect";
import {
  build,
  callRpc,
  databaseUrl,
  declaredEnv,
  declaredProof,
  disposeHandlers,
  endpointOf,
  generationOf,
  get,
  headerRecord,
  otherDatabaseUrl,
  probe,
  routeInput,
  serve,
  serveRoutes,
  syntheticRpc,
  target,
} from "./preview-environment-routes.test-utils";

afterEach(disposeHandlers);

const workers = ["tasks-worker", "scheduler-worker"] as const;
const roles = ["api", ...workers] as const;
const healthPaths = ["/healthz", "/health"] as const;

const expectUnavailable = async (response: Response) => {
  expect(response.status).toBe(503);
  expect(headerRecord(response)).toEqual({
    "cache-control": "private, no-store",
  });
  expect(await response.text()).toBe("");
};

const expectHealthy = async (response: Response) => {
  expect(response.status).toBe(200);
  expect(response.headers.get("cache-control")).toBe("private, no-store");
  expect(response.headers.get(previewGenerationHeader)).toBeNull();
  expect(await response.text()).toBe("ok");
};

const expectNotFound = (response: Response) => {
  expect(response.status).toBe(404);
  expect(response.headers.get(previewGenerationHeader)).toBeNull();
};

const expectProof = async (response: Response, expected = target()) => {
  const body = declaredProof(expected);
  expect(response.status).toBe(200);
  expect(response.headers.get("cache-control")).toBe("private, no-store");
  expect(response.headers.get(previewGenerationHeader)).toBe(body.generation);
  expect(await response.json()).toEqual(body);
};

const expectRpcReply = async (response: Response, expected = target()) => {
  const body = declaredProof(expected);
  expect(response.status).toBe(200);
  expect(response.headers.get("cache-control")).toBe("private, no-store");
  expect(response.headers.get(backendRevisionHeader)).toBe(body.commitSha);
  expect(response.headers.get(cloudRunRevisionHeader)).toBe(
    body.cloudRunRevision
  );
  expect(response.headers.get(previewGenerationHeader)).toBe(body.generation);
  expect(await response.text()).toBe("synthetic rpc reply");
};

type Handler = ReturnType<typeof serve>;

/** Health, probe and RPC are all refused; nothing reaches the RPC routes. */
const expectRefused = async (
  handler: Handler,
  rpc: ReturnType<typeof syntheticRpc>,
  generation = generationOf()
) => {
  for (const path of healthPaths) {
    await expectUnavailable(await get(handler, path));
  }
  await expectUnavailable(await probe(handler, generation));
  await expectUnavailable(await callRpc(handler, generation));
  expect(rpc.builds).toEqual([]);
  expect(rpc.dispatches).toEqual([]);
};

/** Paths a production, development, pilot, task or cron router serves. */
const foreignRequests = (generation = generationOf()) =>
  [
    ["POST", "/rpc"],
    ["GET", "/rpc"],
    ["POST", `${previewRpcPath}/other`],
    ["GET", "/"],
    ["POST", "/webhooks/dotypos"],
    ...workspaceQueueContracts.map(({ handlerPath }) => ["POST", handlerPath]),
    ...workspaceScheduleContracts.map(({ handlerPath }) => [
      "GET",
      handlerPath,
    ]),
    ["GET", "/api/internal/other"],
  ].map(
    ([method, path]) =>
      new Request(`http://localhost${path}`, {
        method,
        headers: { [previewGenerationHeader]: generation },
        ...(method === "POST" ? { body: "{}" } : {}),
      })
  );

describe("previewEnvironmentRoutes health", () => {
  test.each(roles)("a correctly bound %s is healthy", async (role) => {
    const handler = serve(routeInput(role));
    for (const path of healthPaths) {
      await expectHealthy(await get(handler, path));
      await expectHealthy(await get(handler, path));
    }
  });

  test.each(roles)(
    "health keeps no binding, credential or env value for %s",
    async (role) => {
      const handler = serve(routeInput(role));
      const env = declaredEnv(role);
      for (const path of healthPaths) {
        const response = await get(handler, path);
        const text = [
          ...[...response.headers].flat(),
          await response.text(),
        ].join("\n");
        for (const secret of [
          databaseUrl,
          "synthetic-secret",
          target().databaseEndpoint,
          target().deploymentId,
          target().neonBranchId,
          target().headRef,
          target().commitSha,
          generationOf(),
          env.K_REVISION ?? "",
          env.WORKSPACE_PREVIEW_WORKER_ORIGIN ?? "",
          env.WORKSPACE_PREVIEW_BRANCH_TAG ?? "",
        ]) {
          expect(secret).not.toBe("");
          expect(text).not.toContain(secret);
        }
      }
    }
  );

  test.each(roles)(
    "a %s bound as another role is unavailable",
    async (role) => {
      for (const other of roles.filter((candidate) => candidate !== role)) {
        const rpc = syntheticRpc();
        await expectRefused(
          serve(routeInput(role, { env: declaredEnv(other) }), rpc),
          rpc
        );
      }
    }
  );

  test.each(["webhooks", "", "API", "constructor", "__proto__", undefined])(
    "an unknown role %p is unavailable even with an API binding",
    async (role) => {
      const rpc = syntheticRpc();
      await expectRefused(serve({ ...routeInput("api"), role }, rpc), rpc);
    }
  );

  test.each(workers)(
    "a nightly %s is not a preview runtime here",
    async (role) => {
      const rpc = syntheticRpc();
      const env = {
        ...declaredEnv(role),
        K_SERVICE: nightlyWorkerServices[role],
      };
      await expectRefused(serve(routeInput(role, { env }), rpc), rpc);
    }
  );
});

describe("previewEnvironmentRoutes binding", () => {
  const drifts = [
    "K_SERVICE",
    "K_REVISION",
    "WORKSPACE_SERVICE_ROLE",
    "WORKSPACE_DEPLOYMENT_STAGE",
    "WORKSPACE_PREVIEW_COMMIT_SHA",
    "WORKSPACE_PREVIEW_DEPLOYMENT_ID",
    "WORKSPACE_PREVIEW_BRANCH_TAG",
    "WORKSPACE_PREVIEW_NEON_BRANCH_ID",
    "WORKSPACE_PREVIEW_DATABASE_ENDPOINT",
    "WORKSPACE_PREVIEW_WORKER_ORIGIN",
  ] as const;

  for (const role of roles) {
    test.each(drifts)(
      `a ${role} with a drifting %s is unavailable`,
      async (name) => {
        for (const env of [
          { ...declaredEnv(role), [name]: `${declaredEnv(role)[name]}x` },
          { ...declaredEnv(role), [name]: "" },
          { ...declaredEnv(role), [name]: undefined },
        ]) {
          const rpc = syntheticRpc();
          await expectRefused(serve(routeInput(role, { env }), rpc), rpc);
        }
      }
    );

    test.each(drifts)(
      `a ${role} requires %s as the binding's own field`,
      async (name) => {
        const { [name]: value, ...rest } = declaredEnv(role);
        const env = Object.assign(Object.create({ [name]: value }), rest);
        expect(env[name]).toBe(value);
        const rpc = syntheticRpc();
        await expectRefused(serve(routeInput(role, { env }), rpc), rpc);
      }
    );
  }

  test.each(roles)(
    "a %s ignores extra env and still proves its binding",
    async (role) => {
      const env = { ...declaredEnv(role), WORKSPACE_EXTRA: "synthetic" };
      await expectHealthy(
        await get(serve(routeInput(role, { env })), "/healthz")
      );
    }
  );

  test.each([
    ["commit", { commitSha: "c".repeat(40) }],
    ["deployment", { deploymentId: "dpl_SyntheticOther" }],
    ["Neon branch", { neonBranchId: "br-synthetic-other" }],
    ["database endpoint", { databaseEndpoint: endpointOf(otherDatabaseUrl) }],
    ["head ref", { headRef: "feat/1878-other-branch" }],
  ] as const)(
    "each role refuses a binding for another %s",
    async (_, overrides) => {
      for (const role of roles) {
        const rpc = syntheticRpc();
        const other = target(overrides);
        await expectRefused(
          serve(routeInput(role, { env: declaredEnv(role, other) }), rpc),
          rpc,
          generationOf(other)
        );
      }
    }
  );

  test("each role refuses a same-head sibling PR's binding", async () => {
    const sibling = target({ prNumber: 1879 });
    for (const role of roles) {
      const rpc = syntheticRpc();
      const handler = serve(
        routeInput(role, { env: declaredEnv(role, sibling) }),
        rpc
      );
      await expectRefused(handler, rpc, generationOf(sibling));
      await expectRefused(handler, rpc);
    }
  });

  test("the verified API refuses a same-head sibling PR's generation before dispatch", async () => {
    const rpc = syntheticRpc();
    const handler = serve(routeInput("api"), rpc);
    const sibling = generationOf(target({ prNumber: 1879 }));
    await expectUnavailable(await probe(handler, sibling));
    await expectUnavailable(await callRpc(handler, sibling));
    expect(rpc.dispatches).toEqual([]);
  });

  test("a malformed expected target is unavailable for every role", async () => {
    for (const role of roles) {
      for (const expected of [
        target({ prNumber: 0 }),
        target({ headRef: "main" }),
        target({ commitSha: "A".repeat(40) }),
        undefined,
      ]) {
        const rpc = syntheticRpc();
        await expectRefused(serve(routeInput(role, { expected }), rpc), rpc);
      }
    }
  });
});

describe("previewEnvironmentRoutes database", () => {
  test.each(roles)(
    "a %s with an absent or invalid database is unavailable",
    async (role) => {
      for (const url of [
        undefined,
        null,
        databaseUrl,
        Redacted.make(otherDatabaseUrl),
        Redacted.make(""),
        Redacted.make("not a url"),
      ]) {
        const rpc = syntheticRpc();
        await expectRefused(
          serve({ ...routeInput(role), databaseUrl: url }, rpc),
          rpc
        );
      }
    }
  );
});

describe("previewEnvironmentRoutes generations", () => {
  const stale = target({ commitSha: "b".repeat(40) });
  const updated = target({
    commitSha: "c".repeat(40),
    deploymentId: "dpl_Synthetic1878Updated",
  });

  test.each(roles)(
    "a %s still bound to the stale generation is refused for the update",
    async (role) => {
      const rpc = syntheticRpc();
      await expectRefused(
        serve(
          routeInput(role, {
            expected: updated,
            env: declaredEnv(role, stale),
          }),
          rpc
        ),
        rpc,
        generationOf(updated)
      );
    }
  );

  test("the updated API serves only the updated generation", async () => {
    const rpc = syntheticRpc();
    const handler = serve(
      routeInput("api", {
        expected: updated,
        env: declaredEnv("api", updated),
      }),
      rpc
    );
    await expectHealthy(await get(handler, "/healthz"));
    await expectProof(await probe(handler, generationOf(updated)), updated);
    await expectRpcReply(
      await callRpc(handler, generationOf(updated)),
      updated
    );
    for (const old of [generationOf(stale), generationOf()]) {
      await expectUnavailable(await probe(handler, old));
      await expectUnavailable(await callRpc(handler, old));
    }
    expect(rpc.dispatches).toEqual([`POST ${previewRpcPath}`]);
  });

  test("the stale API keeps refusing the updated generation", async () => {
    const rpc = syntheticRpc();
    const handler = serve(
      routeInput("api", { expected: stale, env: declaredEnv("api", stale) }),
      rpc
    );
    await expectUnavailable(await probe(handler, generationOf(updated)));
    await expectUnavailable(await callRpc(handler, generationOf(updated)));
    expect(rpc.dispatches).toEqual([]);
  });
});

describe("previewEnvironmentRoutes API", () => {
  test("serves the probe and dispatches the preview RPC under one proof", async () => {
    const rpc = syntheticRpc();
    const handler = serve(routeInput("api"), rpc);
    await expectProof(await probe(handler));
    await expectRpcReply(await callRpc(handler));
    await expectRpcReply(await callRpc(handler));
    expect(rpc.builds).toEqual([previewRpcPath]);
    expect(rpc.dispatches).toEqual([
      `POST ${previewRpcPath}`,
      `POST ${previewRpcPath}`,
    ]);
  });

  test("refuses an absent, wrong, padded or repeated generation before dispatch", async () => {
    const rpc = syntheticRpc();
    const handler = serve(routeInput("api"), rpc);
    const generation = generationOf();
    await expectUnavailable(await callRpc(handler, null));
    for (const value of ["", generation.toUpperCase(), `${generation}0`]) {
      await expectUnavailable(await probe(handler, value));
      await expectUnavailable(await callRpc(handler, value));
    }
    await expectUnavailable(
      await callRpc(handler, null, {
        headers: [
          [previewGenerationHeader, generation],
          [previewGenerationHeader, generation],
        ],
      })
    );
    expect(rpc.dispatches).toEqual([]);
  });

  test("does not let the RPC routes serve beyond the preview RPC path", async () => {
    const rpc = syntheticRpc("*");
    const handler = serve(routeInput("api"), rpc);
    for (const method of ["GET", "PUT", "DELETE"]) {
      await expectUnavailable(
        await handler(
          new Request(`http://localhost${previewRpcPath}`, {
            method,
            headers: { [previewGenerationHeader]: generationOf() },
          })
        )
      );
    }
    await expectUnavailable(
      await callRpc(handler, generationOf(), { path: `${previewRpcPath}?x` })
    );
    expect(rpc.dispatches).toEqual([]);
  });

  test("keeps production, development, pilot, task and cron endpoints unavailable", async () => {
    const rpc = syntheticRpc();
    const handler = serve(routeInput("api"), rpc);
    for (const request of foreignRequests()) {
      expectNotFound(await handler(request));
    }
    expect(rpc.dispatches).toEqual([]);
  });
});

describe("previewEnvironmentRoutes workers", () => {
  test.each(workers)(
    "a verified %s is healthy but never serves the preview API",
    async (role) => {
      const rpc = syntheticRpc();
      const handler = serve(routeInput(role), rpc);
      await expectHealthy(await get(handler, "/healthz"));
      await expectUnavailable(await probe(handler));
      await expectUnavailable(await callRpc(handler));
      for (const request of foreignRequests()) {
        expectNotFound(await handler(request));
      }
      expect(rpc.builds).toEqual([]);
      expect(rpc.dispatches).toEqual([]);
    }
  );

  test.each(workers)(
    "an invalid %s never falls back to its production routes",
    async (role) => {
      const rpc = syntheticRpc();
      const handler = serve(
        routeInput(role, {
          env: declaredEnv(role, target({ prNumber: 1879 })),
        }),
        rpc
      );
      for (const request of foreignRequests()) {
        expectNotFound(await handler(request));
      }
      expect(rpc.builds).toEqual([]);
    }
  );
});

describe("previewEnvironmentRoutes snapshot", () => {
  test("reads each input field exactly once, when constructed", async () => {
    const reads: string[] = [];
    const fields = routeInput("api");
    const input = Object.defineProperties(
      {},
      Object.fromEntries(
        Object.entries(fields).map(([name, value]) => [
          name,
          {
            enumerable: true,
            get: () => {
              reads.push(name);
              return value;
            },
          },
        ])
      )
    );
    const routes = build(input);
    expect(reads.toSorted()).toEqual([
      "databaseUrl",
      "env",
      "expected",
      "role",
    ]);
    const handler = serveRoutes(routes);
    await expectHealthy(await get(handler, "/healthz"));
    await expectRpcReply(await callRpc(handler));
    expect(reads.toSorted()).toEqual([
      "databaseUrl",
      "env",
      "expected",
      "role",
    ]);
  });

  test.each(roles)(
    "a %s keeps its decision when the caller mutates the input before it builds",
    async (role) => {
      const input = routeInput(role);
      const routes = build(input);
      Object.assign(input, {
        role: "tasks-worker" === role ? "api" : "tasks-worker",
      });
      Object.assign(input.env, declaredEnv(role, target({ prNumber: 1879 })));
      Object.assign(input.expected, { prNumber: 1879 });
      const handler = serveRoutes(routes);
      await expectHealthy(await get(handler, "/health"));
      if (role === "api") {
        await expectProof(await probe(handler));
        await expectRpcReply(await callRpc(handler));
      }
    }
  );

  test("the API keeps its proof when the caller mutates the input after it builds", async () => {
    const input = routeInput("api");
    const handler = serve(input);
    Object.assign(input.env, { WORKSPACE_PREVIEW_COMMIT_SHA: "c".repeat(40) });
    Object.assign(input.expected, { commitSha: "c".repeat(40) });
    Object.assign(input, { role: "tasks-worker", databaseUrl: undefined });
    await expectHealthy(await get(handler, "/healthz"));
    await expectProof(await probe(handler));
    await expectRpcReply(await callRpc(handler));
  });

  test("an invalid build stays refused when the caller corrects the input", async () => {
    const rpc = syntheticRpc();
    const input = routeInput("api", { env: declaredEnv("tasks-worker") });
    const routes = build(input, rpc);
    Object.assign(input.env, declaredEnv("api"));
    await expectRefused(serveRoutes(routes), rpc);
  });

  test("a caller cannot change a served proof", async () => {
    const handler = serve(routeInput("api"));
    const first = await (await probe(handler)).json();
    first.commitSha = "c".repeat(40);
    await expectProof(await probe(handler));
  });

  test("a throwing input is unavailable rather than an error", async () => {
    const rpc = syntheticRpc();
    const input = {
      ...routeInput("api"),
      get env(): never {
        throw new Error("synthetic");
      },
    };
    await expectRefused(serve(input, rpc), rpc);
  });
});

describe("previewEnvironmentRoutes process", () => {
  const processBinding = (role: PreviewRole) => ({
    ...declaredEnv(role),
    DATABASE_URL: databaseUrl,
  });

  const withProcessEnv = async (
    env: Record<string, string | undefined>,
    run: () => Promise<void>
  ) => {
    const saved = Object.fromEntries(
      Object.keys(env).map((name) => [name, process.env[name]])
    );
    Object.assign(process.env, env);
    try {
      await run();
    } finally {
      for (const [name, value] of Object.entries(saved)) {
        if (value === undefined) delete process.env[name];
        else process.env[name] = value;
      }
    }
  };

  test("never falls back to a valid process environment", async () => {
    await withProcessEnv(processBinding("api"), async () => {
      for (const input of [
        routeInput("api", { env: {} }),
        routeInput("api", { env: declaredEnv("tasks-worker") }),
        { ...routeInput("api"), databaseUrl: undefined },
      ]) {
        const rpc = syntheticRpc();
        await expectRefused(serve(input, rpc), rpc);
      }
    });
  });

  test("takes its target from the input, not the process", async () => {
    const other = target({ prNumber: 1879 });
    await withProcessEnv(processBinding("api"), async () => {
      const rpc = syntheticRpc();
      const handler = serve(
        routeInput("api", { expected: other, env: declaredEnv("api", other) }),
        rpc
      );
      await expectProof(await probe(handler, generationOf(other)), other);
      await expectUnavailable(await callRpc(handler));
      expect(rpc.dispatches).toEqual([]);
    });
  });

  test("serves no probe path variant", async () => {
    const handler = serve(routeInput("api"));
    expectNotFound(await probe(handler, generationOf(), { method: "POST" }));
    expectNotFound(await get(handler, `${previewProbePath}/x`));
  });
});

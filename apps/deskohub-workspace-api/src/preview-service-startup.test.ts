import { afterEach, describe, expect, test } from "bun:test";
import type { QueueConsumer } from "@deskohub/workspace-backend/shared/backend/queue/queue-consumer";
import { workspaceQueueTopics } from "@deskohub/workspace-backend/shared/backend/queue/workspace-queue-topics";
import { previewQueueTopics } from "@deskohub/workspace-cloud-run/preview-environment";
import { encodePreviewEnvironmentBinding } from "@deskohub/workspace-cloud-run/preview-environment-binding";
import {
  type PreviewRole,
  previewRpcPath,
} from "@deskohub/workspace-cloud-run/preview-generation";
import type { PreviewProofTarget } from "@deskohub/workspace-cloud-run/preview-proof-target";
import { workspaceScheduleContracts } from "@deskohub/workspace-infrastructure/src/contracts/schedule-contracts";
import { Effect, Redacted } from "effect";
import { HttpRouter } from "effect/http";
import type { PreviewCacheTaskTransport } from "./preview-cache-task";
import {
  callRpc,
  declaredProof,
  get,
  headerRecord,
  probe,
  syntheticRpc,
} from "./preview-environment-routes.test-utils";
import {
  databaseUrl,
  envFor,
  foreignSigner,
  identityOf,
  later,
  own,
  sibling,
  signer,
  taskRequest,
  tokenFor,
} from "./preview-queue-task.test-utils";
import { previewServiceStartup } from "./preview-service-startup";

const paid = "workspace-paid-fulfillment";
const originOf = (expected: PreviewProofTarget) =>
  `https://workspace-synthetic-${expected.prNumber}.vercel.app`;
const origin = originOf(own);
const otherDatabaseUrl =
  "postgresql://synthetic:synthetic@ep-synthetic-queue-task-2.eu-central-1.aws.neon.tech/neondb?sslmode=require";

/** The record a trusted controller delivers for `expected`. */
const bindingFor = (expected: PreviewProofTarget = own) => {
  const bytes = encodePreviewEnvironmentBinding({
    expected,
    deployment: { id: expected.deploymentId, origin: originOf(expected) },
  });
  if (!bytes) throw new Error("synthetic binding must encode");
  return bytes;
};
const recordText = () => new TextDecoder().decode(bindingFor());
const bytesOf = (text: string) => new TextEncoder().encode(text);

/** The container env Cloud Run gives `role`, as the stack pins it. */
const containerEnv = (
  role: PreviewRole,
  expected: PreviewProofTarget = own
): Record<string, string | undefined> => ({
  ...envFor(expected, role),
  ...(role === "tasks-worker"
    ? { WORKSPACE_CACHE_INVALIDATION_FRONTEND_ORIGIN: originOf(expected) }
    : {}),
});

/** Records every RPC build, transport use and consumer call. */
const world = () => {
  const calls: string[] = [];
  const rpc = syntheticRpc();
  const consume: QueueConsumer<never> = (delivery) =>
    Effect.sync(() => {
      calls.push(`consume ${delivery.topic}`);
      return { _tag: "Handled" };
    });
  const consumers = {
    "workspace-email-automation-unit": consume,
    [paid]: consume,
    "workspace-late-payment-recovery": consume,
    "workspace-reservation-hold-cleanup": consume,
  };
  const transport: PreviewCacheTaskTransport = {
    keys: async () => {
      calls.push("keys");
      return signer.publicKey;
    },
    mintIdToken: () => Effect.die("unexpected mint"),
    send: () => Effect.die("unexpected callback"),
  };
  const common = (role: PreviewRole) => ({
    binding: bindingFor(),
    env: containerEnv(role),
    databaseUrl: Redacted.make(databaseUrl),
  });
  return {
    calls,
    rpc,
    consumers,
    transport,
    api: () => ({
      ...common("api"),
      role: "api" as const,
      apiRoutes: rpc.apiRoutes,
    }),
    tasks: () => ({
      ...common("tasks-worker"),
      role: "tasks-worker" as const,
      transport,
      consumers,
    }),
    scheduler: () => ({
      ...common("scheduler-worker"),
      role: "scheduler-worker" as const,
    }),
  };
};
type World = ReturnType<typeof world>;
type Handler = (request: Request) => Promise<Response>;

const disposers: Array<() => Promise<void>> = [];
afterEach(async () => {
  await Promise.all(disposers.splice(0).map((dispose) => dispose()));
});

/** Starts a service from any input, typed or not, as a host would. */
const start = (input: unknown): Handler => {
  const routes = Reflect.apply(previewServiceStartup, undefined, [
    input,
  ]) as ReturnType<typeof previewServiceStartup<never, never>>;
  const { handler, dispose } = HttpRouter.toWebHandler(routes, {
    disableLogger: true,
  });
  disposers.push(dispose);
  return handler;
};

const healthPaths = ["/healthz", "/health"] as const;
const workerUrl = (path: string) => `https://worker.invalid${path}`;

const expectHealthy = async (handler: Handler) => {
  for (const path of healthPaths) {
    const response = await get(handler, path);
    expect(response.status).toBe(200);
    expect(await response.text()).toBe("ok");
  }
};

const expectProof = async (handler: Handler, expected = own) => {
  const response = await probe(handler, identityOf(expected).generation);
  expect(response.status).toBe(200);
  expect(await response.json()).toEqual(declaredProof(expected));
};

/** Health refused, and no request reaches an RPC route, consumer or key. */
const expectUnavailable = async ({ calls, rpc }: World, handler: Handler) => {
  for (const path of healthPaths) {
    const response = await get(handler, path);
    expect(response.status).toBe(503);
    expect(headerRecord(response)).toEqual({
      "cache-control": "private, no-store",
    });
    expect(await response.text()).toBe("");
  }
  const { generation } = identityOf(own);
  expect((await probe(handler, generation)).status).not.toBe(200);
  expect((await callRpc(handler, generation)).status).not.toBe(200);
  for (const topic of previewQueueTopics) {
    const request = taskRequest(topic);
    expect((await handler(request)).status).not.toBe(200);
    expect(request.bodyUsed).toBe(false);
  }
  expect(rpc.builds).toEqual([]);
  expect(rpc.dispatches).toEqual([]);
  expect(calls).toEqual([]);
};

describe("previewServiceStartup api", () => {
  test("serves the bound API's proof and preview RPC", async () => {
    const w = world();
    const handler = start(w.api());
    await expectHealthy(handler);
    await expectProof(handler);
    const reply = await callRpc(handler, identityOf(own).generation);
    expect(reply.status).toBe(200);
    expect(await reply.text()).toBe("synthetic rpc reply");
    expect(w.rpc.builds).toEqual([previewRpcPath]);
    expect(w.rpc.dispatches).toHaveLength(1);
  });

  test("refuses RPC for another generation and serves no task or cron path", async () => {
    const w = world();
    const handler = start(w.api());
    expect(
      (await callRpc(handler, identityOf(sibling).generation)).status
    ).not.toBe(200);
    expect((await callRpc(handler, null)).status).not.toBe(200);
    for (const topic of previewQueueTopics) {
      expect((await handler(taskRequest(topic))).status).toBe(404);
    }
    for (const { handlerPath } of workspaceScheduleContracts) {
      expect((await get(handler, handlerPath)).status).toBe(404);
    }
    expect(w.rpc.dispatches).toEqual([]);
    expect(w.calls).toEqual([]);
  });
});

describe("previewServiceStartup tasks worker", () => {
  test("handles a task from the bound queue's verified caller", async () => {
    const w = world();
    const handler = start(w.tasks());
    await expectHealthy(handler);
    expect((await handler(taskRequest(paid))).status).toBe(200);
    expect(w.calls).toEqual(["keys", `consume ${paid}`]);
  });

  test("refuses a caller the bound queue does not sign for", async () => {
    const w = world();
    const handler = start(w.tasks());
    const forged = await tokenFor({}, { key: foreignSigner.privateKey });
    const siblingCaller = await tokenFor({}, { expected: sibling });
    for (const token of [forged, siblingCaller]) {
      const response = await handler(
        taskRequest(paid, { headers: { authorization: `Bearer ${token}` } })
      );
      expect(response.status).not.toBe(200);
    }
    const siblingTask = taskRequest(paid, { expected: sibling });
    expect((await handler(siblingTask)).status).not.toBe(200);
    expect(w.calls.filter((call) => call !== "keys")).toEqual([]);
  });

  test("serves no API, cron or production-only path", async () => {
    const w = world();
    const handler = start(w.tasks());
    const { generation } = identityOf(own);
    expect((await probe(handler, generation)).status).not.toBe(200);
    expect((await callRpc(handler, generation)).status).not.toBe(200);
    for (const { handlerPath } of workspaceScheduleContracts) {
      expect((await handler(new Request(workerUrl(handlerPath)))).status).toBe(
        404
      );
    }
    const campaign = workspaceQueueTopics["workspace-email-campaign-send"];
    expect(
      (await handler(new Request(workerUrl(campaign), { method: "POST" })))
        .status
    ).toBe(404);
    expect(w.rpc.builds).toEqual([]);
    expect(w.calls).toEqual([]);
  });
});

describe("previewServiceStartup scheduler worker", () => {
  test("is healthy and serves no cron, task or API path", async () => {
    const w = world();
    const handler = start(w.scheduler());
    await expectHealthy(handler);
    for (const { handlerPath } of workspaceScheduleContracts) {
      expect((await handler(new Request(workerUrl(handlerPath)))).status).toBe(
        404
      );
    }
    for (const topic of previewQueueTopics) {
      const request = taskRequest(topic);
      expect((await handler(request)).status).toBe(404);
      expect(request.bodyUsed).toBe(false);
    }
    const { generation } = identityOf(own);
    expect((await probe(handler, generation)).status).not.toBe(200);
    expect((await callRpc(handler, generation)).status).not.toBe(200);
    expect(w.calls).toEqual([]);
  });
});

type Role = "api" | "tasks" | "scheduler";
const roles: Role[] = ["api", "tasks", "scheduler"];
const envRole = {
  api: "api",
  tasks: "tasks-worker",
  scheduler: "scheduler-worker",
} as const;
type Input = Record<string, unknown>;
type Breakage = readonly [string, (input: Input, role: Role, w: World) => void];

const breakages: Breakage[] = [
  ["no binding", (input) => Reflect.deleteProperty(input, "binding")],
  [
    "an empty binding",
    (input) => {
      input.binding = new Uint8Array();
    },
  ],
  [
    "a binding of plain numbers",
    (input) => {
      input.binding = [...bindingFor()];
    },
  ],
  [
    "a binding as text",
    (input) => {
      input.binding = recordText();
    },
  ],
  [
    "a binding as a decoded object",
    (input) => {
      input.binding = {
        expected: own,
        deployment: { id: own.deploymentId, origin },
      };
    },
  ],
  [
    "a truncated record",
    (input) => {
      input.binding = bindingFor().slice(0, -1);
    },
  ],
  [
    "a record with a byte order mark",
    (input) => {
      input.binding = bytesOf(`\uFEFF${recordText()}`);
    },
  ],
  [
    "a record with whitespace",
    (input) => {
      input.binding = bytesOf(
        JSON.stringify(JSON.parse(recordText()), null, 1)
      );
    },
  ],
  [
    "a record with an extra field",
    (input) => {
      input.binding = bytesOf(recordText().replace("{", '{"role":"api",'));
    },
  ],
  [
    "a record of another schema",
    (input) => {
      input.binding = bytesOf(recordText().replace("/v1", "/v2"));
    },
  ],
  [
    "a binding from a later push",
    (input) => {
      input.binding = bindingFor(later);
    },
  ],
  [
    "a binding for a sibling PR at the same head",
    (input) => {
      input.binding = bindingFor(sibling);
    },
  ],
  [
    "the env of a later push",
    (input, role) => {
      input.env = containerEnv(envRole[role], later);
    },
  ],
  [
    "the env of a sibling PR at the same head",
    (input, role) => {
      input.env = containerEnv(envRole[role], sibling);
    },
  ],
  ["no env", (input) => Reflect.deleteProperty(input, "env")],
  [
    "an empty env",
    (input) => {
      input.env = {};
    },
  ],
  [
    "the env of another role",
    (input, role) => {
      input.env = containerEnv(role === "api" ? "scheduler-worker" : "api");
    },
  ],
  [
    "a nightly service name",
    (input) => {
      Reflect.set(input.env as object, "K_SERVICE", "workspace-tasks-nightly");
    },
  ],
  [
    "a main deployment stage",
    (input) => {
      Reflect.set(
        input.env as object,
        "WORKSPACE_DEPLOYMENT_STAGE",
        "production"
      );
    },
  ],
  [
    "an inherited env",
    (input) => {
      input.env = Object.create(input.env as object);
    },
  ],
  [
    "another database",
    (input) => {
      input.databaseUrl = Redacted.make(otherDatabaseUrl);
    },
  ],
  [
    "an unredacted database URL",
    (input) => {
      input.databaseUrl = databaseUrl;
    },
  ],
  ["no database URL", (input) => Reflect.deleteProperty(input, "databaseUrl")],
  ...["role", "binding", "env", "databaseUrl"].map(
    (key) =>
      [
        `an inherited ${key} startup field`,
        (input: Input) => {
          Object.setPrototypeOf(input, { [key]: input[key] });
          Reflect.deleteProperty(input, key);
        },
      ] as const
  ),
  ["no role", (input) => Reflect.deleteProperty(input, "role")],
  [
    "an unknown role",
    (input) => {
      input.role = "pilot";
    },
  ],
  [
    "an inherited role name",
    (input) => {
      input.role = "toString";
    },
  ],
  [
    "another declared role",
    (input, role) => {
      input.role = role === "api" ? "scheduler-worker" : "api";
    },
  ],
  [
    "an API factory on a worker or none on the API",
    (input, role, w) => {
      if (role === "api") Reflect.deleteProperty(input, "apiRoutes");
      else input.apiRoutes = w.rpc.apiRoutes;
    },
  ],
  [
    "an API factory that is not callable",
    (input, role) => {
      if (role === "api") input.apiRoutes = {};
      else input.apiRoutes = () => undefined;
    },
  ],
  [
    "task dependencies on the wrong role or missing",
    (input, role, w) => {
      if (role === "tasks") Reflect.deleteProperty(input, "consumers");
      else
        Object.assign(input, {
          transport: w.transport,
          consumers: w.consumers,
        });
    },
  ],
  [
    "a stray dependency",
    (input) => {
      input.fetch = globalThis.fetch;
    },
  ],
  [
    "a symbol dependency",
    (input) => {
      Reflect.set(input, Symbol("fetch"), 1);
    },
  ],
];

describe("previewServiceStartup fails closed", () => {
  for (const role of roles) {
    test.each(breakages)(`${role} with %s`, async (_, breakInput) => {
      const w = world();
      const input: Input = w[role]();
      breakInput(input, role, w);
      await expectUnavailable(w, start(input));
    });
  }

  test.each(["api", "tasks"] as const)(
    "%s with the cache frontend taken only from env",
    async (role) => {
      const w = world();
      const input: Input = w[role]();
      Reflect.deleteProperty(input, "binding");
      Reflect.set(
        input.env as object,
        "WORKSPACE_CACHE_INVALIDATION_FRONTEND_ORIGIN",
        origin
      );
      await expectUnavailable(w, start(input));
    }
  );

  test("tasks worker without the pinned frontend origin", async () => {
    const w = world();
    const input = w.tasks();
    Reflect.deleteProperty(
      input.env,
      "WORKSPACE_CACHE_INVALIDATION_FRONTEND_ORIGIN"
    );
    await expectUnavailable(w, start(input));
  });

  test("tasks worker pinned to another frontend", async () => {
    const w = world();
    const input = w.tasks();
    input.env.WORKSPACE_CACHE_INVALIDATION_FRONTEND_ORIGIN = originOf(sibling);
    await expectUnavailable(w, start(input));
  });

  test.each([null, undefined, "api", 1, []])("input %p", async (input) => {
    await expectUnavailable(world(), start(input));
  });
});

describe("previewServiceStartup snapshots once", () => {
  test("ignores every change to the input after startup", async () => {
    const w = world();
    const api = w.api();
    const handler = start(api);
    api.binding.fill(0);
    Object.assign(api, {
      role: "scheduler-worker",
      databaseUrl: Redacted.make(otherDatabaseUrl),
      apiRoutes: () => {
        throw new Error("replaced factory");
      },
    });
    Object.assign(api.env, containerEnv("api", sibling));
    await expectHealthy(handler);
    await expectProof(handler);

    const tasks = w.tasks();
    const worker = start(tasks);
    tasks.binding.set(bindingFor(sibling).subarray(0, tasks.binding.length));
    tasks.env.WORKSPACE_CACHE_INVALIDATION_FRONTEND_ORIGIN = originOf(sibling);
    Reflect.deleteProperty(tasks.consumers, paid);
    Reflect.deleteProperty(tasks.transport, "keys");
    await expectHealthy(worker);
    expect((await worker(taskRequest(paid))).status).toBe(200);
  });

  test("never recovers when a broken input is repaired after startup", async () => {
    const w = world();
    const input = w.api();
    const good = bindingFor();
    input.binding = bindingFor(later);
    const handler = start(input);
    input.binding = good;
    await expectUnavailable(w, handler);
  });

  test("reads each getter once and keeps its first answer", async () => {
    const valid = world();
    const reads: string[] = [];
    const drifting = (name: string, first: unknown, then: unknown) => ({
      enumerable: true,
      get() {
        reads.push(name);
        return reads.filter((read) => read === name).length === 1
          ? first
          : then;
      },
    });
    const input = valid.api();
    Object.defineProperties(input, {
      role: drifting("role", "api", "tasks-worker"),
      binding: drifting("binding", bindingFor(), bindingFor(sibling)),
      databaseUrl: drifting(
        "databaseUrl",
        Redacted.make(databaseUrl),
        Redacted.make(otherDatabaseUrl)
      ),
    });
    Object.defineProperty(
      input.env,
      "WORKSPACE_PREVIEW_COMMIT_SHA",
      drifting("commit", own.commitSha, later.commitSha)
    );
    const handler = start(input);
    await expectHealthy(handler);
    await expectProof(handler);
    expect(reads.sort()).toEqual(["binding", "commit", "databaseUrl", "role"]);

    const broken = world();
    const reversed = broken.api();
    Object.defineProperty(
      reversed,
      "binding",
      drifting("late binding", bindingFor(sibling), bindingFor())
    );
    await expectUnavailable(broken, start(reversed));
    expect(reads.filter((read) => read === "late binding")).toEqual([
      "late binding",
    ]);
  });
});

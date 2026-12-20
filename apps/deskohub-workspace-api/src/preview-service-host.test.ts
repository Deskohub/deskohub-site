import { afterEach, describe, expect, test } from "bun:test";
import { ConfiguredCloudTasksPublisher } from "@deskohub/workspace-backend/shared/backend/queue/configured-cloud-tasks-publisher";
import type { QueueConsumer } from "@deskohub/workspace-backend/shared/backend/queue/queue-consumer";
import { QueuePublisher } from "@deskohub/workspace-backend/shared/backend/queue/queue-publisher";
import { workspaceQueueTopics } from "@deskohub/workspace-backend/shared/backend/queue/workspace-queue-topics";
import { previewQueueTopics } from "@deskohub/workspace-cloud-run/preview-environment";
import {
  encodePreviewEnvironmentBinding,
  maxPreviewBindingBytes,
} from "@deskohub/workspace-cloud-run/preview-environment-binding";
import {
  type PreviewRole,
  previewRpcPath,
} from "@deskohub/workspace-cloud-run/preview-generation";
import type { PreviewProofTarget } from "@deskohub/workspace-cloud-run/preview-proof-target";
import { sha256Hex } from "@deskohub/workspace-cloud-run/sha256";
import { workspaceScheduleContracts } from "@deskohub/workspace-infrastructure/src/contracts/schedule-contracts";
import { Config, Effect, Layer, Redacted } from "effect";
import { HttpRouter, HttpServerResponse } from "effect/http";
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
import { previewServiceHost } from "./preview-service-host";

const bindingVariable = "WORKSPACE_PREVIEW_RUNTIME_BINDING";
const paid = "workspace-paid-fulfillment";
const originOf = (expected: PreviewProofTarget) =>
  `https://workspace-synthetic-${expected.prNumber}.vercel.app`;
const otherDatabaseUrl =
  "postgresql://synthetic:synthetic@ep-synthetic-queue-task-2.eu-central-1.aws.neon.tech/neondb?sslmode=require";

/** The canonical record text the pinned Secret Manager version holds. */
const recordFor = (expected: PreviewProofTarget = own) => {
  const bytes = encodePreviewEnvironmentBinding({
    expected,
    deployment: { id: expected.deploymentId, origin: originOf(expected) },
  });
  if (!bytes) throw new Error("synthetic binding must encode");
  return new TextDecoder().decode(bytes);
};

/** The container env Cloud Run gives `role`, with its mounted binding. */
const hostEnv = (
  role: PreviewRole,
  expected: PreviewProofTarget = own,
  record: string = recordFor(expected)
): Record<string, string | undefined> => ({
  ...envFor(expected, role),
  ...(role === "tasks-worker"
    ? {
        WORKSPACE_PREVIEW_CALLBACK_ORIGIN_SHA256: sha256Hex(originOf(expected)),
      }
    : {}),
  [bindingVariable]: record,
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
    env: hostEnv(role),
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

const serve = (routes: ReturnType<typeof previewServiceHost<never, never>>) => {
  const { handler, dispose } = HttpRouter.toWebHandler(routes, {
    disableLogger: true,
  });
  disposers.push(dispose);
  return handler;
};

/** Hosts a service from any input, typed or not, as a container would. */
const host = (input: unknown): Handler =>
  serve(Reflect.apply(previewServiceHost, undefined, [input]));

const healthPaths = ["/healthz", "/health"] as const;
const workerUrl = (path: string) => `https://worker.invalid${path}`;

const expectHealthy = async (handler: Handler) => {
  for (const path of healthPaths) {
    const response = await get(handler, path);
    expect(response.status).toBe(200);
    expect(await response.text()).toBe("ok");
  }
};

const expectProof = async (handler: Handler) => {
  const response = await probe(handler, identityOf(own).generation);
  expect(response.status).toBe(200);
  expect(await response.json()).toEqual(declaredProof(own));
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

describe("previewServiceHost serves the bound runtime", () => {
  test("the API answers its proof and preview RPC", async () => {
    const w = world();
    const handler = host(w.api());
    await expectHealthy(handler);
    await expectProof(handler);
    const reply = await callRpc(handler, identityOf(own).generation);
    expect(reply.status).toBe(200);
    expect(await reply.text()).toBe("synthetic rpc reply");
    expect(w.rpc.builds).toEqual([previewRpcPath]);
    expect(w.rpc.dispatches).toHaveLength(1);
    for (const topic of previewQueueTopics) {
      expect((await handler(taskRequest(topic))).status).toBe(404);
    }
  });

  test("the tasks worker handles one task from the bound queue's current caller", async () => {
    const w = world();
    const handler = host(w.tasks());
    await expectHealthy(handler);
    expect((await handler(taskRequest(paid))).status).toBe(200);
    expect(w.calls).toEqual(["keys", `consume ${paid}`]);
    const { generation } = identityOf(own);
    expect((await probe(handler, generation)).status).not.toBe(200);
    expect((await callRpc(handler, generation)).status).not.toBe(200);
    expect(w.rpc.builds).toEqual([]);
  });

  test("the tasks worker refuses a caller the bound queue does not sign for", async () => {
    const w = world();
    const handler = host(w.tasks());
    const forged = await tokenFor({}, { key: foreignSigner.privateKey });
    const siblingCaller = await tokenFor({}, { expected: sibling });
    for (const token of [forged, siblingCaller]) {
      const response = await handler(
        taskRequest(paid, { headers: { authorization: `Bearer ${token}` } })
      );
      expect(response.status).not.toBe(200);
    }
    expect(
      (await handler(taskRequest(paid, { expected: sibling }))).status
    ).not.toBe(200);
    expect(w.calls.filter((call) => call !== "keys")).toEqual([]);
  });

  test("the scheduler worker is healthy and serves nothing else", async () => {
    const w = world();
    const handler = host(w.scheduler());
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
    const campaign = workspaceQueueTopics["workspace-email-campaign-send"];
    expect(
      (await handler(new Request(workerUrl(campaign), { method: "POST" })))
        .status
    ).toBe(404);
    const { generation } = identityOf(own);
    expect((await probe(handler, generation)).status).not.toBe(200);
    expect((await callRpc(handler, generation)).status).not.toBe(200);
    expect(w.calls).toEqual([]);
  });

  test("the record never reaches the application's configuration", async () => {
    const w = world();
    const seen: string[] = [];
    const read = Config.String(bindingVariable).pipe(
      Config.orElse(() => Config.succeed("absent")),
      Effect.tap((value) => Effect.sync(() => seen.push(value))),
      Effect.orDie
    );
    const apiRoutes = (path: typeof previewRpcPath) =>
      Layer.merge(
        Layer.effectDiscard(read),
        HttpRouter.add(
          "POST",
          path,
          read.pipe(Effect.as(HttpServerResponse.empty({ status: 200 })))
        )
      );
    const handler = host({ ...w.api(), apiRoutes });
    expect((await callRpc(handler, identityOf(own).generation)).status).toBe(
      200
    );
    expect(seen).toEqual(["absent", "absent"]);
  });
});

describe("previewServiceHost publication", () => {
  const publisher = () => {
    const requests: string[] = [];
    const access = {
      get: Effect.sync(() => {
        requests.push("token");
        return "synthetic";
      }),
      invalidate: () => Effect.void,
    };
    const transport = Object.assign(
      async () => {
        requests.push("task");
        return Response.json({});
      },
      { preconnect: () => {} }
    );
    return { requests, publication: { access, transport } };
  };
  const publishingRoutes = (path: typeof previewRpcPath) =>
    HttpRouter.add(
      "POST",
      path,
      Effect.flatMap(QueuePublisher, (queue) =>
        queue.publish({
          topic: paid,
          message: {},
          options: { idempotencyKey: "synthetic" },
        })
      ).pipe(
        Effect.provide(ConfiguredCloudTasksPublisher),
        Effect.match({
          onSuccess: () => HttpServerResponse.empty({ status: 204 }),
          onFailure: () => HttpServerResponse.empty({ status: 503 }),
        })
      )
    );

  test("forwards the API's publisher, pinned to the mounted record", async () => {
    const { requests, publication } = publisher();
    const input = { ...world().api(), apiRoutes: publishingRoutes };
    const handler = serve(previewServiceHost(input, publication));
    input.env[bindingVariable] = recordFor(sibling);
    expect((await callRpc(handler, identityOf(own).generation)).status).toBe(
      204
    );
    expect(requests).toEqual(["token", "task"]);
  });

  test("publishes nothing without a publisher", async () => {
    const { requests } = publisher();
    const input = { ...world().api(), apiRoutes: publishingRoutes };
    const handler = serve(previewServiceHost(input));
    expect((await callRpc(handler, identityOf(own).generation)).status).toBe(
      503
    );
    expect(requests).toEqual([]);
  });

  test("refuses a publisher on the scheduler worker", async () => {
    const { requests, publication } = publisher();
    const handler = serve(previewServiceHost(world().scheduler(), publication));
    expect((await get(handler, "/healthz")).status).toBe(503);
    expect(requests).toEqual([]);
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

const envOf = (input: Input) => input.env as Record<string, unknown>;
const setRecord = (input: Input, record: unknown) => {
  envOf(input)[bindingVariable] = record;
};
const recordText = recordFor();

const breakages: Breakage[] = [
  [
    "no binding",
    (input) => Reflect.deleteProperty(envOf(input), bindingVariable),
  ],
  ["an empty binding", (input) => setRecord(input, "")],
  [
    "a binding as bytes",
    (input) => setRecord(input, new TextEncoder().encode(recordText)),
  ],
  ["a binding as a number", (input) => setRecord(input, 1878)],
  [
    "a binding as a decoded object",
    (input) =>
      setRecord(input, {
        expected: own,
        deployment: { id: own.deploymentId, origin: originOf(own) },
      }),
  ],
  [
    "an oversize binding",
    (input) =>
      setRecord(input, recordText + " ".repeat(maxPreviewBindingBytes)),
  ],
  [
    "a binding over the byte limit in fewer characters",
    (input) => setRecord(input, "é".repeat(maxPreviewBindingBytes / 2 + 1)),
  ],
  [
    "an unpaired high surrogate",
    (input) => setRecord(input, `${recordText}\uD800`),
  ],
  [
    "an unpaired low surrogate inside the record",
    (input) =>
      setRecord(input, recordText.replace(own.headRef, `${own.headRef}\uDC00`)),
  ],
  ["a truncated record", (input) => setRecord(input, recordText.slice(0, -1))],
  [
    "a record with a byte order mark",
    (input) => setRecord(input, `\uFEFF${recordText}`),
  ],
  [
    "a record with whitespace",
    (input) =>
      setRecord(input, JSON.stringify(JSON.parse(recordText), null, 1)),
  ],
  [
    "a record with a trailing newline",
    (input) => setRecord(input, `${recordText}\n`),
  ],
  [
    "a record with an extra field",
    (input) => setRecord(input, recordText.replace("{", '{"role":"api",')),
  ],
  [
    "a record of another schema",
    (input) => setRecord(input, recordText.replace("/v1", "/v2")),
  ],
  [
    "a stale binding from a later push",
    (input) => setRecord(input, recordFor(later)),
  ],
  ["a sibling PR's binding", (input) => setRecord(input, recordFor(sibling))],
  [
    "the env of a later push with the current binding",
    (input, role) => {
      input.env = hostEnv(envRole[role], later, recordText);
    },
  ],
  [
    "the env of a sibling PR with this PR's binding",
    (input, role) => {
      input.env = hostEnv(envRole[role], sibling, recordText);
    },
  ],
  [
    "a binding read through a getter",
    (input) => {
      Object.defineProperty(envOf(input), bindingVariable, {
        enumerable: true,
        get: () => recordText,
      });
    },
  ],
  [
    "a binding that is not enumerable",
    (input) => {
      Object.defineProperty(envOf(input), bindingVariable, {
        enumerable: false,
        value: recordText,
      });
    },
  ],
  [
    "an inherited binding",
    (input) => {
      const env = { ...envOf(input) };
      Reflect.deleteProperty(env, bindingVariable);
      input.env = Object.setPrototypeOf(env, { [bindingVariable]: recordText });
    },
  ],
  [
    "an env with a symbol key",
    (input) => {
      Reflect.set(envOf(input), Symbol(bindingVariable), recordText);
    },
  ],
  [
    "an env value that is not text",
    (input) => {
      envOf(input).WORKSPACE_EXTRA = 1;
    },
  ],
  ["no env", (input) => Reflect.deleteProperty(input, "env")],
  [
    "an env that is not an object",
    (input) => {
      input.env = recordText;
    },
  ],
  ...Object.entries({
    binding: new TextEncoder().encode(recordText),
    expected: own,
    target: own,
    origin: originOf(own),
    deployment: { id: own.deploymentId, origin: originOf(own) },
  }).map(
    ([key, value]) =>
      [
        `a separate ${key} beside the env binding`,
        (input: Input) => {
          input[key] = value;
        },
      ] as const
  ),
  [
    "a separate binding instead of the env binding",
    (input) => {
      Reflect.deleteProperty(envOf(input), bindingVariable);
      input.binding = new TextEncoder().encode(recordText);
    },
  ],
  [
    "another database",
    (input) => {
      input.databaseUrl = Redacted.make(otherDatabaseUrl);
    },
  ],
  [
    "a conflicting database URL in the container",
    (input) => {
      envOf(input).DATABASE_URL = otherDatabaseUrl;
    },
  ],
  [
    "an unredacted database URL",
    (input) => {
      input.databaseUrl = databaseUrl;
    },
  ],
  ["no database URL", (input) => Reflect.deleteProperty(input, "databaseUrl")],
  ["no role", (input) => Reflect.deleteProperty(input, "role")],
  [
    "an unknown role",
    (input) => {
      input.role = "pilot";
    },
  ],
  [
    "another declared role",
    (input, role) => {
      input.role = role === "api" ? "scheduler-worker" : "api";
    },
  ],
  [
    "a role read through a getter",
    (input) => {
      const { role } = input;
      Object.defineProperty(input, "role", {
        enumerable: true,
        get: () => role,
      });
    },
  ],
  ...(["role", "env", "databaseUrl"] as const).map(
    (key) =>
      [
        `an inherited ${key}`,
        (input: Input) => {
          Object.setPrototypeOf(input, { [key]: input[key] });
          Reflect.deleteProperty(input, key);
        },
      ] as const
  ),
  [
    "an API factory on a worker or none on the API",
    (input, role, w) => {
      if (role === "api") Reflect.deleteProperty(input, "apiRoutes");
      else input.apiRoutes = w.rpc.apiRoutes;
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

describe("previewServiceHost fails closed", () => {
  for (const role of roles) {
    test.each(breakages)(`${role} with %s`, async (_, breakInput) => {
      const w = world();
      const input: Input = w[role]();
      breakInput(input, role, w);
      await expectUnavailable(w, host(input));
    });
  }

  test("rejects scalars, arrays and a bare record as a host configuration", async () => {
    for (const input of [null, undefined, "api", 1, [], recordText]) {
      await expectUnavailable(world(), host(input));
    }
  });

  test("never falls back to the process environment", async () => {
    const w = world();
    const input = w.api();
    Reflect.deleteProperty(input.env, bindingVariable);
    const previous = process.env[bindingVariable];
    process.env[bindingVariable] = recordText;
    try {
      await expectUnavailable(w, host(input));
    } finally {
      if (previous === undefined)
        Reflect.deleteProperty(process.env, bindingVariable);
      else process.env[bindingVariable] = previous;
    }
  });

  test("never runs a getter on the binding", async () => {
    const w = world();
    const input = w.api();
    let reads = 0;
    Object.defineProperty(input.env, bindingVariable, {
      enumerable: true,
      get: () => {
        reads += 1;
        return recordText;
      },
    });
    await expectUnavailable(w, host(input));
    expect(reads).toBe(0);
  });
});

describe("previewServiceHost snapshots once", () => {
  test("ignores every change the caller makes after startup", async () => {
    const w = world();
    const api = w.api();
    const handler = host(api);
    Object.assign(api, {
      role: "scheduler-worker",
      databaseUrl: Redacted.make(otherDatabaseUrl),
      apiRoutes: () => {
        throw new Error("replaced factory");
      },
    });
    Object.assign(api.env, hostEnv("api", sibling));
    await expectHealthy(handler);
    await expectProof(handler);

    const tasks = w.tasks();
    const worker = host(tasks);
    tasks.env[bindingVariable] = recordFor(sibling);
    tasks.env.WORKSPACE_PREVIEW_CALLBACK_ORIGIN_SHA256 = sha256Hex(
      originOf(sibling)
    );
    Reflect.deleteProperty(tasks.consumers, paid);
    Reflect.deleteProperty(tasks.transport, "keys");
    await expectHealthy(worker);
    expect((await worker(taskRequest(paid))).status).toBe(200);
  });

  test("never recovers when a broken binding is repaired after startup", async () => {
    const w = world();
    const input = w.api();
    input.env[bindingVariable] = recordFor(later);
    const handler = host(input);
    input.env[bindingVariable] = recordText;
    await expectUnavailable(w, handler);
  });
});

import { afterEach, describe, expect, spyOn, test } from "bun:test";
import { AccountingSnapshotKeyService } from "@deskohub/workspace-backend/features/accounting/accounting-snapshot-key.service";
import { CoworkPassesReleaseGateForReminders } from "@deskohub/workspace-backend/features/email-campaigns/automation/backend/pass-reminder-release";
import { loadCampaignSigningKeys } from "@deskohub/workspace-backend/features/email-campaigns/backend/campaign-signing-keys";
import {
  StandaloneFeatureFlagSourcesLayer,
  StandaloneHostFeatureFlagSources,
  standaloneFeatureFlagSources,
} from "@deskohub/workspace-backend/features/feature-flags/backend/standalone-feature-flag-sources";
import {
  WorkspaceFeatureFlagService,
  WorkspaceFeatureFlagSourcesLoader,
} from "@deskohub/workspace-backend/features/feature-flags/backend/workspace-feature-flag.service";
import { OfficeReleaseGate } from "@deskohub/workspace-backend/features/office/backend/office-release-gate";
import { OfficeReleaseGateForRun } from "@deskohub/workspace-backend/features/office/backend/office-release-gate-run";
import {
  CoworkPassesReleaseGate,
  CoworkPassesReleaseGateForRun,
} from "@deskohub/workspace-backend/features/passes/backend/cowork-passes-release-gate";
import { getReservationAccessTokenSecret } from "@deskohub/workspace-backend/features/reservation/backend/reservation-access-token";
import { ConfiguredCloudTasksPublisher } from "@deskohub/workspace-backend/shared/backend/queue/configured-cloud-tasks-publisher";
import { previewTaskPublication } from "@deskohub/workspace-backend/shared/backend/queue/preview-task-publication";
import type { QueueConsumer } from "@deskohub/workspace-backend/shared/backend/queue/queue-consumer";
import { QueuePublisher } from "@deskohub/workspace-backend/shared/backend/queue/queue-publisher";
import { workspaceQueueTopics } from "@deskohub/workspace-backend/shared/backend/queue/workspace-queue-topics";
import { CurrentWorkspaceRequestHeaders } from "@deskohub/workspace-backend/shared/backend/workspace-request-context";
import { workspaceCallbackOriginConfig } from "@deskohub/workspace-backend/shared/deployment/workspace-url.config";
import { makePreviewHarness } from "@deskohub/workspace-backend/shared/preview-external-providers.test-utils";
import { SealedStateKeys } from "@deskohub/workspace-backend/shared/sealed-state-keys.service";
import {
  decodePreviewApplicationSettings,
  generatePreviewApplicationSettings,
  previewApplicationSettingsVariable,
} from "@deskohub/workspace-cloud-run/preview-application-settings";
import { previewQueueTopics } from "@deskohub/workspace-cloud-run/preview-environment";
import { encodePreviewEnvironmentBinding } from "@deskohub/workspace-cloud-run/preview-environment-binding";
import {
  type PreviewRole,
  previewGenerationHeader,
  previewRpcPath,
} from "@deskohub/workspace-cloud-run/preview-generation";
import type { PreviewProofTarget } from "@deskohub/workspace-cloud-run/preview-proof-target";
import { sha256Hex } from "@deskohub/workspace-cloud-run/sha256";
import { workspaceScheduleContracts } from "@deskohub/workspace-infrastructure/src/contracts/schedule-contracts";
import {
  Config,
  ConfigProvider,
  Effect,
  Layer,
  Option,
  Redacted,
} from "effect";
import { HttpRouter, HttpServerRequest, HttpServerResponse } from "effect/http";
import { guardedCustomerReads } from "./guarded-customer-reads.test-utils";
import type { PreviewCacheTaskTransport } from "./preview-cache-task";
import {
  callRpc,
  declaredProof,
  get,
  headerRecord,
  probe,
  syntheticRpc,
} from "./preview-environment-routes.test-utils";
import type { PreviewFeatureFlagsInput } from "./preview-feature-flags";
import {
  databaseUrl,
  envFor,
  foreignSigner,
  identityOf,
  later,
  own,
  sibling,
  signer,
  targetFor,
  taskRequest,
  tokenFor,
} from "./preview-queue-task.test-utils";
import { previewServiceStartup } from "./preview-service-startup";

const paid = "workspace-paid-fulfillment";
const fixtureDeviceId = "fixture-ek1";
const originOf = (expected: PreviewProofTarget) =>
  `https://workspace-synthetic-${expected.prNumber}.vercel.app`;
const origin = originOf(own);
const environmentIdOf = (expected: PreviewProofTarget) =>
  identityOf(expected).desired.resources.environment_id;
const ownSettings = generatePreviewApplicationSettings(environmentIdOf(own));
const siblingSettings = generatePreviewApplicationSettings(
  environmentIdOf(sibling)
);
const settingsFor = (expected: PreviewProofTarget = own) => {
  if (expected.prNumber === own.prNumber) return ownSettings;
  if (expected.prNumber === sibling.prNumber) return siblingSettings;
  return generatePreviewApplicationSettings(environmentIdOf(expected));
};
const decodedSettingsOf = (
  text: string,
  expected: PreviewProofTarget = own
) => {
  const decoded = decodePreviewApplicationSettings(
    text,
    environmentIdOf(expected)
  );
  if (!decoded) throw new Error("synthetic settings must decode");
  return decoded;
};
const otherDatabaseUrl =
  "postgresql://synthetic:synthetic@ep-synthetic-queue-task-2.eu-central-1.aws.neon.tech/neondb?sslmode=require";

/** The record a trusted controller delivers for `expected`. */
const bindingFor = (
  expected: PreviewProofTarget = own,
  deploymentOrigin: string = originOf(expected)
) => {
  const bytes = encodePreviewEnvironmentBinding({
    expected,
    deployment: { id: expected.deploymentId, origin: deploymentOrigin },
  });
  if (!bytes) throw new Error("synthetic binding must encode");
  return bytes;
};
const recordText = () => new TextDecoder().decode(bindingFor());
const bytesOf = (text: string) => new TextEncoder().encode(text);

/** The container env Cloud Run gives `role`, as the stack pins it. */
const containerEnv = (
  role: PreviewRole,
  expected: PreviewProofTarget = own,
  deploymentOrigin: string = originOf(expected),
  settingsText: string = settingsFor(expected)
): Record<string, string | undefined> => ({
  ...envFor(expected, role),
  ...(role === "scheduler-worker"
    ? {}
    : { [previewApplicationSettingsVariable]: settingsText }),
  ...(role === "tasks-worker"
    ? {
        WORKSPACE_PREVIEW_CALLBACK_ORIGIN_SHA256: sha256Hex(deploymentOrigin),
      }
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
    "a conflicting database URL in the container",
    (input) => {
      Reflect.set(input.env as object, "DATABASE_URL", otherDatabaseUrl);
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

  test("tasks worker without its callback origin fingerprint", async () => {
    const w = world();
    const input = w.tasks();
    Reflect.deleteProperty(
      input.env,
      "WORKSPACE_PREVIEW_CALLBACK_ORIGIN_SHA256"
    );
    await expectUnavailable(w, start(input));
  });

  test.each([
    ["another PR's frontend", () => sha256Hex(originOf(sibling))],
    [
      "a prior deployment of the same PR",
      () =>
        sha256Hex(
          `https://workspace-synthetic-${own.prNumber}-prior.vercel.app`
        ),
    ],
    ["an uppercase digest", () => sha256Hex(origin).toUpperCase()],
    ["a malformed digest", () => "not-a-digest"],
    ["the raw origin", () => origin],
  ])("tasks worker fingerprinting %s", async (_, digest) => {
    const w = world();
    const input = w.tasks();
    input.env.WORKSPACE_PREVIEW_CALLBACK_ORIGIN_SHA256 = digest();
    await expectUnavailable(w, start(input));
  });

  test.each([
    ["beside its fingerprint", origin, true],
    ["redirecting to another frontend", originOf(sibling), true],
    ["in place of its fingerprint", origin, false],
  ])("tasks worker with a raw frontend origin %s", async (_, raw, pinned) => {
    const w = world();
    const input = w.tasks();
    if (!pinned) {
      Reflect.deleteProperty(
        input.env,
        "WORKSPACE_PREVIEW_CALLBACK_ORIGIN_SHA256"
      );
    }
    input.env.WORKSPACE_CACHE_INVALIDATION_FRONTEND_ORIGIN = raw;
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
    tasks.env.WORKSPACE_PREVIEW_CALLBACK_ORIGIN_SHA256 = sha256Hex(
      originOf(sibling)
    );
    tasks.env.WORKSPACE_CACHE_INVALIDATION_FRONTEND_ORIGIN = origin;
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

// A process can serve multiple synthetic deployments at once. The outer
// provider deliberately describes a different service, database and settings.
for (const role of ["api", "tasks-worker"] as const) {
  test(`the ${role} only sees its verified database, role, origin, fixture device and decoded settings at construction and dispatch`, async () => {
    const suite = world();
    const settings = containerEnv(role);
    const decoded = decodedSettingsOf(ownSettings, own);
    const checks: boolean[] = [];
    const read = Effect.gen(function* () {
      const connection = yield* Config.Redacted("DATABASE_URL").pipe(
        Config.orElse(() => Config.succeed(Redacted.make("")))
      );
      const service = yield* Config.String("K_SERVICE").pipe(
        Config.orElse(() => Config.succeed(""))
      );
      const publicOrigin = yield* Config.option(
        Config.String("WORKSPACE_PUBLIC_ORIGIN")
      );
      const deviceId = yield* Config.option(
        Config.String("IGLOOHOME_ALGOPIN_TARGET_DEVICE_ID")
      );
      const rawSettings = yield* Config.option(
        Config.String(previewApplicationSettingsVariable)
      );
      const unexpected = yield* Effect.all([
        Config.option(Config.String("WORKSPACE_TASKS_AUDIENCE")),
        Config.option(Config.String("VERCEL_URL")),
        Config.option(Config.String("RESEND_API_KEY")),
      ]);
      const auth = yield* Config.option(Config.Redacted("BETTER_AUTH_SECRETS"));
      const pay = yield* Config.option(
        Config.Redacted("CHECKOUT_PAY_STATE_KEYS")
      );
      const access = yield* Config.option(
        Config.Redacted("RESERVATION_ACCESS_TOKEN_SECRET")
      );
      const activeKeyId = yield* Config.option(
        Config.String("ACCOUNTING_DOCUMENT_SNAPSHOT_ACTIVE_KEY_ID")
      );
      const accountingKey = yield* Config.option(
        Config.Redacted("ACCOUNTING_DOCUMENT_SNAPSHOT_KEY_PREVIEW_V1")
      );
      checks.push(
        Redacted.value(connection) === databaseUrl &&
          service === settings.K_SERVICE &&
          Option.getOrUndefined(publicOrigin) === origin &&
          Option.getOrUndefined(deviceId) === fixtureDeviceId &&
          Option.isNone(rawSettings) &&
          unexpected.every(Option.isNone) &&
          Option.isSome(auth) &&
          Redacted.value(auth.value) === decoded.BETTER_AUTH_SECRETS &&
          Option.isSome(pay) &&
          Redacted.value(pay.value) === decoded.CHECKOUT_PAY_STATE_KEYS &&
          Option.isSome(access) &&
          Redacted.value(access.value) ===
            decoded.RESERVATION_ACCESS_TOKEN_SECRET &&
          Option.getOrUndefined(activeKeyId) ===
            decoded.ACCOUNTING_DOCUMENT_SNAPSHOT_ACTIVE_KEY_ID &&
          Option.isSome(accountingKey) &&
          Redacted.value(accountingKey.value) ===
            decoded.ACCOUNTING_DOCUMENT_SNAPSHOT_KEY_PREVIEW_V1
      );
    }).pipe(Effect.orDie);
    const apiRoutes = (path: typeof previewRpcPath) =>
      Layer.merge(
        Layer.effectDiscard(read),
        HttpRouter.add(
          "POST",
          path,
          read.pipe(Effect.as(HttpServerResponse.empty({ status: 200 })))
        )
      );
    const consume: QueueConsumer<never> = () =>
      read.pipe(Effect.as({ _tag: "Handled" } as const));
    const input =
      role === "api"
        ? { ...suite.api(), apiRoutes }
        : {
            ...suite.tasks(),
            consumers: { ...suite.consumers, [paid]: consume },
          };
    input.env.WORKSPACE_TASKS_AUDIENCE = "https://ignored.invalid";
    input.env.WORKSPACE_PUBLIC_ORIGIN = "https://caller.invalid";
    input.env.IGLOOHOME_ALGOPIN_TARGET_DEVICE_ID = "caller-device";
    input.env.VERCEL_URL = "caller.vercel.app";
    input.env.RESEND_API_KEY = "re_ignored_provider_key";
    const routes = previewServiceStartup(input).pipe(
      Layer.provide(
        ConfigProvider.layer(
          ConfigProvider.fromEnvRecord({
            ...containerEnv(role, sibling),
            ...decodedSettingsOf(siblingSettings, sibling),
            DATABASE_URL: otherDatabaseUrl,
            WORKSPACE_TASKS_AUDIENCE: "https://another.invalid",
            WORKSPACE_PUBLIC_ORIGIN: "https://outer.invalid",
            IGLOOHOME_ALGOPIN_TARGET_DEVICE_ID: "outer-device",
            VERCEL_URL: "outer.vercel.app",
            RESEND_API_KEY: "re_outer_provider_key",
          })
        )
      )
    );
    const { handler, dispose } = HttpRouter.toWebHandler(routes, {
      disableLogger: true,
    });
    disposers.push(dispose);
    const response =
      role === "api"
        ? await callRpc(handler, identityOf(own).generation)
        : await handler(taskRequest(paid));
    expect(response.status).toBe(200);
    expect(checks).toEqual(role === "api" ? [true, true] : [true]);
  });
}

test("service startup never inherits a publisher, even one that could send to this PR", async () => {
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
  const ambient = previewTaskPublication({
    role: "api",
    binding: bindingFor(),
    access,
    transport,
  });
  const apiRoutes = (path: typeof previewRpcPath) =>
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
  const generation = identityOf(own).generation;
  for (const publication of [
    undefined,
    Object.create({ access, transport }),
    { access },
    { transport },
    { access: {}, transport },
    { access, transport: false },
  ]) {
    const input = { ...world().api(), apiRoutes };
    const service: ReturnType<typeof previewServiceStartup<never, never>> =
      Reflect.apply(previewServiceStartup, undefined, [input, publication]);
    const routes = service.pipe(
      Layer.provide(ambient),
      HttpRouter.provideRequest(ambient)
    );
    const { handler, dispose } = HttpRouter.toWebHandler(routes, {
      disableLogger: true,
    });
    disposers.push(dispose);
    expect((await callRpc(handler, generation)).status).toBe(503);
    expect(requests).toEqual([]);
  }

  const input = { ...world().api(), apiRoutes };
  const owned = { access: { ...access }, transport };
  const routes = previewServiceStartup(input, owned);
  input.binding.fill(0);
  owned.access.get = Effect.die("changed after startup");
  const { handler, dispose } = HttpRouter.toWebHandler(routes, {
    disableLogger: true,
  });
  disposers.push(dispose);
  expect((await callRpc(handler, generation)).status).toBe(204);
  expect(requests).toEqual(["token", "task"]);
  const scheduler = HttpRouter.toWebHandler(
    previewServiceStartup(world().scheduler(), { access, transport }),
    { disableLogger: true }
  );
  disposers.push(scheduler.dispose);
  expect((await get(scheduler.handler, "/healthz")).status).toBe(503);
  expect(requests).toEqual(["token", "task"]);
});

describe("the installed API's guarded customer reads", () => {
  const publication = {
    access: {
      get: Effect.die("unexpected token"),
      invalidate: () => Effect.die("unexpected invalidation"),
    },
    transport: Object.assign(
      () => Promise.reject(new Error("unexpected task")),
      { preconnect: () => {} }
    ),
  };
  const serve = async (
    given: Parameters<typeof previewServiceStartup>[1],
    replacement: Layer.Layer<never> = Layer.empty
  ) => {
    const reads = await guardedCustomerReads();
    const routes = previewServiceStartup(
      {
        ...world().api(),
        external: { dotypos: makePreviewHarness("guarded reads").dotypos },
        apiRoutes: (path: typeof previewRpcPath) =>
          reads
            .routes(path)
            .pipe(
              Layer.provide(replacement),
              HttpRouter.provideRequest(replacement)
            ),
      },
      given
    );
    const { handler, dispose } = HttpRouter.toWebHandler(routes, {
      disableLogger: true,
    });
    disposers.push(dispose);
    return {
      reads,
      host: [
        handler,
        previewRpcPath,
        { [previewGenerationHeader]: identityOf(own).generation },
      ] as const,
    };
  };

  test.each([
    ["its own task publication", publication],
    ["task publishing turned off", undefined],
  ])("answer with %s", async (_, given) => {
    const { reads, host } = await serve(given);
    await reads.expectAnswered(...host);
  });

  test("refuse an incomplete task publication before a session is read", async () => {
    const { reads, host } = await serve(
      Reflect.apply(Object.assign, undefined, [
        {},
        { access: publication.access },
      ])
    );
    await reads.expectRefused(...host);
  });

  test("refuse another installation's task publication before a session is read", async () => {
    const { reads, host } = await serve(
      publication,
      previewTaskPublication({
        ...publication,
        role: "api",
        binding: bindingFor(sibling),
      })
    );
    await reads.expectRefused(...host);
  });
});

describe("previewServiceStartup application settings", () => {
  const automationUnit = "workspace-email-automation-unit";
  const latePayment = "workspace-late-payment-recovery";
  const holdCleanup = "workspace-reservation-hold-cleanup";
  const consoleMethods = ["log", "info", "warn", "error", "debug"] as const;

  const deriveRecipientKey = (secret: string) =>
    Effect.runPromise(
      loadCampaignSigningKeys("recipient-payload").pipe(
        Effect.provideService(
          ConfigProvider.ConfigProvider,
          ConfigProvider.fromEnvRecord({ BETTER_AUTH_SECRETS: secret })
        )
      )
    );

  const withProcessEnv = async <A>(
    overrides: Readonly<Record<string, string>>,
    run: () => Promise<A>
  ): Promise<A> => {
    const previous = new Map<string, string | undefined>();
    for (const [key, value] of Object.entries(overrides)) {
      previous.set(key, process.env[key]);
      process.env[key] = value;
    }
    try {
      return await run();
    } finally {
      for (const [key, value] of previous) {
        if (value === undefined) Reflect.deleteProperty(process.env, key);
        else process.env[key] = value;
      }
    }
  };

  const captureConsole = () => {
    const entries: string[] = [];
    const spies = consoleMethods.map((method) =>
      spyOn(console, method).mockImplementation((...args: unknown[]) => {
        entries.push(args.map((arg) => String(arg)).join(" "));
      })
    );
    return {
      entries,
      restore: () => {
        for (const spy of spies) spy.mockRestore();
      },
    };
  };

  const expectNoSecretLeak = (
    entries: readonly string[],
    texts: readonly string[]
  ) => {
    const joined = entries.join("\n");
    for (const text of texts) {
      expect(joined.includes(text)).toBe(false);
    }
  };

  const serveUnderOuter = <E, R>(
    routes: Layer.Layer<never, E, R | HttpRouter.HttpRouter>,
    outer: ConfigProvider.ConfigProvider
  ): Handler => {
    const outerLayer = ConfigProvider.layer(outer);
    const wrapped = routes.pipe(
      Layer.provide(outerLayer),
      HttpRouter.provideRequest(outerLayer)
    ) as Layer.Layer<never, never, HttpRouter.HttpRouter>;
    const { handler, dispose } = HttpRouter.toWebHandler(wrapped, {
      disableLogger: true,
    });
    disposers.push(dispose);
    return handler;
  };

  const taskRequestFor = async (
    topic: string,
    expected: PreviewProofTarget = own
  ) =>
    taskRequest(topic, {
      expected,
      headers: {
        authorization: `Bearer ${await tokenFor({}, { expected })}`,
      },
    });

  const tasksInputFor = (
    expected: PreviewProofTarget,
    consumers: World["consumers"],
    extraEnv: Record<string, unknown> = {},
    deploymentOrigin: string = originOf(expected),
    settingsText: string = settingsFor(expected)
  ) => {
    const w = world();
    return {
      binding: bindingFor(expected, deploymentOrigin),
      role: "tasks-worker" as const,
      env: {
        ...containerEnv(
          "tasks-worker",
          expected,
          deploymentOrigin,
          settingsText
        ),
        ...extraEnv,
      } as Record<string, string | undefined>,
      databaseUrl: Redacted.make(databaseUrl),
      transport: w.transport,
      consumers,
    };
  };

  const apiInputFor = (
    expected: PreviewProofTarget,
    apiRoutes: (
      path: typeof previewRpcPath
    ) => Layer.Layer<never, never, HttpRouter.HttpRouter>,
    extraEnv: Record<string, unknown> = {},
    deploymentOrigin: string = originOf(expected),
    settingsText: string = settingsFor(expected)
  ) => ({
    binding: bindingFor(expected, deploymentOrigin),
    role: "api" as const,
    env: {
      ...containerEnv("api", expected, deploymentOrigin, settingsText),
      ...extraEnv,
    } as Record<string, string | undefined>,
    databaseUrl: Redacted.make(databaseUrl),
    apiRoutes,
  });

  const verifyProjectedConfig = (
    expectedOrigin: string,
    decoded: ReturnType<typeof decodedSettingsOf>,
    expectedRecipientKey: Buffer
  ) =>
    Effect.gen(function* () {
      const publicOrigin = yield* Config.option(
        Config.String("WORKSPACE_PUBLIC_ORIGIN")
      );
      const callback = yield* workspaceCallbackOriginConfig;
      const deviceId = yield* Config.option(
        Config.String("IGLOOHOME_ALGOPIN_TARGET_DEVICE_ID")
      );
      const rawSettings = yield* Config.option(
        Config.String(previewApplicationSettingsVariable)
      );
      const leaked = yield* Effect.all([
        Config.option(Config.String("VERCEL_URL")),
        Config.option(Config.String("VERCEL_BRANCH_URL")),
        Config.option(Config.String("VERCEL_PROJECT_PRODUCTION_URL")),
        Config.option(Config.String("RESEND_API_KEY")),
        Config.option(Config.String("DOTYPOS_REFRESH_TOKEN")),
      ]);
      const recipientKeys = yield* loadCampaignSigningKeys("recipient-payload");
      const sealedState = yield* SealedStateKeys.pipe(
        Effect.provide(SealedStateKeys.Default)
      );
      const reservationSecret = yield* getReservationAccessTokenSecret({});
      const accounting = yield* AccountingSnapshotKeyService.pipe(
        Effect.flatMap((service) => service.getActive),
        Effect.provide(AccountingSnapshotKeyService.Default)
      );
      // Compare secrets via booleans so no secret material ever prints on failure.
      return (
        Option.getOrUndefined(publicOrigin) === expectedOrigin &&
        callback.origin === expectedOrigin &&
        Option.getOrUndefined(deviceId) === fixtureDeviceId &&
        Option.isNone(rawSettings) &&
        leaked.every(Option.isNone) &&
        recipientKeys.length === 1 &&
        recipientKeys[0]?.equals(expectedRecipientKey) === true &&
        Redacted.value(sealedState.configured) ===
          decoded.CHECKOUT_PAY_STATE_KEYS &&
        reservationSecret.equals(
          Buffer.from(decoded.RESERVATION_ACCESS_TOKEN_SECRET)
        ) &&
        accounting.id === decoded.ACCOUNTING_DOCUMENT_SNAPSHOT_ACTIVE_KEY_ID &&
        accounting.secret ===
          decoded.ACCOUNTING_DOCUMENT_SNAPSHOT_KEY_PREVIEW_V1
      );
    });

  test("preserves per-PR application settings across a push with a new deployment origin, keeps sibling PRs distinct, and projects origin and fixture device to both api and tasks-worker", async () => {
    const ownOrigin = originOf(own);
    const laterOrigin = `https://workspace-synthetic-${later.prNumber}-replacement.vercel.app`;
    const outerSettings = generatePreviewApplicationSettings(
      environmentIdOf(targetFor({ prNumber: 1880 }))
    );
    const outerDecoded = decodedSettingsOf(
      outerSettings,
      targetFor({ prNumber: 1880 })
    );
    const outer = ConfigProvider.fromEnvRecord({
      [previewApplicationSettingsVariable]: outerSettings,
      ...outerDecoded,
      WORKSPACE_PUBLIC_ORIGIN: "https://outer.invalid",
      IGLOOHOME_ALGOPIN_TARGET_DEVICE_ID: "outer-device",
      VERCEL_URL: "outer.vercel.app",
      RESEND_API_KEY: "re_outer",
    });
    const processSettings = generatePreviewApplicationSettings(
      environmentIdOf(targetFor({ prNumber: 1881 }))
    );
    const processDecoded = decodedSettingsOf(
      processSettings,
      targetFor({ prNumber: 1881 })
    );
    const deployments = [
      {
        target: own,
        origin: ownOrigin,
        other: laterOrigin,
        settingsText: ownSettings,
      },
      {
        target: sibling,
        origin: originOf(sibling),
        other: ownOrigin,
        settingsText: siblingSettings,
      },
      {
        target: later,
        origin: laterOrigin,
        other: ownOrigin,
        settingsText: ownSettings,
      },
    ];
    expect(ownSettings).not.toBe(siblingSettings);
    const ownDecoded = decodedSettingsOf(ownSettings, own);
    const siblingDecoded = decodedSettingsOf(siblingSettings, sibling);
    expect(ownDecoded.BETTER_AUTH_SECRETS).not.toBe(
      siblingDecoded.BETTER_AUTH_SECRETS
    );

    const logs = captureConsole();
    try {
      await withProcessEnv(
        {
          [previewApplicationSettingsVariable]: processSettings,
          ...processDecoded,
          WORKSPACE_PUBLIC_ORIGIN: "https://process.invalid",
          IGLOOHOME_ALGOPIN_TARGET_DEVICE_ID: "process-device",
          VERCEL_URL: "process.vercel.app",
          RESEND_API_KEY: "re_process",
        },
        async () => {
          const startDeployment = async ({
            target,
            origin: deploymentOrigin,
            other,
            settingsText,
          }: (typeof deployments)[number]) => {
            const decoded = decodedSettingsOf(settingsText, target);
            const [expectedKey] = await deriveRecipientKey(
              decoded.BETTER_AUTH_SECRETS
            );
            if (!expectedKey) throw new Error("Missing test signing key");
            const ignoredOverrides = {
              WORKSPACE_PUBLIC_ORIGIN: other,
              IGLOOHOME_ALGOPIN_TARGET_DEVICE_ID: "caller-device",
              VERCEL_URL: "caller-override.vercel.app",
              VERCEL_BRANCH_URL: "branch-override.vercel.app",
              VERCEL_PROJECT_PRODUCTION_URL: "prod.example.com",
              RESEND_API_KEY: "re_caller",
              DOTYPOS_REFRESH_TOKEN: "dotypos_caller",
            };
            const results: string[] = [];
            const check = (label: string) =>
              verifyProjectedConfig(
                deploymentOrigin,
                decoded,
                expectedKey
              ).pipe(
                Effect.tap((ok) =>
                  Effect.sync(() => {
                    if (ok) results.push(label);
                  })
                ),
                Effect.orDie
              );
            const api = apiInputFor(
              target,
              (path) =>
                Layer.merge(
                  Layer.effectDiscard(check("build")),
                  HttpRouter.add(
                    "POST",
                    path,
                    check("request").pipe(
                      Effect.as(HttpServerResponse.empty({ status: 204 }))
                    )
                  )
                ),
              {
                ...ignoredOverrides,
                WORKSPACE_CACHE_INVALIDATION_FRONTEND_ORIGIN: other,
              },
              deploymentOrigin,
              settingsText
            );
            const consume: QueueConsumer<never> = (delivery) =>
              check(delivery.topic).pipe(
                Effect.as({ _tag: "Handled" } as const)
              );
            const tasks = tasksInputFor(
              target,
              {
                [automationUnit]: consume,
                [paid]: consume,
                [latePayment]: consume,
                [holdCleanup]: consume,
              },
              ignoredOverrides,
              deploymentOrigin,
              settingsText
            );
            return {
              target,
              results,
              api: serveUnderOuter(previewServiceStartup(api), outer),
              worker: serveUnderOuter(previewServiceStartup(tasks), outer),
            };
          };

          const handlers = await Promise.all(deployments.map(startDeployment));
          for (const { api, worker, target, results } of handlers) {
            await expectHealthy(api);
            await expectHealthy(worker);
            await expectProof(api, target);
            expect(
              (await callRpc(api, identityOf(target).generation)).status
            ).toBe(204);
            const topics = [automationUnit, paid, latePayment, holdCleanup];
            for (const topic of topics) {
              const response = await worker(
                await taskRequestFor(topic, target)
              );
              expect(response.status).toBe(200);
              expect(await response.json()).toEqual({ status: "handled" });
            }
            expect(results).toEqual(["build", "request", ...topics]);
          }
        }
      );
      expectNoSecretLeak(logs.entries, [
        ownSettings,
        siblingSettings,
        ownDecoded.BETTER_AUTH_SECRETS,
        ownDecoded.CHECKOUT_PAY_STATE_KEYS,
        ownDecoded.RESERVATION_ACCESS_TOKEN_SECRET,
        ownDecoded.ACCOUNTING_DOCUMENT_SNAPSHOT_KEY_PREVIEW_V1,
        siblingDecoded.BETTER_AUTH_SECRETS,
      ]);
    } finally {
      logs.restore();
    }
  });

  test("refuses missing, malformed, different-PR, scalar BETTER_AUTH_SECRETS-only and standalone key overrides on api and tasks-worker without building routes, invoking consumers or leaking secrets", async () => {
    const ownDecoded = decodedSettingsOf(ownSettings, own);
    const siblingDecoded = decodedSettingsOf(siblingSettings, sibling);
    const outerProvider = ConfigProvider.fromEnvRecord({
      [previewApplicationSettingsVariable]: ownSettings,
      ...ownDecoded,
      WORKSPACE_PUBLIC_ORIGIN: origin,
      IGLOOHOME_ALGOPIN_TARGET_DEVICE_ID: fixtureDeviceId,
    });

    const variants: ReadonlyArray<
      readonly [
        string,
        (env: Record<string, unknown>) => Record<string, unknown>,
      ]
    > = [
      [
        "missing settings",
        (env) => {
          const copy = { ...env };
          Reflect.deleteProperty(copy, previewApplicationSettingsVariable);
          return copy;
        },
      ],
      [
        "undefined settings",
        (env) => ({ ...env, [previewApplicationSettingsVariable]: undefined }),
      ],
      [
        "empty settings",
        (env) => ({ ...env, [previewApplicationSettingsVariable]: "" }),
      ],
      [
        "malformed json",
        (env) => ({
          ...env,
          [previewApplicationSettingsVariable]: "{not-json",
        }),
      ],
      [
        "non-canonical whitespace",
        (env) => ({
          ...env,
          [previewApplicationSettingsVariable]: JSON.stringify(
            JSON.parse(ownSettings),
            null,
            1
          ),
        }),
      ],
      [
        "trailing newline",
        (env) => ({
          ...env,
          [previewApplicationSettingsVariable]: `${ownSettings}\n`,
        }),
      ],
      [
        "wrong schema",
        (env) => ({
          ...env,
          [previewApplicationSettingsVariable]: ownSettings.replace(
            "/v1",
            "/v2"
          ),
        }),
      ],
      [
        "different PR settings",
        (env) => ({
          ...env,
          [previewApplicationSettingsVariable]: siblingSettings,
        }),
      ],
      [
        "non-string settings",
        (env) => ({ ...env, [previewApplicationSettingsVariable]: 123 }),
      ],
      [
        "redacted settings object",
        (env) => ({
          ...env,
          [previewApplicationSettingsVariable]: Redacted.make(ownSettings),
        }),
      ],
      [
        "inherited settings",
        (env) => {
          const copy = { ...env };
          Reflect.deleteProperty(copy, previewApplicationSettingsVariable);
          return Object.setPrototypeOf(copy, {
            [previewApplicationSettingsVariable]: ownSettings,
          });
        },
      ],
      [
        "non-enumerable settings",
        (env) => {
          const copy = { ...env };
          Reflect.deleteProperty(copy, previewApplicationSettingsVariable);
          Object.defineProperty(copy, previewApplicationSettingsVariable, {
            enumerable: false,
            value: ownSettings,
          });
          return copy;
        },
      ],
      [
        "scalar BETTER_AUTH_SECRETS only",
        (env) => {
          const copy = { ...env };
          Reflect.deleteProperty(copy, previewApplicationSettingsVariable);
          copy.BETTER_AUTH_SECRETS = ownDecoded.BETTER_AUTH_SECRETS;
          return copy;
        },
      ],
      [
        "standalone BETTER_AUTH_SECRETS override",
        (env) => ({
          ...env,
          BETTER_AUTH_SECRETS: siblingDecoded.BETTER_AUTH_SECRETS,
        }),
      ],
      [
        "standalone undefined BETTER_AUTH_SECRETS override",
        (env) => ({ ...env, BETTER_AUTH_SECRETS: undefined }),
      ],
      [
        "standalone CHECKOUT_PAY_STATE_KEYS override",
        (env) => ({
          ...env,
          CHECKOUT_PAY_STATE_KEYS: siblingDecoded.CHECKOUT_PAY_STATE_KEYS,
        }),
      ],
      [
        "standalone RESERVATION_ACCESS_TOKEN_SECRET override",
        (env) => ({
          ...env,
          RESERVATION_ACCESS_TOKEN_SECRET:
            siblingDecoded.RESERVATION_ACCESS_TOKEN_SECRET,
        }),
      ],
      [
        "standalone ACCOUNTING_DOCUMENT_SNAPSHOT_ACTIVE_KEY_ID override",
        (env) => ({
          ...env,
          ACCOUNTING_DOCUMENT_SNAPSHOT_ACTIVE_KEY_ID: "PREVIEW_V1",
        }),
      ],
      [
        "standalone ACCOUNTING_DOCUMENT_SNAPSHOT_KEY_PREVIEW_V1 override",
        (env) => ({
          ...env,
          ACCOUNTING_DOCUMENT_SNAPSHOT_KEY_PREVIEW_V1:
            siblingDecoded.ACCOUNTING_DOCUMENT_SNAPSHOT_KEY_PREVIEW_V1,
        }),
      ],
      [
        "standalone ACCOUNTING_DOCUMENT_SNAPSHOT_KEY_* override",
        (env) => ({
          ...env,
          ACCOUNTING_DOCUMENT_SNAPSHOT_KEY_K202608:
            siblingDecoded.ACCOUNTING_DOCUMENT_SNAPSHOT_KEY_PREVIEW_V1,
        }),
      ],
    ];

    const logs = captureConsole();
    try {
      await withProcessEnv(
        {
          [previewApplicationSettingsVariable]: ownSettings,
          ...ownDecoded,
          WORKSPACE_PUBLIC_ORIGIN: origin,
        },
        async () => {
          for (const [, prepareEnv] of variants) {
            for (const role of ["api", "tasks"] as const) {
              const w = world();
              const input: Input = w[role]();
              input.env = prepareEnv(input.env as Record<string, unknown>);
              const handler = serveUnderOuter(
                Reflect.apply(previewServiceStartup, undefined, [
                  input,
                ]) as ReturnType<typeof previewServiceStartup<never, never>>,
                outerProvider
              );
              await expectUnavailable(w, handler);
            }
          }
        }
      );
      expectNoSecretLeak(logs.entries, [
        ownSettings,
        siblingSettings,
        ownDecoded.BETTER_AUTH_SECRETS,
        siblingDecoded.BETTER_AUTH_SECRETS,
        siblingDecoded.CHECKOUT_PAY_STATE_KEYS,
        siblingDecoded.RESERVATION_ACCESS_TOKEN_SECRET,
        siblingDecoded.ACCOUNTING_DOCUMENT_SNAPSHOT_KEY_PREVIEW_V1,
      ]);
    } finally {
      logs.restore();
    }
  });

  test("scheduler-worker remains health-only without settings and fails closed if mounted with settings or standalone secret overrides", async () => {
    const ownDecoded = decodedSettingsOf(ownSettings, own);
    const logs = captureConsole();
    try {
      const cleanWorld = world();
      const cleanScheduler = serveUnderOuter(
        previewServiceStartup(cleanWorld.scheduler()),
        ConfigProvider.fromEnvRecord({
          [previewApplicationSettingsVariable]: ownSettings,
          ...ownDecoded,
        })
      );
      await expectHealthy(cleanScheduler);
      for (const topic of previewQueueTopics) {
        const request = await taskRequestFor(topic);
        expect((await cleanScheduler(request)).status).toBe(404);
        expect(request.bodyUsed).toBe(false);
      }
      for (const { handlerPath } of workspaceScheduleContracts) {
        expect(
          (await cleanScheduler(new Request(workerUrl(handlerPath)))).status
        ).toBe(404);
      }
      const { generation } = identityOf(own);
      expect((await probe(cleanScheduler, generation)).status).toBe(503);
      expect((await callRpc(cleanScheduler, generation)).status).toBe(503);

      const forbiddenSchedulerEnvs: ReadonlyArray<Record<string, unknown>> = [
        { [previewApplicationSettingsVariable]: ownSettings },
        { [previewApplicationSettingsVariable]: "malformed" },
        { [previewApplicationSettingsVariable]: "" },
        { [previewApplicationSettingsVariable]: undefined },
        { BETTER_AUTH_SECRETS: ownDecoded.BETTER_AUTH_SECRETS },
        { CHECKOUT_PAY_STATE_KEYS: ownDecoded.CHECKOUT_PAY_STATE_KEYS },
        {
          RESERVATION_ACCESS_TOKEN_SECRET:
            ownDecoded.RESERVATION_ACCESS_TOKEN_SECRET,
        },
        { ACCOUNTING_DOCUMENT_SNAPSHOT_ACTIVE_KEY_ID: "PREVIEW_V1" },
        {
          ACCOUNTING_DOCUMENT_SNAPSHOT_KEY_PREVIEW_V1:
            ownDecoded.ACCOUNTING_DOCUMENT_SNAPSHOT_KEY_PREVIEW_V1,
        },
        {
          ACCOUNTING_DOCUMENT_SNAPSHOT_KEY_OTHER:
            ownDecoded.ACCOUNTING_DOCUMENT_SNAPSHOT_KEY_PREVIEW_V1,
        },
      ];
      for (const extra of forbiddenSchedulerEnvs) {
        const w = world();
        const input = w.scheduler();
        Object.assign(input.env, extra);
        await expectUnavailable(w, start(input));
      }

      // Unverified runtimes and extra caller keys fail closed even with valid settings.
      const unverifiedTasks = world();
      const badTasks = unverifiedTasks.tasks();
      Reflect.deleteProperty(
        badTasks.env,
        "WORKSPACE_PREVIEW_CALLBACK_ORIGIN_SHA256"
      );
      await expectUnavailable(unverifiedTasks, start(badTasks));

      const extraKeyWorld = world();
      const extraKeyTasks: Input = {
        ...extraKeyWorld.tasks(),
        applicationSettings: ownSettings,
      };
      await expectUnavailable(extraKeyWorld, start(extraKeyTasks));

      expectNoSecretLeak(logs.entries, [
        ownSettings,
        ownDecoded.BETTER_AUTH_SECRETS,
      ]);
    } finally {
      logs.restore();
    }
  });

  test("snapshots application settings and binding once at startup, ignores getter drift and post-startup mutation, and isolates active requests from outer ConfigProvider", async () => {
    const initialSettings = generatePreviewApplicationSettings(
      environmentIdOf(own)
    );
    const replacedSettings = generatePreviewApplicationSettings(
      environmentIdOf(own)
    );
    const initialDecoded = decodedSettingsOf(initialSettings, own);
    const replacedDecoded = decodedSettingsOf(replacedSettings, own);
    const [initialKey] = await deriveRecipientKey(
      initialDecoded.BETTER_AUTH_SECRETS
    );
    const [replacedKey] = await deriveRecipientKey(
      replacedDecoded.BETTER_AUTH_SECRETS
    );
    if (!initialKey || !replacedKey) throw new Error("expected derived keys");

    const outerProvider = ConfigProvider.fromEnvRecord({
      [previewApplicationSettingsVariable]: replacedSettings,
      ...replacedDecoded,
      WORKSPACE_PUBLIC_ORIGIN: "https://outer.invalid",
      IGLOOHOME_ALGOPIN_TARGET_DEVICE_ID: "outer-device",
    });

    let settingsReads = 0;
    let bindingReads = 0;
    const seen: boolean[] = [];
    const tasks = tasksInputFor(
      own,
      {
        ...world().consumers,
        [automationUnit]: () =>
          verifyProjectedConfig(origin, initialDecoded, initialKey).pipe(
            Effect.map((ok) => {
              seen.push(ok);
              return { _tag: "Handled" } as const;
            }),
            Effect.orDie
          ),
      },
      {
        WORKSPACE_PUBLIC_ORIGIN: "https://caller.invalid",
        IGLOOHOME_ALGOPIN_TARGET_DEVICE_ID: "caller-device",
      },
      origin,
      initialSettings
    );
    const binding = bindingFor(own);
    Object.defineProperty(tasks, "binding", {
      enumerable: true,
      configurable: true,
      get() {
        bindingReads += 1;
        return bindingReads === 1 ? binding : bindingFor(sibling);
      },
    });
    Object.defineProperty(tasks.env, previewApplicationSettingsVariable, {
      enumerable: true,
      configurable: true,
      get() {
        settingsReads += 1;
        return settingsReads === 1 ? initialSettings : replacedSettings;
      },
    });

    const activeStatus = (
      routes: Layer.Layer<never, never, HttpRouter.HttpRouter>,
      request: Request
    ) =>
      Effect.runPromise(
        Effect.gen(function* () {
          const app = yield* HttpRouter.toHttpEffect(routes);
          const response = yield* app.pipe(
            Effect.provideService(
              HttpServerRequest.HttpServerRequest,
              HttpServerRequest.fromWeb(request)
            ),
            Effect.provideService(ConfigProvider.ConfigProvider, outerProvider)
          );
          return response.status;
        }).pipe(
          Effect.provideService(ConfigProvider.ConfigProvider, outerProvider),
          Effect.scoped
        )
      );

    await withProcessEnv(
      {
        [previewApplicationSettingsVariable]: replacedSettings,
        ...replacedDecoded,
        WORKSPACE_PUBLIC_ORIGIN: "https://process.invalid",
        IGLOOHOME_ALGOPIN_TARGET_DEVICE_ID: "process-device",
      },
      async () => {
        const taskRoutes = previewServiceStartup(tasks);
        binding.fill(0);
        Object.defineProperty(tasks.env, previewApplicationSettingsVariable, {
          enumerable: true,
          configurable: true,
          writable: true,
          value: replacedSettings,
        });
        tasks.env.WORKSPACE_PUBLIC_ORIGIN = "https://mutated.invalid";
        tasks.env.IGLOOHOME_ALGOPIN_TARGET_DEVICE_ID = "mutated-device";
        process.env.WORKSPACE_PUBLIC_ORIGIN = "https://process-mutated.invalid";

        expect(
          await activeStatus(taskRoutes, await taskRequestFor(automationUnit))
        ).toBe(200);
        Reflect.deleteProperty(tasks.env, previewApplicationSettingsVariable);
        expect(
          await activeStatus(taskRoutes, await taskRequestFor(automationUnit))
        ).toBe(200);

        const apiInput = apiInputFor(
          own,
          (path) =>
            HttpRouter.add(
              "POST",
              path,
              verifyProjectedConfig(origin, initialDecoded, initialKey).pipe(
                Effect.map((ok) => {
                  seen.push(ok);
                  return HttpServerResponse.empty({ status: 204 });
                }),
                Effect.orDie
              )
            ),
          {
            WORKSPACE_PUBLIC_ORIGIN: "https://caller.invalid",
            IGLOOHOME_ALGOPIN_TARGET_DEVICE_ID: "caller-device",
          },
          origin,
          initialSettings
        );
        const apiRoutes = previewServiceStartup(apiInput);
        apiInput.env[previewApplicationSettingsVariable] = replacedSettings;
        const apiRequest = new Request(`http://localhost${previewRpcPath}`, {
          method: "POST",
          body: "{}",
          headers: {
            "x-deskohub-preview-generation": identityOf(own).generation,
          },
        });
        expect(await activeStatus(apiRoutes, apiRequest)).toBe(204);
      }
    );

    expect(bindingReads).toBe(1);
    expect(settingsReads).toBe(1);
    expect(seen).toEqual([true, true, true]);

    // Adding valid settings after a broken startup never recovers.
    const brokenWorld = world();
    const lateInput = brokenWorld.tasks();
    Reflect.deleteProperty(lateInput.env, previewApplicationSettingsVariable);
    const lateHandler = start(lateInput);
    lateInput.env[previewApplicationSettingsVariable] = initialSettings;
    await expectUnavailable(brokenWorld, lateHandler);
  });

  test("malformed deployment origins, extra caller keys and unverified inputs fail closed even when settings and origins exist in env or process", async () => {
    const rawBinding = (deployment: Record<string, unknown>) =>
      bytesOf(
        JSON.stringify({
          schema: "workspace-preview-environment-binding/v1",
          expected: own,
          deployment,
        })
      );
    const badBindings: ReadonlyArray<readonly [string, Uint8Array]> = [
      [
        "http origin",
        rawBinding({
          id: own.deploymentId,
          origin: `http://workspace-synthetic-${own.prNumber}.vercel.app`,
        }),
      ],
      [
        "branch alias origin",
        rawBinding({
          id: own.deploymentId,
          origin: "https://workspace-git-feat.vercel.app",
        }),
      ],
      [
        "non-vercel host",
        rawBinding({
          id: own.deploymentId,
          origin: "https://attacker.example",
        }),
      ],
      [
        "origin with path",
        rawBinding({
          id: own.deploymentId,
          origin: `${origin}/extra`,
        }),
      ],
      [
        "origin with port",
        rawBinding({
          id: own.deploymentId,
          origin: `${origin}:443`,
        }),
      ],
      [
        "mismatched deployment id",
        rawBinding({
          id: sibling.deploymentId,
          origin,
        }),
      ],
    ];

    await withProcessEnv(
      {
        [previewApplicationSettingsVariable]: ownSettings,
        WORKSPACE_PUBLIC_ORIGIN: origin,
        IGLOOHOME_ALGOPIN_TARGET_DEVICE_ID: fixtureDeviceId,
      },
      async () => {
        for (const [, badBytes] of badBindings) {
          const w = world();
          const input = w.api();
          input.binding = badBytes;
          input.env.WORKSPACE_PUBLIC_ORIGIN = origin;
          await expectUnavailable(w, start(input));
        }

        for (const extraKey of [
          "origin",
          "publicOrigin",
          "WORKSPACE_PUBLIC_ORIGIN",
          "applicationSettings",
          "IGLOOHOME_ALGOPIN_TARGET_DEVICE_ID",
        ]) {
          const w = world();
          const input: Input = { ...w.api(), [extraKey]: origin };
          await expectUnavailable(w, start(input));
        }

        const unverified = world();
        const badEnvApi = unverified.api();
        badEnvApi.env.WORKSPACE_PUBLIC_ORIGIN = origin;
        badEnvApi.env.WORKSPACE_PREVIEW_DEPLOYMENT_ID = sibling.deploymentId;
        await expectUnavailable(unverified, start(badEnvApi));
      }
    );
  });
});

describe("previewServiceStartup feature flags", () => {
  const readGates = Effect.gen(function* () {
    const flags = yield* WorkspaceFeatureFlagService;
    const sources = yield* WorkspaceFeatureFlagSourcesLoader.pipe(
      Effect.flatMap((load) => Effect.promise(load))
    );
    const batch = yield* flags.evaluateFlags({
      flagKeys: ["cowork_passes", "discount_codes", "office_page"],
    });
    return {
      sources,
      cowork: yield* CoworkPassesReleaseGate.isOpen,
      coworkRelease: yield* CoworkPassesReleaseGate.release,
      reminder: yield* CoworkPassesReleaseGate.isOpen.pipe(
        Effect.provide(
          CoworkPassesReleaseGateForReminders.pipe(
            Layer.provide(StandaloneHostFeatureFlagSources)
          )
        )
      ),
      discount: yield* flags.isEnabled("discount_codes"),
      office: yield* OfficeReleaseGate.isOpen,
      batch: [
        batch.getFlag("cowork_passes"),
        batch.getFlag("discount_codes"),
        batch.getFlag("office_page"),
      ],
    };
  }).pipe(
    Effect.provide(
      Layer.mergeAll(
        WorkspaceFeatureFlagService.Default,
        CoworkPassesReleaseGateForRun,
        OfficeReleaseGateForRun
      ).pipe(Layer.provideMerge(StandaloneFeatureFlagSourcesLayer))
    ),
    Effect.provideService(
      CurrentWorkspaceRequestHeaders,
      new Headers({
        cookie:
          "ph_phc_test_posthog=%7B%22featureFlags%22%3A%7B%22office_page%22%3Atrue%7D%7D",
        "x-deskohub-feature-flags": '{"office_page":true}',
      })
    ),
    Effect.orDie
  );

  const ambient = {
    POSTHOG_FEATURE_FLAG_OVERRIDES:
      '{"cowork_passes":false,"discount_codes":true,"office_page":true}',
    WORKSPACE_BACKEND_PREVIEW_FEATURE_FLAG_OVERRIDES: '{"office_page":true}',
    POSTHOG_API_KEY: "phx_synthetic_unused",
    POSTHOG_API_HOST: "https://eu.posthog.invalid",
    POSTHOG_PROJECT_ID: "99999",
    VERCEL_ENV: "production",
  };

  test("applies trusted flags on API and tasks-worker, isolates interleaving siblings, keeps omitted flags closed, and ignores ambient/cookie/remote sources", async () => {
    const fetchSpy = spyOn(globalThis, "fetch").mockImplementation(
      Object.assign(
        async () => {
          throw new Error("installed preview must not call fetch");
        },
        { preconnect: globalThis.fetch.preconnect }
      )
    );
    const outer = ConfigProvider.layer(
      ConfigProvider.fromEnvRecord({
        ...ambient,
        WORKSPACE_DEPLOYMENT_STAGE: "production",
      })
    );
    type Gates = Effect.Success<typeof readGates>;
    const mount = (r: Layer.Layer<never, never, HttpRouter.HttpRouter>) => {
      const { handler, dispose } = HttpRouter.toWebHandler(
        r.pipe(Layer.provide(outer)),
        { disableLogger: true }
      );
      disposers.push(dispose);
      return handler;
    };
    const rec = (b: Gates[]) =>
      readGates.pipe(Effect.tap((s) => Effect.sync(() => b.push(s))));
    const rpc =
      (b: Gates[], atBuild = false) =>
      (p: typeof previewRpcPath) => {
        const r = HttpRouter.add(
          "POST",
          p,
          rec(b).pipe(Effect.as(HttpServerResponse.empty({ status: 204 })))
        );
        return atBuild ? Layer.merge(Layer.effectDiscard(rec(b)), r) : r;
      };
    const textOf = (t: PreviewProofTarget) =>
      new TextDecoder().decode(bindingFor(t));
    try {
      const overrides: {
        cowork_passes?: boolean;
        discount_codes?: boolean;
        office_page?: boolean;
      } = { cowork_passes: true, discount_codes: false };
      const ownSeen: Gates[] = [];
      const siblingSeen: Gates[] = [];
      const closedSeen: Gates[] = [];
      const apiInput = {
        ...world().api(),
        env: { ...containerEnv("api"), ...ambient },
        featureFlags: {
          binding: recordText(),
          overrides,
        } as PreviewFeatureFlagsInput,
        apiRoutes: rpc(ownSeen, true),
      };
      const apiOwn = mount(previewServiceStartup(apiInput));
      overrides.cowork_passes = false;
      overrides.office_page = true;
      apiInput.featureFlags = {
        binding: textOf(sibling),
        overrides: { office_page: true },
      };
      const wTasks = world();
      const tasksOwn = mount(
        previewServiceStartup({
          ...wTasks.tasks(),
          env: { ...containerEnv("tasks-worker"), ...ambient },
          featureFlags: {
            binding: recordText(),
            overrides: { cowork_passes: true, discount_codes: false },
          },
          consumers: {
            ...wTasks.consumers,
            [paid]: () =>
              rec(ownSeen).pipe(Effect.as({ _tag: "Handled" } as const)),
          },
        })
      );
      const apiSibling = mount(
        previewServiceStartup({
          ...world().api(),
          binding: bindingFor(sibling),
          env: { ...containerEnv("api", sibling), ...ambient },
          featureFlags: {
            binding: textOf(sibling),
            overrides: { cowork_passes: false, office_page: true },
          },
          apiRoutes: rpc(siblingSeen),
        })
      );
      const apiClosed = mount(
        previewServiceStartup({
          ...world().api(),
          env: {
            ...containerEnv("api"),
            ...ambient,
            POSTHOG_FEATURE_FLAG_OVERRIDES: "{bad",
          },
          apiRoutes: rpc(closedSeen),
        })
      );
      const statuses = (
        await Promise.all([
          callRpc(apiOwn, identityOf(own).generation),
          callRpc(apiSibling, identityOf(sibling).generation),
          callRpc(apiClosed, identityOf(own).generation),
          tasksOwn(taskRequest(paid)),
          callRpc(apiOwn, identityOf(own).generation),
        ])
      ).map((r) => r.status);
      expect(statuses).toEqual([204, 204, 204, 200, 204]);
      await expectProof(apiOwn, own);
      const strip = ({ sources: _s, ...rest }: Gates) => rest;
      const ownExp = {
        cowork: true,
        coworkRelease: "on" as const,
        reminder: true,
        discount: false,
        office: false,
        batch: [true, false, false],
      };
      expect(ownSeen.map(strip)).toEqual(Array(4).fill(ownExp));
      expect(siblingSeen.map(strip)).toEqual([
        {
          ...ownExp,
          cowork: false,
          coworkRelease: "off",
          reminder: false,
          office: true,
          batch: [false, false, true],
        },
      ]);
      expect(closedSeen.map(strip)).toEqual([
        {
          ...ownExp,
          cowork: false,
          coworkRelease: "undecided",
          reminder: false,
          batch: [false, false, false],
        },
      ]);
      expect(
        new Set([
          standaloneFeatureFlagSources,
          ...[...ownSeen, ...siblingSeen, ...closedSeen].map((s) => s.sources),
        ]).size
      ).toBeGreaterThanOrEqual(4);
      const ordinary = await WorkspaceFeatureFlagSourcesLoader.pipe(
        Effect.flatMap((load) => Effect.promise(load)),
        Effect.provide(StandaloneFeatureFlagSourcesLayer),
        Effect.runPromise
      );
      expect(ordinary).toBe(standaloneFeatureFlagSources);
      expect(fetchSpy).not.toHaveBeenCalled();
    } finally {
      fetchSpy.mockRestore();
    }
  });

  test("refuses scheduler, mismatched, malformed, accessor, or proxied featureFlags without running getters, traps, routes, or consumers", async () => {
    const one = { cowork_passes: true };
    const valid: PreviewFeatureFlagsInput = {
      binding: recordText(),
      overrides: one,
    };
    const textOf = (t: PreviewProofTarget, o?: string) =>
      new TextDecoder().decode(bindingFor(t, o));
    const p = (overrides: unknown, binding: unknown = recordText()) => ({
      binding,
      overrides,
    });
    for (const bad of [
      { ...world().scheduler(), featureFlags: valid },
      { ...world().scheduler(), featureFlags: undefined },
      Object.assign(
        Object.create({ featureFlags: valid }),
        world().scheduler()
      ),
    ]) {
      await expectUnavailable(world(), start(bad));
    }
    let calls = 0;
    const getter = <T extends object>(t: T, k: string, v: unknown) =>
      Object.defineProperty(t, k, {
        enumerable: true,
        get() {
          calls += 1;
          return v;
        },
      });
    const trap = <T extends object>(x: T): T =>
      new Proxy(x, {
        get() {
          calls += 1;
          return undefined;
        },
        ownKeys() {
          calls += 1;
          return [];
        },
        getOwnPropertyDescriptor() {
          calls += 1;
          return undefined;
        },
      });
    for (const bad of [
      undefined,
      null,
      {},
      p(one, textOf(sibling)),
      p(one, textOf(later)),
      p(
        one,
        textOf(
          own,
          `https://workspace-synthetic-${own.prNumber}-old.vercel.app`
        )
      ),
      p(one, recordText().replace("/v1", "/v2")),
      p(one, JSON.stringify(JSON.parse(recordText()), null, 2)),
      p(one, bindingFor()),
      p({}),
      p({ unknown_flag: true }),
      p({ cowork_passes: "true" }),
      p({ cowork_passes: undefined }),
      { ...valid, extra: true },
      p(Object.create(one)),
      p(Object.assign({ ...one }, { [Symbol("x")]: true })),
      getter({ overrides: one }, "binding", recordText()),
      p(getter({}, "cowork_passes", true)),
      trap(valid),
      p(trap({ ...one })),
    ]) {
      for (const role of ["api", "tasks"] as const) {
        const w = world();
        await expectUnavailable(w, start({ ...w[role](), featureFlags: bad }));
      }
    }
    for (const build of [
      (w: World) => getter({ ...w.api() }, "featureFlags", valid),
      (w: World) =>
        Object.defineProperty({ ...w.api() }, "featureFlags", {
          enumerable: false,
          value: valid,
        }),
      (w: World) =>
        Object.assign(
          Object.create(getter({}, "featureFlags", valid)),
          w.api()
        ),
      (w: World) => trap({ ...w.api(), featureFlags: valid }),
      (w: World) => {
        const b = w.api();
        return { ...b, env: trap(b.env), featureFlags: valid };
      },
    ]) {
      const w = world();
      await expectUnavailable(w, start(build(w)));
    }
    expect(calls).toBe(0);
    const wRepair = world();
    const broken: PreviewFeatureFlagsInput = {
      binding: textOf(sibling),
      overrides: one,
    };
    const repairInput = { ...wRepair.api(), featureFlags: broken };
    const repairHandler = start(repairInput);
    repairInput.featureFlags = valid;
    await expectUnavailable(wRepair, repairHandler);
  });
});

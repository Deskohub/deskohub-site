import { describe, expect, test } from "bun:test";
import { OrdinaryHostHasPreviewSettings } from "@deskohub/workspace-backend/shared/workspace-host";
import { previewSettingPrefix } from "@deskohub/workspace-cloud-run/preview-environment-proof";
import {
  backendRevisionHeader,
  cloudRunRevisionHeader,
  previewDatabaseEndpoint,
  previewGenerationHeader,
  previewRuntimeGeneration,
} from "@deskohub/workspace-cloud-run/preview-generation";
import { workspaceQueueContracts } from "@deskohub/workspace-infrastructure/src/contracts/queue-contracts";
import { workspaceScheduleContracts } from "@deskohub/workspace-infrastructure/src/contracts/schedule-contracts";
import { ConfigProvider, Effect, Layer, Schema } from "effect";
import { HttpRouter } from "effect/http";
import { Rpc, RpcGroup, RpcSerialization, RpcServer } from "effect/rpc";
import { guardedCustomerReads } from "./guarded-customer-reads.test-utils";
import { workspaceHttpRouterOptions } from "./http-server";
import { declaredEnv } from "./preview-environment-routes.test-utils";
import { declaredPreviewSettings } from "./preview-service-templates.test-utils";
import { workspaceRoutes } from "./routes";
import {
  previewRpcPath,
  type WorkspaceRpcPath,
  workspaceRpcOptions,
} from "./rpc-options";

const directUrl = "postgresql://ep-synthetic.eu.aws.neon.tech/workspace";
const pooledUrl =
  "postgresql://ep-synthetic-pooler.eu.aws.neon.tech/workspace?sslmode=require";
const databaseEndpoint = previewDatabaseEndpoint(directUrl);
if (!databaseEndpoint) {
  throw new Error("Invalid synthetic Neon URL");
}
const binding = {
  commitSha: "a".repeat(40),
  deploymentId: "dpl_synthetic",
  branchTag: "b-0123456789ab",
  databaseEndpoint,
};
const generation = previewRuntimeGeneration(binding);
const earlierGeneration = previewRuntimeGeneration({
  ...binding,
  deploymentId: "dpl_earlier",
});
const workerTag = "g-0123456789abcdef";
const revision = `workspace-api-pilot-${workerTag}`;
const routingEnvironment = {
  WORKSPACE_DEPLOYMENT_STAGE: "preview",
  WORKSPACE_SERVICE_ROLE: "api",
  WORKSPACE_PREVIEW_COMMIT_SHA: binding.commitSha,
  WORKSPACE_PREVIEW_DEPLOYMENT_ID: binding.deploymentId,
  WORKSPACE_PREVIEW_BRANCH_TAG: binding.branchTag,
  WORKSPACE_PREVIEW_NEON_BRANCH_ID: "br-synthetic",
  WORKSPACE_PREVIEW_DATABASE_ENDPOINT: binding.databaseEndpoint,
  WORKSPACE_PREVIEW_WORKER_ORIGIN: `https://${workerTag}---workspace-tasks-preview-759037106024.europe-west1.run.app`,
  K_REVISION: revision,
  DATABASE_URL: pooledUrl,
};

/** An ordinary deployment: a named stage and not one preview setting. */
const ordinaryEnvironment = {
  ...Object.fromEntries(
    Object.keys(routingEnvironment)
      .filter((name) => name.startsWith(previewSettingPrefix))
      .map((name) => [name, undefined])
  ),
  WORKSPACE_DEPLOYMENT_STAGE: "production",
};

const EchoRpcs = RpcGroup.make(
  Rpc.make("Echo", {
    payload: { message: Schema.String },
    success: Schema.String,
  })
);

const startRoutes = (environment: Record<string, string | undefined> = {}) => {
  const handledMessages: string[] = [];
  let installed = false;
  const handlers = EchoRpcs.toLayer(
    Effect.sync(() => {
      installed = true;
      return EchoRpcs.of({
        Echo: ({ message }) =>
          Effect.sync(() => {
            handledMessages.push(message);
            return message;
          }),
      });
    })
  );
  const rpcRoutes = (path: WorkspaceRpcPath) =>
    RpcServer.layerHttp({
      ...workspaceRpcOptions,
      path,
      group: EchoRpcs,
    }).pipe(Layer.provide(Layer.merge(handlers, RpcSerialization.layerJson)));

  return {
    ...HttpRouter.toWebHandler(
      workspaceRoutes(rpcRoutes).pipe(
        Layer.provide(
          ConfigProvider.layer(
            ConfigProvider.fromEnvRecord({
              ...routingEnvironment,
              ...environment,
            })
          )
        )
      ),
      workspaceHttpRouterOptions
    ),
    handledMessages,
    get installed() {
      return installed;
    },
  };
};

const rpcRequest = (
  expected?: string,
  path: WorkspaceRpcPath = previewRpcPath
) =>
  new Request(`http://localhost${path}`, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      ...(expected === undefined
        ? {}
        : { [previewGenerationHeader]: expected }),
    },
    body: JSON.stringify({
      _tag: "Request",
      id: "1",
      tag: "Echo",
      payload: { message: "dispatched" },
      headers: [],
    }),
  });

const probeRequest = (expected?: string) =>
  new Request("http://localhost/api/internal/backend-preview", {
    headers:
      expected === undefined ? {} : { [previewGenerationHeader]: expected },
  });

const expectProof = (response: Response, cloudRunRevision: string) => {
  expect(response.headers.get(backendRevisionHeader)).toBe(binding.commitSha);
  expect(response.headers.get(cloudRunRevisionHeader)).toBe(cloudRunRevision);
  expect(response.headers.get(previewGenerationHeader)).toBe(generation);
};

test("preview RPC rejects missing, stale and duplicate generations before reading the body", async () => {
  const server = startRoutes();
  try {
    for (const expected of [
      undefined,
      earlierGeneration,
      `${generation}, ${generation}`,
    ]) {
      const request = rpcRequest(expected);
      const response = await server.handler(request);
      expect(response.status).toBe(503);
      expect(response.headers.get(previewGenerationHeader)).toBeNull();
      expect(request.bodyUsed).toBe(false);
      expect(server.handledMessages).toEqual([]);
    }

    const legacy = rpcRequest(undefined, workspaceRpcOptions.path);
    expect((await server.handler(legacy)).status).toBe(404);
    expect(legacy.bodyUsed).toBe(false);
    expect(server.handledMessages).toEqual([]);

    const request = rpcRequest(generation);
    const response = await server.handler(request);
    expect(response.status).toBe(200);
    expectProof(response, revision);
    expect(request.bodyUsed).toBe(true);
    expect(server.handledMessages).toEqual(["dispatched"]);
    expect(await response.json()).toEqual([
      {
        _tag: "Exit",
        requestId: "1",
        exit: { _tag: "Success", value: "dispatched" },
      },
    ]);
  } finally {
    await server.dispose();
  }
});

test.each([
  ["WORKSPACE_PREVIEW_COMMIT_SHA", "invalid"],
  ["WORKSPACE_PREVIEW_DEPLOYMENT_ID", undefined],
  ["WORKSPACE_PREVIEW_BRANCH_TAG", "arbitrary-branch"],
  ["WORKSPACE_PREVIEW_NEON_BRANCH_ID", "invalid"],
  ["WORKSPACE_PREVIEW_DATABASE_ENDPOINT", "invalid"],
  [
    "WORKSPACE_PREVIEW_WORKER_ORIGIN",
    "https://g-ffffffffffffffff---tasks-123.run.app",
  ],
  [
    "WORKSPACE_PREVIEW_WORKER_ORIGIN",
    `${routingEnvironment.WORKSPACE_PREVIEW_WORKER_ORIGIN}/rpc`,
  ],
  [
    "WORKSPACE_PREVIEW_WORKER_ORIGIN",
    `https://${workerTag}---workspace-api-preview-123.europe-west1.run.app`,
  ],
  [
    "WORKSPACE_PREVIEW_WORKER_ORIGIN",
    `https://${workerTag}---workspace-tasks-preview-shadow-123.europe-west1.run.app`,
  ],
  [
    "WORKSPACE_PREVIEW_WORKER_ORIGIN",
    `https://${workerTag}---workspace-tasks-preview-123456789012.europe-west1.run.app`,
  ],
  ["K_REVISION", undefined],
  ["K_REVISION", `workspace-tasks-preview-${workerTag}`],
  ["K_REVISION", `workspace-api-preview-${workerTag}`],
  ["DATABASE_URL", "postgresql://ep-stale.eu.aws.neon.tech/workspace"],
  ["DATABASE_URL", `${directUrl}?%68ost=ep-stale.eu.aws.neon.tech`],
  ["DATABASE_URL", `${directUrl}?dbname=other`],
  ["DATABASE_URL", `${directUrl}?options=-c%20search_path%3Dother`],
  ["DATABASE_URL", `${directUrl}?port=5433`],
  ["DATABASE_URL", directUrl.replace("/workspace", ":5433/workspace")],
  ["DATABASE_URL", undefined],
])(
  "invalid preview binding returns 503 without installing RPC routes (%s)",
  async (key, value) => {
    const server = startRoutes({ [key]: value });
    try {
      const request = rpcRequest(generation);
      const response = await server.handler(request);
      expect(response.status).toBe(503);
      expect(await response.text()).toBe("");
      expect(request.bodyUsed).toBe(false);
      expect(server.installed).toBe(false);
      expect((await server.handler(probeRequest(generation))).status).toBe(503);
      const health = await server.handler(
        new Request("http://localhost/healthz")
      );
      expect(health.status).toBe(200);
      expect(await health.text()).toBe("ok");
      expect(health.headers.get(previewGenerationHeader)).toBeNull();
    } finally {
      await server.dispose();
    }
  }
);

test.each([
  ["api", "workspace-api-pilot"],
  ["tasks-worker", "workspace-tasks-preview"],
  ["scheduler-worker", "workspace-scheduler-preview"],
])(
  "preview %s probe returns only the expected generation proof",
  async (role, service) => {
    const cloudRunRevision = `${service}-${workerTag}`;
    const server = startRoutes({
      WORKSPACE_SERVICE_ROLE: role,
      K_REVISION: cloudRunRevision,
      DATABASE_URL: pooledUrl,
    });
    try {
      expect((await server.handler(probeRequest())).status).toBe(503);
      expect((await server.handler(probeRequest("stale"))).status).toBe(503);
      const response = await server.handler(probeRequest(generation));
      expect(response.status).toBe(200);
      expect(response.headers.get("cache-control")).toBe("private, no-store");
      expectProof(response, cloudRunRevision);
      expect(await response.json()).toEqual({
        commitSha: binding.commitSha,
        cloudRunRevision,
        generation,
        workerTag,
      });

      if (role !== "api") {
        expect((await server.handler(rpcRequest(generation))).status).toBe(404);
        expect(server.installed).toBe(false);
      }
    } finally {
      await server.dispose();
    }
  }
);

test.each([
  ["no stage", { WORKSPACE_DEPLOYMENT_STAGE: undefined }],
  ["production", ordinaryEnvironment],
  [
    "sandbox",
    { ...ordinaryEnvironment, WORKSPACE_DEPLOYMENT_STAGE: "sandbox" },
  ],
] as const)(
  "%s keeps ordinary RPC dispatch and rejects preview RPC before reading the body",
  async (_, environment) => {
    const server = startRoutes(environment);
    try {
      for (const supplied of [generation, ""]) {
        const request = rpcRequest(supplied, workspaceRpcOptions.path);
        expect((await server.handler(request)).status).toBe(503);
        expect(request.bodyUsed).toBe(false);
        expect(server.handledMessages).toEqual([]);
      }
      const preview = rpcRequest(generation);
      expect((await server.handler(preview)).status).toBe(404);
      expect(preview.bodyUsed).toBe(false);
      expect(server.handledMessages).toEqual([]);
      const response = await server.handler(
        rpcRequest(undefined, workspaceRpcOptions.path)
      );
      expect(response.status).toBe(200);
      expect(response.headers.get(previewGenerationHeader)).toBeNull();
      expect(server.handledMessages).toEqual(["dispatched"]);
      expect((await server.handler(probeRequest(generation))).status).toBe(404);
    } finally {
      await server.dispose();
    }
  }
);

test.each([
  ["tasks-worker", 401],
  ["api", 404],
  ["scheduler-worker", 404],
])(
  "the %s role answers the Fio account poll queue path with %i",
  async (role, status) => {
    const server = startRoutes({
      ...ordinaryEnvironment,
      WORKSPACE_SERVICE_ROLE: role,
    });
    try {
      const response = await server.handler(
        new Request("http://localhost/api/queues/workspace/fio-account-poll", {
          method: "POST",
        })
      );
      expect(response.status).toBe(status);
    } finally {
      await server.dispose();
    }
  }
);

test("development accepts only authenticated ordinary RPC requests", async () => {
  const secret = crypto.randomUUID();
  const server = startRoutes({
    ...ordinaryEnvironment,
    WORKSPACE_DEPLOYMENT_STAGE: "development",
    WORKSPACE_LOCAL_API_SECRET: secret,
  });
  const request = (preview?: string) => {
    const message = rpcRequest(preview, workspaceRpcOptions.path);
    message.headers.set("authorization", `Bearer ${secret}`);
    return message;
  };
  try {
    const missing = rpcRequest(undefined, workspaceRpcOptions.path);
    const wrong = request();
    wrong.headers.set("authorization", `Bearer ${crypto.randomUUID()}`);
    for (const invalid of [missing, wrong]) {
      expect((await server.handler(invalid)).status).toBe(401);
      expect(invalid.bodyUsed).toBe(false);
    }
    expect((await server.handler(request(generation))).status).toBe(503);
    expect((await server.handler(rpcRequest(generation))).status).toBe(404);
    expect(server.handledMessages).toEqual([]);
    expect((await server.handler(request())).status).toBe(200);
    expect(server.handledMessages).toEqual(["dispatched"]);
  } finally {
    await server.dispose();
  }
});

for (const [role, service, path, method] of [
  [
    "tasks-worker",
    "workspace-tasks-preview",
    "/api/queues/workspace/fio-account-poll",
    "POST",
  ],
  [
    "scheduler-worker",
    "workspace-scheduler-preview",
    "/api/cron/workspace/auth-cleanup",
    "GET",
  ],
] as const) {
  test(`${role} distinguishes manual from nightly workers without generation metadata`, async () => {
    for (const [name, status] of [
      [service, 503],
      [
        role === "tasks-worker"
          ? "workspace-scheduler-nightly"
          : "workspace-tasks-nightly",
        503,
      ],
      [undefined, 503],
      [service.replace("-preview", "-nightly"), 200],
    ] as const) {
      const server = startRoutes({
        WORKSPACE_SERVICE_ROLE: role,
        K_SERVICE: name,
        WORKSPACE_PREVIEW_DEPLOYMENT_ID: undefined,
        WORKSPACE_PREVIEW_COMMIT_SHA: undefined,
        K_REVISION: `${name}-nightly`,
      });
      try {
        expect(
          (await server.handler(new Request("http://localhost/healthz"))).status
        ).toBe(status);
        expect(
          (
            await server.handler(
              new Request(`http://localhost${path}`, { method })
            )
          ).status
        ).toBe(status === 200 ? 401 : 404);
      } finally {
        await server.dispose();
      }
    }
  });

  test.each([
    undefined,
    "postgresql://ep-stale.eu.aws.neon.tech/workspace",
    `${directUrl}?host=ep-stale.eu.aws.neon.tech`,
  ])(
    `${role} cannot serve a preview with a missing or mismatched database`,
    async (database) => {
      const server = startRoutes({
        WORKSPACE_SERVICE_ROLE: role,
        K_REVISION: `${service}-${workerTag}`,
        DATABASE_URL: database,
      });
      try {
        expect((await server.handler(probeRequest(generation))).status).toBe(
          503
        );
        expect(
          (await server.handler(new Request("http://localhost/healthz"))).status
        ).toBe(503);
        expect(
          (
            await server.handler(
              new Request(`http://localhost${path}`, { method })
            )
          ).status
        ).toBe(404);
      } finally {
        await server.dispose();
      }
    }
  );

  test(`${role} mounts authenticated work for the matching direct database URL`, async () => {
    const server = startRoutes({
      WORKSPACE_SERVICE_ROLE: role,
      K_REVISION: `${service}-${workerTag}`,
      DATABASE_URL: directUrl,
    });
    try {
      expect((await server.handler(probeRequest(generation))).status).toBe(200);
      expect(
        (
          await server.handler(
            new Request(`http://localhost${path}`, { method })
          )
        ).status
      ).toBe(401);
    } finally {
      await server.dispose();
    }
  });
}

for (const [role, method, contracts] of [
  ["scheduler-worker", "GET", workspaceScheduleContracts],
  ["tasks-worker", "POST", workspaceQueueContracts],
] as const) {
  test(`the existing router keeps a per-PR ${role} out of the pilot and nightly handlers`, async () => {
    const server = startRoutes(declaredEnv(role));
    try {
      expect(
        (await server.handler(new Request("http://localhost/healthz"))).status
      ).toBe(503);
      for (const { handlerPath } of contracts) {
        const request = new Request(`http://localhost${handlerPath}`, {
          method,
          ...(method === "POST" ? { body: "{}" } : {}),
        });
        expect((await server.handler(request)).status).toBe(404);
        expect(request.bodyUsed).toBe(false);
      }
      expect(server.handledMessages).toEqual([]);
    } finally {
      await server.dispose();
    }
  });
}

describe("the guarded customer reads", () => {
  const serve = async (
    environment: Record<string, string | undefined>,
    path: WorkspaceRpcPath
  ) => {
    const reads = await guardedCustomerReads();
    const server = HttpRouter.toWebHandler(
      workspaceRoutes(reads.routes).pipe(
        Layer.provide(
          ConfigProvider.layer(
            ConfigProvider.fromEnvRecord({
              ...routingEnvironment,
              ...environment,
            })
          )
        )
      ),
      workspaceHttpRouterOptions
    );
    const headers: Readonly<Record<string, string>> =
      path === previewRpcPath ? { [previewGenerationHeader]: generation } : {};
    const host = [server.handler, path, headers] as const;
    return { reads, host, dispose: server.dispose };
  };

  test.each(["production", "sandbox"])(
    "answer on an ordinary %s host",
    async (stage) => {
      const { reads, host, dispose } = await serve(
        { ...ordinaryEnvironment, WORKSPACE_DEPLOYMENT_STAGE: stage },
        workspaceRpcOptions.path
      );
      try {
        await reads.expectAnswered(...host);
        await reads.expectSavedCardsAnswered(...host);
      } finally {
        await dispose();
      }
    }
  );

  test.each([
    ["a preview that proves only its generation", {}, previewRpcPath],
    [
      "a preview that lost its stage",
      { WORKSPACE_DEPLOYMENT_STAGE: undefined },
      workspaceRpcOptions.path,
    ],
    [
      "a host that names no stage",
      { ...ordinaryEnvironment, WORKSPACE_DEPLOYMENT_STAGE: undefined },
      workspaceRpcOptions.path,
    ],
    [
      "a host that names an unknown stage",
      { ...ordinaryEnvironment, WORKSPACE_DEPLOYMENT_STAGE: "staging" },
      workspaceRpcOptions.path,
    ],
  ] as const)(
    "refuse %s before a session is read",
    async (_, environment, path) => {
      const { reads, host, dispose } = await serve(environment, path);
      try {
        await reads.expectRefused(...host);
      } finally {
        await dispose();
      }
    }
  );
});

describe("an ordinary stage with a preview setting", () => {
  const roles = ["api", "tasks-worker", "scheduler-worker", "webhooks"];
  const value = "synthetic-secret-value";
  /** Resolves to why the service doesn't start, or to its health answer. */
  const start = async (environment: Record<string, string | undefined>) => {
    const server = startRoutes({ ...ordinaryEnvironment, ...environment });
    try {
      return await server
        .handler(new Request("http://localhost/healthz"))
        .then(({ status }) => status)
        .catch((error: unknown) => error);
    } finally {
      await server.dispose();
    }
  };

  const expectRefusal = (answer: unknown, name: string) => {
    expect(answer).toBeInstanceOf(OrdinaryHostHasPreviewSettings);
    expect(answer).toMatchObject({
      settings: [name],
      message: expect.stringContaining(name),
    });
    expect(String(answer)).not.toContain(value);
  };

  test("the declarations name the settings this must refuse", () => {
    expect(declaredPreviewSettings()).toEqual(
      expect.arrayContaining([
        "WORKSPACE_PREVIEW_APPLICATION_SETTINGS",
        "WORKSPACE_PREVIEW_CALLBACK_ORIGIN_SHA256",
        "WORKSPACE_PREVIEW_DATABASE_VERSION",
        "WORKSPACE_PREVIEW_RUNTIME_BINDING",
        "WORKSPACE_PREVIEW_SIGNING_VERSION",
      ])
    );
  });

  test.each(["production", "development", "sandbox"])(
    "never starts on %s, whichever setting it is",
    async (stage) => {
      const host = {
        WORKSPACE_DEPLOYMENT_STAGE: stage,
        WORKSPACE_LOCAL_API_SECRET: crypto.randomUUID(),
      };
      expect(await start(host)).toBe(200);
      for (const name of [
        ...declaredPreviewSettings(),
        "WORKSPACE_PREVIEW_INVENTED_LATER",
      ]) {
        expectRefusal(await start({ ...host, [name]: value }), name);
      }
    }
  );

  test.each(roles)("never starts as %s", async (role) => {
    expect(await start({ WORKSPACE_SERVICE_ROLE: role })).toBe(200);
    const name = "WORKSPACE_PREVIEW_INVENTED_LATER";
    expectRefusal(
      await start({ WORKSPACE_SERVICE_ROLE: role, [name]: value }),
      name
    );
  });
});

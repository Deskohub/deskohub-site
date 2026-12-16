import { afterEach, describe, expect, test } from "bun:test";
import { Effect, Redacted } from "effect";
import { HttpRouter, HttpServerResponse } from "effect/http";
import { desiredPreviewEnvironment } from "./preview-environment.mjs";
import type { PreviewEnvironmentProofInput } from "./preview-environment-proof";
import {
  backendRevisionHeader,
  cloudRunRevisionHeader,
  type PreviewRole,
  previewBackendBranchTag,
  previewDatabaseEndpoint,
  previewGenerationHeader,
  previewProbePath,
  previewRpcPath,
  taggedCloudRunOrigin,
} from "./preview-generation";
import { previewApiRoutes, previewProbeRoute } from "./preview-probe-route";
import {
  deskohubRepositoryId,
  type PreviewProofTarget,
  previewProofIdentity,
} from "./preview-proof-target";

// Synthetic Neon URL: no real endpoint or credential.
const databaseUrl =
  "postgresql://synthetic:synthetic-secret@ep-synthetic-route-000001.eu-central-1.aws.neon.tech/neondb?sslmode=require";

const endpoint = (url: string) => {
  const value = previewDatabaseEndpoint(url);
  if (!value) throw new Error("synthetic URL must parse");
  return value;
};

const target = (
  overrides: Partial<PreviewProofTarget> = {}
): PreviewProofTarget => ({
  prNumber: 1878,
  headRef: "feat/1878-preview-api-probe",
  commitSha: "a".repeat(40),
  deploymentId: "dpl_Synthetic1878",
  neonBranchId: "br-synthetic-route-1878",
  databaseEndpoint: endpoint(databaseUrl),
  ...overrides,
});

const desiredFor = (expected: PreviewProofTarget) =>
  desiredPreviewEnvironment({
    repository_id: deskohubRepositoryId,
    pr_number: expected.prNumber,
    head_ref: expected.headRef,
    head_sha: expected.commitSha,
  });

/** The env the per-PR stack declares, derived here without the verifier. */
const declaredEnv = (
  role: PreviewRole = "api",
  expected = target()
): Record<string, string | undefined> => {
  const desired = desiredFor(expected);
  const tag = `c-${expected.commitSha.slice(0, 16)}`;
  const service = desired.resources.services[role];
  return {
    K_SERVICE: service,
    K_REVISION: `${service}-${tag}`,
    PORT: "8080",
    WORKSPACE_SERVICE_ROLE: role,
    WORKSPACE_DEPLOYMENT_STAGE: "preview",
    WORKSPACE_PREVIEW_COMMIT_SHA: expected.commitSha,
    WORKSPACE_PREVIEW_DEPLOYMENT_ID: expected.deploymentId,
    WORKSPACE_PREVIEW_BRANCH_TAG: previewBackendBranchTag(expected.headRef),
    WORKSPACE_PREVIEW_NEON_BRANCH_ID: expected.neonBranchId,
    WORKSPACE_PREVIEW_DATABASE_ENDPOINT: expected.databaseEndpoint,
    WORKSPACE_PREVIEW_WORKER_ORIGIN: taggedCloudRunOrigin(
      desired.resources.service_origins["tasks-worker"],
      tag
    ),
  };
};

const generationOf = (expected = target()) => {
  const generation = previewProofIdentity(expected)?.generation;
  if (!generation) throw new Error("synthetic target must have an identity");
  return generation;
};

/** The body the per-PR API declares, derived here without the verifier. */
const declaredBody = (expected = target()) => {
  const workerTag = `c-${expected.commitSha.slice(0, 16)}`;
  return {
    commitSha: expected.commitSha,
    generation: generationOf(expected),
    cloudRunRevision: `${desiredFor(expected).resources.services.api}-${workerTag}`,
    workerTag,
  };
};

const routeInput = (
  overrides: Partial<Omit<PreviewEnvironmentProofInput, "role">> = {}
): Omit<PreviewEnvironmentProofInput, "role"> => ({
  expected: target(),
  env: declaredEnv(),
  databaseUrl: Redacted.make(databaseUrl),
  ...overrides,
});

const disposers: Array<() => Promise<void>> = [];
afterEach(async () => {
  await Promise.all(disposers.splice(0).map((dispose) => dispose()));
});

/** Serves the route for any input, typed or not, as a host would. */
const serve = <Input>(input: Input) => {
  const route: ReturnType<typeof previewProbeRoute> = Reflect.apply(
    previewProbeRoute,
    undefined,
    [input]
  );
  const { handler, dispose } = HttpRouter.toWebHandler(route, {
    disableLogger: true,
  });
  disposers.push(dispose);
  return handler;
};

const probe = (
  handler: (request: Request) => Promise<Response>,
  headers: HeadersInit = { [previewGenerationHeader]: generationOf() },
  init: RequestInit = {}
) =>
  handler(
    new Request(`http://localhost${previewProbePath}`, { headers, ...init })
  );

const headerRecord = (response: Response) =>
  Object.fromEntries(
    [...response.headers].map(([name, value]) => [name, value])
  );

const expectUnavailable = async (response: Response) => {
  expect(response.status).toBe(503);
  expect(headerRecord(response)).toEqual({
    "cache-control": "private, no-store",
  });
  expect(await response.text()).toBe("");
};

const expectProof = async (response: Response, expected = target()) => {
  const body = declaredBody(expected);
  expect(response.status).toBe(200);
  expect(headerRecord(response)).toEqual({
    "cache-control": "private, no-store",
    "content-length": String(
      new TextEncoder().encode(JSON.stringify(body)).byteLength
    ),
    "content-type": "application/json",
    [backendRevisionHeader]: body.commitSha,
    [cloudRunRevisionHeader]: body.cloudRunRevision,
    [previewGenerationHeader]: body.generation,
  });
  expect(await response.json()).toEqual(body);
};

describe("previewProbeRoute", () => {
  test("answers the expected generation with exactly the canonical proof", async () => {
    await expectProof(await probe(serve(routeInput())));
  });

  test("answers each request afresh", async () => {
    const handler = serve(routeInput());
    await expectProof(await probe(handler));
    await expectProof(await probe(handler));
  });

  test("keeps no credential, binding or env value beyond the proof", async () => {
    const response = await probe(serve(routeInput()));
    const text = [...[...response.headers].flat(), await response.text()].join(
      "\n"
    );
    const env = declaredEnv();
    for (const secret of [
      databaseUrl,
      "synthetic-secret",
      target().databaseEndpoint,
      target().deploymentId,
      target().neonBranchId,
      target().headRef,
      env.WORKSPACE_PREVIEW_WORKER_ORIGIN ?? "",
      env.WORKSPACE_PREVIEW_BRANCH_TAG ?? "",
    ]) {
      expect(secret).not.toBe("");
      expect(text).not.toContain(secret);
    }
  });

  test.each(["tasks-worker", "scheduler-worker"] as const)(
    "refuses a %s environment",
    async (role) => {
      await expectUnavailable(
        await probe(serve(routeInput({ env: declaredEnv(role) })))
      );
    }
  );

  test.each(["tasks-worker", "scheduler-worker"] as const)(
    "verifies as the API even when the input names %s",
    async (role) => {
      const asRole = (env: Record<string, string | undefined>) => ({
        ...routeInput({ env }),
        role,
      });
      await expectUnavailable(await probe(serve(asRole(declaredEnv(role)))));
      await expectProof(await probe(serve(asRole(declaredEnv()))));
    }
  );

  test.each([
    ["commit", { commitSha: "c".repeat(40) }],
    ["deployment", { deploymentId: "dpl_SyntheticOther" }],
    ["Neon branch", { neonBranchId: "br-synthetic-other" }],
    ["database endpoint", { databaseEndpoint: "d".repeat(64) }],
    ["PR", { prNumber: 1879 }],
    ["head ref", { headRef: "feat/1878-other-branch" }],
  ] as const)("refuses an environment for another %s", async (_, overrides) => {
    const other = target(overrides);
    await expectUnavailable(
      await probe(serve(routeInput({ env: declaredEnv("api", other) })), {
        [previewGenerationHeader]: generationOf(),
      })
    );
    await expectUnavailable(
      await probe(serve(routeInput({ env: declaredEnv("api", other) })), {
        [previewGenerationHeader]: generationOf(other),
      })
    );
  });

  test("refuses a malformed target or an unredacted database URL", async () => {
    await expectUnavailable(
      await probe(serve(routeInput({ expected: target({ prNumber: 0 }) })))
    );
    await expectUnavailable(
      await probe(serve({ ...routeInput(), databaseUrl }))
    );
  });

  test("refuses an absent, wrong, padded or repeated generation", async () => {
    const handler = serve(routeInput());
    const generation = generationOf();
    const cases: HeadersInit[] = [
      {},
      { [previewGenerationHeader]: "" },
      { [previewGenerationHeader]: generationOf(target({ prNumber: 1879 })) },
      { [previewGenerationHeader]: generation.toUpperCase() },
      { [previewGenerationHeader]: `${generation}0` },
      [
        [previewGenerationHeader, generation],
        [previewGenerationHeader, generation],
      ],
    ];
    for (const headers of cases) {
      await expectUnavailable(await probe(handler, headers));
    }
  });

  test("serves only GET on the probe path", async () => {
    const handler = serve(routeInput());
    const response = await probe(handler, undefined, { method: "POST" });
    expect(response.status).toBe(404);
    expect(response.headers.get(previewGenerationHeader)).toBeNull();
    const elsewhere = await handler(
      new Request("http://localhost/api/internal/other", {
        headers: { [previewGenerationHeader]: generationOf() },
      })
    );
    expect(elsewhere.status).toBe(404);
    expect(elsewhere.headers.get(previewGenerationHeader)).toBeNull();
  });

  test("keeps its proof when the input changes after it builds", async () => {
    const input = routeInput();
    const handler = serve(input);
    await expectProof(await probe(handler));
    Object.assign(input.env, {
      WORKSPACE_SERVICE_ROLE: "tasks-worker",
      WORKSPACE_PREVIEW_COMMIT_SHA: "c".repeat(40),
    });
    Object.assign(input.expected, { commitSha: "c".repeat(40) });
    await expectProof(await probe(handler), target());
  });

  test("keeps an invalid build refused when the input is corrected", async () => {
    const input = routeInput({ env: declaredEnv("tasks-worker") });
    const handler = serve(input);
    await expectUnavailable(await probe(handler));
    Object.assign(input.env, declaredEnv());
    await expectUnavailable(await probe(handler));
  });

  test("a caller cannot change a served proof", async () => {
    const handler = serve(routeInput());
    const first = await (await probe(handler)).json();
    first.commitSha = "c".repeat(40);
    await expectProof(await probe(handler));
  });
});

/** A synthetic RPC handler that records each build and each dispatch. */
const syntheticRpc = (
  method: Parameters<typeof HttpRouter.add>[0] = "POST"
) => {
  const builds: string[] = [];
  const dispatches: string[] = [];
  const apiRoutes = (path: typeof previewRpcPath) => {
    builds.push(path);
    return HttpRouter.add(method, path, (request) =>
      Effect.sync(() => {
        dispatches.push(request.method);
        return HttpServerResponse.text("synthetic rpc reply", {
          headers: {
            "cache-control": "public, max-age=600",
            [backendRevisionHeader]: "b".repeat(40),
            [cloudRunRevisionHeader]: "synthetic-other-revision",
            [previewGenerationHeader]: "synthetic-other-generation",
          },
        });
      })
    );
  };
  return { apiRoutes, builds, dispatches };
};

const serveApi = <Input>(
  input: Input,
  rpc: ReturnType<typeof syntheticRpc> = syntheticRpc()
) => {
  const route: ReturnType<typeof previewApiRoutes<never, never>> =
    Reflect.apply(previewApiRoutes, undefined, [input, rpc.apiRoutes]);
  const { handler, dispose } = HttpRouter.toWebHandler(route, {
    disableLogger: true,
  });
  disposers.push(dispose);
  return handler;
};

const call = (
  handler: (request: Request) => Promise<Response>,
  headers: HeadersInit = { [previewGenerationHeader]: generationOf() },
  init: RequestInit = {}
) =>
  handler(
    new Request(`http://localhost${previewRpcPath}`, {
      method: "POST",
      body: "{}",
      headers,
      ...init,
    })
  );

const expectRpcReply = async (response: Response, expected = target()) => {
  const body = declaredBody(expected);
  expect(response.status).toBe(200);
  expect(response.headers.get("cache-control")).toBe("private, no-store");
  expect(response.headers.get(backendRevisionHeader)).toBe(body.commitSha);
  expect(response.headers.get(cloudRunRevisionHeader)).toBe(
    body.cloudRunRevision
  );
  expect(response.headers.get(previewGenerationHeader)).toBe(body.generation);
  expect(await response.text()).toBe("synthetic rpc reply");
};

describe("previewApiRoutes", () => {
  test("dispatches a POST that names the generation and stamps the proof over the reply's headers", async () => {
    const rpc = syntheticRpc();
    const handler = serveApi(routeInput(), rpc);
    await expectRpcReply(await call(handler));
    await expectRpcReply(await call(handler));
    expect(rpc.builds).toEqual([previewRpcPath]);
    expect(rpc.dispatches).toEqual(["POST", "POST"]);
  });

  test("answers the probe from the same proof", async () => {
    const handler = serveApi(routeInput());
    await expectProof(await probe(handler));
    await expectUnavailable(
      await probe(handler, undefined, { method: "HEAD" })
    );
  });

  test("refuses an absent, wrong, padded or repeated generation without dispatch", async () => {
    const rpc = syntheticRpc();
    const handler = serveApi(routeInput(), rpc);
    const generation = generationOf();
    const cases: HeadersInit[] = [
      {},
      { [previewGenerationHeader]: "" },
      { [previewGenerationHeader]: generationOf(target({ prNumber: 1879 })) },
      { [previewGenerationHeader]: generation.toUpperCase() },
      { [previewGenerationHeader]: `${generation}0` },
      [
        [previewGenerationHeader, generation],
        [previewGenerationHeader, generation],
      ],
    ];
    for (const headers of cases) {
      await expectUnavailable(await call(handler, headers));
    }
    expect(rpc.dispatches).toEqual([]);
  });

  test.each([
    ["tasks-worker", () => routeInput({ env: declaredEnv("tasks-worker") })],
    [
      "another commit",
      () =>
        routeInput({
          env: declaredEnv("api", target({ commitSha: "c".repeat(40) })),
        }),
    ],
    [
      "a malformed target",
      () => routeInput({ expected: target({ prNumber: 0 }) }),
    ],
    ["an unredacted database URL", () => ({ ...routeInput(), databaseUrl })],
  ] as const)(
    "never builds the RPC routes for %s and refuses both endpoints",
    async (_, input) => {
      const rpc = syntheticRpc();
      const handler = serveApi(input(), rpc);
      await expectUnavailable(await call(handler));
      await expectUnavailable(await probe(handler));
      expect(rpc.builds).toEqual([]);
      expect(rpc.dispatches).toEqual([]);
    }
  );

  test("keeps an invalid build refused when the input is corrected", async () => {
    const rpc = syntheticRpc();
    const input = routeInput({ env: declaredEnv("tasks-worker") });
    const handler = serveApi(input, rpc);
    Object.assign(input.env, declaredEnv());
    await expectUnavailable(await call(handler));
    await expectUnavailable(await probe(handler));
    expect(rpc.builds).toEqual([]);
  });

  test("keeps its proof when the input changes after it builds", async () => {
    const input = routeInput();
    const handler = serveApi(input);
    Object.assign(input.env, { WORKSPACE_PREVIEW_COMMIT_SHA: "c".repeat(40) });
    Object.assign(input.expected, { commitSha: "c".repeat(40) });
    await expectRpcReply(await call(handler), target());
    await expectProof(await probe(handler), target());
  });

  test.each(["GET", "HEAD", "PUT", "PATCH", "DELETE", "OPTIONS"])(
    "refuses %s on the RPC path without dispatch",
    async (method) => {
      const rpc = syntheticRpc("*");
      const handler = serveApi(routeInput(), rpc);
      const response = await handler(
        new Request(`http://localhost${previewRpcPath}`, {
          method,
          headers: { [previewGenerationHeader]: generationOf() },
        })
      );
      await expectUnavailable(response);
      expect(rpc.dispatches).toEqual([]);
    }
  );

  test("does not dispatch a matching generation on a different RPC URL", async () => {
    const rpc = syntheticRpc();
    const handler = serveApi(routeInput(), rpc);
    await expectUnavailable(
      await handler(
        new Request(`http://localhost${previewRpcPath}?other`, {
          method: "POST",
          headers: { [previewGenerationHeader]: generationOf() },
        })
      )
    );
    expect(rpc.dispatches).toEqual([]);
  });

  test("serves the RPC path for POST only and nothing elsewhere", async () => {
    const handler = serveApi(routeInput());
    for (const response of [
      await probe(handler, undefined, { method: "POST" }),
      await call(handler, undefined, { method: "GET", body: null }),
      await handler(
        new Request("http://localhost/rpc", {
          method: "POST",
          headers: { [previewGenerationHeader]: generationOf() },
        })
      ),
    ]) {
      expect(response.status).toBe(404);
      expect(response.headers.get(previewGenerationHeader)).toBeNull();
    }
  });
});

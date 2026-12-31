import "@/shared/testing/workspace-test-env";

import {
  afterAll,
  afterEach,
  beforeAll,
  beforeEach,
  expect,
  mock,
  spyOn,
  test,
} from "bun:test";
import { CallerContextLive } from "@deskohub/workspace-backend";
import {
  backendRevisionHeader,
  cloudRunRevisionHeader,
  PreviewRuntimeBinding,
  previewBackendBranchTag,
  previewDatabaseEndpoint,
  previewGenerationHeader,
  previewRuntimeGeneration,
  previewServiceOrigin,
  taggedCloudRunOrigin,
} from "@deskohub/workspace-cloud-run/preview-generation";
import { previewProofIdentity } from "@deskohub/workspace-cloud-run/preview-proof-target";
import {
  EmailPreferencesRpcs,
  MarketingManagementAccessToken,
  WorkspaceRpcSerialization,
} from "@deskohub/workspace-rpc";
import { ConfigProvider, Effect, Layer } from "effect";
import { HttpRouter, HttpServer } from "effect/http";
import { RpcServer } from "effect/rpc";

import {
  generationOf,
  originOf,
} from "@/shared/rpc/preview-cache-receiver.test-utils";
import { withPreviewFrontendSession } from "@/shared/rpc/preview-frontend-request.server";
import { openScopedSession } from "@/shared/rpc/preview-frontend-request.test-utils";
import {
  frontendWorld,
  own,
} from "@/shared/rpc/preview-frontend-session.test-utils";
import * as previewRouting from "@/shared/rpc/workspace-backend-preview.server";
import {
  accountBackend,
  adminApiBackend,
  administrationBackend,
  agentToolsBackend,
  authBackend,
  avatarBackend,
  capabilitiesBackend,
  checkoutBackend,
  contactBackend,
  customerApiBackend,
  emailPreferencesBackend,
  galleryBackend,
  legalBackend,
  mobileBackend,
  passesBackend,
  postOrderInvoiceBackend,
  protectedReservationReadsBackend,
  referralsBackend,
  reservationInviteesBackend,
  reservationReadsBackend,
  webMcpBackend,
} from "@/shared/rpc/workspace-backend-preview.server";

const previewApiOrigin = previewServiceOrigin("api");
const retiredApiOrigin = previewApiOrigin.replace(
  "workspace-api-pilot",
  "workspace-api-preview"
);
const googleProject = "example-sandbox";
const branch = "feature/preview-generation";
const branchTag = previewBackendBranchTag(branch);
const taggedOrigin = taggedCloudRunOrigin(previewApiOrigin, branchTag);
const databaseUrl =
  "postgresql://synthetic:synthetic@ep-preview-pooler.eu-central-1.aws.neon.tech/workspace";
const commitSha = "a".repeat(40);
const deploymentId = "dpl_synthetic";
const binding = PreviewRuntimeBinding.make({
  commitSha,
  deploymentId,
  branchTag,
  databaseEndpoint: previewDatabaseEndpoint(databaseUrl) ?? "",
});
const generation = previewRuntimeGeneration(binding);
const staleGeneration = previewRuntimeGeneration({
  ...binding,
  deploymentId: "dpl_previousPreview",
});
const workerTag = "g-0123456789abcdef";
const cloudRunRevision = `workspace-api-pilot-${workerTag}`;
const retiredRevision = `workspace-api-preview-${workerTag}`;
const proofHeaders = {
  [backendRevisionHeader]: commitSha,
  [cloudRunRevisionHeader]: cloudRunRevision,
  [previewGenerationHeader]: generation,
};
const testBypass = "synthetic-preview-bypass";
const signedToken = `${Buffer.from(JSON.stringify(["send-synthetic", "customer-synthetic"])).toString("base64url")}.${"s".repeat(43)}`;
const managementToken = MarketingManagementAccessToken.make("A".repeat(43));
const subjectToken = "synthetic-vercel-identity";
const idToken = `e30.${Buffer.from(JSON.stringify({ exp: Math.floor(Date.now() / 1000) + 3600 })).toString("base64url")}.c2ln`;

mock.module("@vercel/oidc", () => ({
  getVercelOidcToken: async () => subjectToken,
}));

// Effect caches the process environment on first use. Supply each probe's
// routing settings explicitly while keeping the real transport selection.
const selectTransport = previewRouting.previewTransport;
let probeSettings: Record<string, string | undefined> | undefined;
let transportReads = 0;
mock.module("@/shared/rpc/workspace-backend-preview.server", () => ({
  ...previewRouting,
  previewTransport: Effect.suspend(() => {
    transportReads += 1;
    return probeSettings === undefined
      ? selectTransport
      : Effect.provideService(
          selectTransport,
          ConfigProvider.ConfigProvider,
          ConfigProvider.fromUnknown(probeSettings)
        );
  }),
}));

const { GET, POST } = await import("../../email-campaigns/unsubscribe/route");
const { GET: probe } = await import("./route");

let withdrawals = 0;
let requests: Request[] = [];
let unexpectedResponse: Response | undefined;
let proofResponse: (request: Request) => Response = () =>
  Response.json(
    {
      commitSha,
      cloudRunRevision,
      generation,
      workerTag,
      ignored: "untrusted",
    },
    { headers: { ...proofHeaders, "x-upstream-only": "synthetic" } }
  );
let rpcProofHeaders: HeadersInit = proofHeaders;
let lastMintRequest: unknown;
let mintRequests = 0;

const rpcServer = HttpRouter.toWebHandler(
  RpcServer.layerHttp({
    group: EmailPreferencesRpcs,
    path: "/rpc/preview",
    protocol: "http",
    disableFatalDefects: true,
  }).pipe(
    Layer.provide(
      Layer.mergeAll(
        WorkspaceRpcSerialization,
        EmailPreferencesRpcs.toLayer(
          EmailPreferencesRpcs.of({
            "EmailPreferences.openPreferences": () =>
              Effect.succeed({ accessToken: managementToken }),
            "EmailPreferences.unsubscribeOneClick": () =>
              Effect.sync(() => {
                withdrawals += 1;
                return "withdrawn";
              }),
          })
        ),
        CallerContextLive,
        HttpServer.layerServices
      )
    )
  ),
  { disableLogger: true }
);

const originalFetch = globalThis.fetch;

const previewEnv = {
  VERCEL_ENV: "preview",
  WORKSPACE_DEPLOYMENT_STAGE: "preview",
  WORKSPACE_RUNTIME_HOST: "vercel",
  VERCEL_URL: "workspace-immutable-preview.vercel.app",
  WORKSPACE_API_ORIGIN: previewApiOrigin,
  WORKSPACE_GCP_PROJECT_NUMBER: "123456789",
  WORKSPACE_WIF_POOL: "workspace-vercel",
  WORKSPACE_WIF_PROVIDER: "vercel",
  WORKSPACE_FRONTEND_SERVICE_ACCOUNT: `workspace-frontend@${googleProject}.iam.gserviceaccount.com`,
  VERCEL_GIT_COMMIT_SHA: commitSha,
  VERCEL_DEPLOYMENT_ID: deploymentId,
  VERCEL_GIT_COMMIT_REF: branch,
  DATABASE_URL: databaseUrl,
  VERCEL_AUTOMATION_BYPASS_SECRET: testBypass,
};
const originalEnv = new Map<string, string | undefined>();

beforeAll(() => {
  for (const [name, value] of Object.entries(previewEnv)) {
    originalEnv.set(name, process.env[name]);
    process.env[name] = value;
  }
  globalThis.fetch = Object.assign(
    async (input: RequestInfo | URL, init?: RequestInit) => {
      const request = new Request(input, init);
      const url = new URL(request.url);
      switch (url.origin) {
        case "https://sts.googleapis.com":
          return Response.json({
            access_token: "synthetic-federated-token",
            expires_in: 3600,
            token_type: "Bearer",
          });
        case "https://iamcredentials.googleapis.com": {
          lastMintRequest = await request.json();
          mintRequests += 1;
          return Response.json({ token: idToken });
        }
        case taggedOrigin: {
          requests.push(request.clone());
          if (url.pathname === "/api/internal/backend-preview") {
            return proofResponse(request);
          }
          if (unexpectedResponse) {
            return unexpectedResponse;
          }
          const response = await rpcServer.handler(request);
          const headers = new Headers(response.headers);
          for (const [name, value] of new Headers(rpcProofHeaders)) {
            headers.set(name, value);
          }
          return new Response(response.body, {
            status: response.status,
            headers,
          });
        }
        default:
          throw new Error(`Unexpected HTTP origin ${url.origin}`);
      }
    },
    { preconnect: originalFetch.preconnect }
  );
});

afterAll(async () => {
  globalThis.fetch = originalFetch;
  for (const [name, value] of originalEnv) {
    if (value === undefined) {
      delete process.env[name];
    } else {
      process.env[name] = value;
    }
  }
  await rpcServer.dispose();
});

const unsubscribeRequest = (token: string, init?: RequestInit) =>
  new Request(
    `https://workspace.deskohub.test/api/email-campaigns/unsubscribe?token=${encodeURIComponent(token)}`,
    init
  );

const probeRequest = (headers?: HeadersInit, search = "") =>
  new Request(
    `https://workspace.deskohub.test/api/internal/backend-preview${search}`,
    headers === undefined ? undefined : { headers }
  );

const authorizedHeaders = { "x-vercel-protection-bypass": testBypass };

beforeEach(() => {
  requests = [];
  rpcProofHeaders = proofHeaders;
});

afterEach(() => {
  unexpectedResponse = undefined;
});

test("routes GET and POST to the tagged revision and relays the verified SHA", async () => {
  const getResponse = await GET(
    unsubscribeRequest(signedToken, {
      headers: { [previewGenerationHeader]: "user-supplied" },
    })
  );
  const postResponse = await POST(
    unsubscribeRequest(signedToken, { method: "POST" })
  );

  expect(getResponse.status).toBe(303);
  expect(postResponse.status).toBe(200);
  expect(lastMintRequest).toMatchObject({ audience: previewApiOrigin });
  expect(requests).toHaveLength(2);
  for (const request of requests) {
    expect(request.url).toBe(`${taggedOrigin}/rpc/preview`);
    expect(request.headers.get(previewGenerationHeader)).toBe(generation);
  }
  for (const response of [getResponse, postResponse]) {
    expect(response.headers.get(backendRevisionHeader)).toBe(commitSha);
    expect(response.headers.has(previewGenerationHeader)).toBeFalse();
    expect(response.headers.has(cloudRunRevisionHeader)).toBeFalse();
  }
});

test.each([
  ["missing", {}],
  [
    "stale generation",
    { ...proofHeaders, [previewGenerationHeader]: staleGeneration },
  ],
  ["wrong SHA", { ...proofHeaders, [backendRevisionHeader]: "b".repeat(40) }],
] satisfies [string, HeadersInit][])(
  "returns 503 and omits revision proof for %s RPC headers",
  async (_label, headers) => {
    rpcProofHeaders = headers;
    const response = await GET(unsubscribeRequest(signedToken));

    expect(response.status).toBe(503);
    expect(response.headers.has("location")).toBeFalse();
    expect(response.headers.has(backendRevisionHeader)).toBeFalse();
    expect(requests).toHaveLength(1);
  }
);

test("returns 503 when one-click RPC is unavailable", async () => {
  unexpectedResponse = new Response(null, { status: 503 });
  const numberOfWithdrawals = withdrawals;
  const response = await POST(
    unsubscribeRequest(signedToken, { method: "POST" })
  );

  expect(response.status).toBe(503);
  expect(response.headers.has(backendRevisionHeader)).toBeFalse();
  expect(withdrawals).toBe(numberOfWithdrawals);
  expect(requests).toHaveLength(1);
});

test.each([
  { WORKSPACE_DEPLOYMENT_STAGE: "production" },
  { WORKSPACE_RUNTIME_HOST: "container" },
  { WORKSPACE_API_ORIGIN: "https://workspace-api-production-example.run.app" },
  { WORKSPACE_API_ORIGIN: "http://127.0.0.1:8080" },
  { WORKSPACE_API_ORIGIN: retiredApiOrigin },
  { WORKSPACE_API_ORIGIN: " " },
  { WORKSPACE_API_ORIGIN: "", WORKSPACE_EMAIL_PREFERENCES_TRANSPORT: "rpc" },
  { DATABASE_URL: "postgres://localhost/workspace" },
])("rejects opt-in when the runtime cannot be bound", async (overrides) => {
  const provider = ConfigProvider.fromUnknown({ ...previewEnv, ...overrides });
  const backend = Effect.provideService(
    emailPreferencesBackend,
    ConfigProvider.ConfigProvider,
    provider
  );

  await expect(Effect.runPromise(backend)).rejects.toMatchObject({
    _tag: "PreviewBackendUnavailable",
  });
});

test("a configured preview binds every RPC adapter to the same generation despite stale local overrides", async () => {
  const backends = await Effect.all({
    accountBackend,
    adminApiBackend,
    administrationBackend,
    agentToolsBackend,
    authBackend,
    avatarBackend,
    capabilitiesBackend,
    checkoutBackend,
    contactBackend,
    customerApiBackend,
    emailPreferencesBackend,
    galleryBackend,
    legalBackend,
    mobileBackend,
    passesBackend,
    postOrderInvoiceBackend,
    protectedReservationReadsBackend,
    referralsBackend,
    reservationInviteesBackend,
    reservationReadsBackend,
    webMcpBackend,
  }).pipe(
    Effect.provideService(
      ConfigProvider.ConfigProvider,
      ConfigProvider.fromUnknown({
        ...previewEnv,
        WORKSPACE_CHECKOUT_TRANSPORT: "local",
        WORKSPACE_AUTH_TRANSPORT: "local",
      })
    ),
    Effect.runPromise
  );
  for (const backend of Object.values(backends)) {
    expect(backend.transport).toBe("preview-rpc");
    expect(backend.preview).toEqual({ commitSha, branchTag, generation });
  }
  expect(backends.authBackend.publicOrigin).toBe(
    `https://${previewEnv.VERCEL_URL}`
  );
});

test("keeps an unconfigured preview local during migration", async () => {
  const provider = ConfigProvider.fromUnknown({
    VERCEL_ENV: "preview",
    WORKSPACE_DEPLOYMENT_STAGE: "preview",
  });
  const transport = Effect.provideService(
    emailPreferencesBackend,
    ConfigProvider.ConfigProvider,
    provider
  );

  expect((await Effect.runPromise(transport)).transport).toBe("local");
});

test("requires the configured bypass secret in the preview header", async () => {
  const unauthorized = [
    probeRequest(undefined, `?x-vercel-protection-bypass=${testBypass}`),
    probeRequest({ "x-vercel-protection-bypass": "wrong-secret" }),
  ];
  for (const request of unauthorized) {
    const response = await probe(request);
    expect(response.status).toBe(404);
    expect(response.headers.get("cache-control")).toBe("no-store");
  }
  expect(requests).toHaveLength(0);
});

test.each([
  { origin: undefined, status: 404 },
  { origin: previewServiceOrigin("tasks-worker"), status: 503 },
  { origin: retiredApiOrigin, status: 503 },
])(
  "protected probe returns $status without contacting an unbound or incorrect API",
  async ({ origin, status }) => {
    const priorMints = mintRequests;
    try {
      probeSettings = { ...previewEnv, WORKSPACE_API_ORIGIN: origin };
      const response = await probe(probeRequest(authorizedHeaders));
      expect(response.status).toBe(status);
      expect(response.headers.get("cache-control")).toBe("no-store");
      expect(await response.text()).toBe("");
      expect(mintRequests).toBe(priorMints);
      expect(requests).toHaveLength(0);
    } finally {
      probeSettings = undefined;
    }
  }
);

test("returns only matching proof and headers from the protected probe", async () => {
  const response = await probe(probeRequest(authorizedHeaders));

  expect(response.status).toBe(200);
  expect(response.headers.get("cache-control")).toBe("no-store");
  expect(response.headers.has("x-upstream-only")).toBeFalse();
  for (const [header, value] of Object.entries(proofHeaders)) {
    expect(response.headers.get(header)).toBe(value);
  }
  expect(await response.json()).toEqual({
    commitSha,
    cloudRunRevision,
    generation,
    workerTag,
  });
  expect(requests).toHaveLength(1);
  const [request] = requests;
  if (!request) throw new Error("Missing probe request");
  expect(request.url).toBe(`${taggedOrigin}/api/internal/backend-preview`);
  expect(request.cache).toBe("no-store");
  expect(request.redirect).toBe("manual");
  expect(request.headers.get("authorization")).toBe(`Bearer ${idToken}`);
  expect(request.headers.get(previewGenerationHeader)).toBe(generation);
  expect(request.headers.has("x-vercel-protection-bypass")).toBeFalse();
});

test("evicts a rejected Google token so the next probe can recover", async () => {
  expect((await probe(probeRequest(authorizedHeaders))).status).toBe(200);
  const matchingProof = proofResponse;
  const cachedMintCount = mintRequests;
  proofResponse = () => new Response(null, { status: 401 });
  const warnings = spyOn(console, "warn").mockImplementation(() => undefined);
  try {
    expect((await probe(probeRequest(authorizedHeaders))).status).toBe(503);
    expect(mintRequests).toBe(cachedMintCount);
    const diagnostic = warnings.mock.calls
      .flat()
      .map(String)
      .find((line) => line.includes("Workspace preview backend unavailable"));
    expect(diagnostic?.replaceAll('\\"', '"')).toContain(
      '"reason":"http-status","status":401'
    );
  } finally {
    warnings.mockRestore();
    proofResponse = matchingProof;
  }

  expect((await probe(probeRequest(authorizedHeaders))).status).toBe(200);
  expect(mintRequests).toBe(cachedMintCount + 1);
  expect(requests).toHaveLength(3);
});

test("returns 503 and aborts an upstream response whose body stalls", async () => {
  const matchingProof = proofResponse;
  let aborted = false;
  proofResponse = ({ signal }) =>
    new Response(
      new ReadableStream({
        start(controller) {
          signal.addEventListener(
            "abort",
            () => {
              aborted = true;
              controller.error(signal.reason);
            },
            { once: true }
          );
        },
      }),
      { headers: proofHeaders }
    );
  try {
    const response = await probe(probeRequest(authorizedHeaders));
    expect(response.status).toBe(503);
    expect(response.headers.get("cache-control")).toBe("no-store");
    expect(aborted).toBeTrue();
  } finally {
    proofResponse = matchingProof;
  }
}, 8000);

test.each([
  [
    "missing headers",
    () => Response.json({ commitSha, cloudRunRevision, generation, workerTag }),
  ],
  [
    "stale proof",
    () =>
      Response.json(
        { commitSha, cloudRunRevision, generation: staleGeneration, workerTag },
        { headers: proofHeaders }
      ),
  ],
  [
    "unbound worker tag",
    () =>
      Response.json(
        {
          commitSha,
          cloudRunRevision,
          generation,
          workerTag: "g-fedcba9876543210",
        },
        { headers: proofHeaders }
      ),
  ],
  [
    "revision header mismatch",
    () =>
      Response.json(
        { commitSha, cloudRunRevision, generation, workerTag },
        { headers: { ...proofHeaders, [cloudRunRevisionHeader]: "stale" } }
      ),
  ],
  [
    "retired preview API revision",
    () =>
      Response.json(
        {
          commitSha,
          cloudRunRevision: retiredRevision,
          generation,
          workerTag,
        },
        {
          headers: {
            ...proofHeaders,
            [cloudRunRevisionHeader]: retiredRevision,
          },
        }
      ),
  ],
  [
    "redirect",
    () =>
      Response.redirect(
        "https://redirect.example/api/internal/backend-preview"
      ),
  ],
] satisfies [string, () => Response][])(
  "returns an empty, no-store 503 for %s",
  async (_label, responseForCase) => {
    const matchingProof = proofResponse;
    proofResponse = responseForCase;
    try {
      const response = await probe(probeRequest(authorizedHeaders));

      expect(response.status).toBe(503);
      expect(response.headers.get("cache-control")).toBe("no-store");
      expect(response.headers.has(backendRevisionHeader)).toBeFalse();
      expect(await response.text()).toBe("");
      expect(requests).toHaveLength(1);
    } finally {
      proofResponse = matchingProof;
    }
  }
);

test("delegates authorized scoped probe to the active preview session without pilot config or ambient fetch", async () => {
  const world = frontendWorld(own);
  const { session, close } = await openScopedSession(world);
  const priorMints = mintRequests;
  const priorTransportReads = transportReads;
  const scopedOrigin = originOf(own);
  const scopedRequest = new Request(
    `${scopedOrigin}/api/internal/backend-preview`,
    { headers: authorizedHeaders }
  );
  try {
    // Even with pilot transport disabled in config, the active scope delegates directly.
    probeSettings = { ...previewEnv, WORKSPACE_API_ORIGIN: undefined };
    const response = await withPreviewFrontendSession(
      session,
      scopedRequest,
      () => probe(scopedRequest)
    );

    const expectedProof = previewProofIdentity(own);
    if (!expectedProof) throw new Error("Missing expected synthetic proof");
    const expectedWorkerTag = expectedProof.desired.version.revision_tag;
    const expectedRevision = `${expectedProof.desired.resources.services.api}-${expectedWorkerTag}`;
    expect(response.status).toBe(200);
    expect(response.headers.get("cache-control")).toBe("private, no-store");
    expect(response.headers.get(backendRevisionHeader)).toBe(own.commitSha);
    expect(response.headers.get(cloudRunRevisionHeader)).toBe(expectedRevision);
    expect(response.headers.get(previewGenerationHeader)).toBe(
      generationOf(own)
    );
    const body = await response.json();
    expect(body).toEqual({
      commitSha: own.commitSha,
      cloudRunRevision: expectedRevision,
      generation: generationOf(own),
      workerTag: expectedWorkerTag,
    });
    expect(body).not.toMatchObject({ cloudRunRevision });
    expect(world.envelopes).toHaveLength(1);
    expect(world.envelopes[0]).toMatchObject({
      method: "GET",
      bound: true,
      privateRequest: true,
      authorized: true,
    });
    expect(transportReads).toBe(priorTransportReads);
    expect(mintRequests).toBe(priorMints);
    expect(requests).toHaveLength(0);
  } finally {
    probeSettings = undefined;
    await close();
    await world.dispose();
  }
});

test("requires bypass authorization before active-session handling in a scoped probe", async () => {
  const world = frontendWorld(own);
  const { session, close } = await openScopedSession(world);
  const priorMints = mintRequests;
  const priorTransportReads = transportReads;
  const scopedOrigin = originOf(own);
  const unauthorizedRequests = [
    new Request(`${scopedOrigin}/api/internal/backend-preview`),
    new Request(`${scopedOrigin}/api/internal/backend-preview`, {
      headers: { "x-vercel-protection-bypass": "wrong-secret" },
    }),
    new Request(
      `${scopedOrigin}/api/internal/backend-preview?x-vercel-protection-bypass=${testBypass}`
    ),
  ];
  try {
    for (const request of unauthorizedRequests) {
      const response = await withPreviewFrontendSession(session, request, () =>
        probe(request)
      );
      expect(response.status).toBe(404);
      expect(response.headers.get("cache-control")).toBe("no-store");
      expect(await response.text()).toBe("");
    }
    expect(world.stages).toEqual([]);
    expect(world.envelopes).toEqual([]);
    expect(transportReads).toBe(priorTransportReads);
    expect(mintRequests).toBe(priorMints);
    expect(requests).toHaveLength(0);
  } finally {
    await close();
    await world.dispose();
  }
});

test("fails closed with 503 and never falls back to pilot when a scoped probe is denied or the scope closes", async () => {
  const world = frontendWorld(own);
  const { session, close } = await openScopedSession(world);
  const priorMints = mintRequests;
  const priorTransportReads = transportReads;
  const scopedOrigin = originOf(own);
  const validRequest = () =>
    new Request(`${scopedOrigin}/api/internal/backend-preview`, {
      headers: authorizedHeaders,
    });

  try {
    // Unexpected query string is refused by the session probe without fallback.
    const extraQuery = new Request(
      `${scopedOrigin}/api/internal/backend-preview?extra=1`,
      { headers: authorizedHeaders }
    );
    const badQueryResponse = await withPreviewFrontendSession(
      session,
      extraQuery,
      () => probe(extraQuery)
    );
    expect(badQueryResponse.status).toBe(503);
    expect(badQueryResponse.headers.get("cache-control")).toBe(
      "private, no-store"
    );
    expect(await badQueryResponse.text()).toBe("");
    expect(world.envelopes).toHaveLength(0);

    // Scoped API rejection returns 503 without falling back to pilot.
    const originalAnswer = world.provider.answer;
    world.provider.answer = async () => new Response(null, { status: 401 });
    try {
      const deniedReq = validRequest();
      const deniedResponse = await withPreviewFrontendSession(
        session,
        deniedReq,
        () => probe(deniedReq)
      );
      expect(deniedResponse.status).toBe(503);
      expect(deniedResponse.headers.get("cache-control")).toBe(
        "private, no-store"
      );
      expect(await deniedResponse.text()).toBe("");
    } finally {
      world.provider.answer = originalAnswer;
    }

    // Escaped async callback after scope exit fails closed without calling session.probe or pilot.
    const stagesBeforeEscape = world.stages.length;
    let releaseEscape: (() => void) | undefined;
    const gate = new Promise<void>((resolve) => {
      releaseEscape = resolve;
    });
    let escapedProbe: Promise<Response> | undefined;
    let escapedUnauthorized: Promise<Response> | undefined;
    await withPreviewFrontendSession(session, validRequest(), async () => {
      escapedProbe = gate.then(() => probe(validRequest()));
      escapedUnauthorized = gate.then(() =>
        probe(new Request(`${scopedOrigin}/api/internal/backend-preview`))
      );
    });
    releaseEscape?.();
    if (!escapedProbe || !escapedUnauthorized) {
      throw new Error("Expected escaped callbacks");
    }
    const escapedResponse = await escapedProbe;
    expect(escapedResponse.status).toBe(503);
    expect(escapedResponse.headers.get("cache-control")).toBe(
      "private, no-store"
    );
    expect(await escapedResponse.text()).toBe("");
    expect(world.stages).toHaveLength(stagesBeforeEscape);

    // Missing authorization still returns 404 even on a closed scope.
    const escapedUnauthorizedResponse = await escapedUnauthorized;
    expect(escapedUnauthorizedResponse.status).toBe(404);
    expect(escapedUnauthorizedResponse.headers.get("cache-control")).toBe(
      "no-store"
    );

    // Mid-request session close fails closed without falling back to pilot.
    const midCloseReq = validRequest();
    const midCloseResponse = await withPreviewFrontendSession(
      session,
      midCloseReq,
      async () => {
        await close();
        return probe(midCloseReq);
      }
    );
    expect(midCloseResponse.status).toBe(503);
    expect(midCloseResponse.headers.get("cache-control")).toBe(
      "private, no-store"
    );
    expect(await midCloseResponse.text()).toBe("");
    expect(world.stages).toHaveLength(stagesBeforeEscape);

    expect(transportReads).toBe(priorTransportReads);
    expect(mintRequests).toBe(priorMints);
    expect(requests).toHaveLength(0);
  } finally {
    await close();
    await world.dispose();
  }
});

test("preserves interrupt-on-disconnect cancellation for a scoped probe", async () => {
  const started = Promise.withResolvers<void>();
  const exchange = Promise.withResolvers<Response>();
  const world = frontendWorld(own, () =>
    Effect.promise(() => {
      started.resolve();
      return exchange.promise;
    })
  );
  const { session, close } = await openScopedSession(world);
  const controller = new AbortController();
  const scopedRequest = new Request(
    `${originOf(own)}/api/internal/backend-preview`,
    { headers: authorizedHeaders, signal: controller.signal }
  );
  try {
    const pending = withPreviewFrontendSession(session, scopedRequest, () =>
      probe(scopedRequest)
    );
    await started.promise;
    controller.abort();
    await expect(pending).rejects.toThrow();
    expect(world.stages).toEqual(["subject", "exchange"]);
    expect(requests).toHaveLength(0);
  } finally {
    exchange.resolve(new Response(null, { status: 503 }));
    await close();
    await world.dispose();
  }
});

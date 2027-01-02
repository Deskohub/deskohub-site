import { afterAll, beforeAll, expect, mock, test } from "bun:test";
import {
  backendRevisionHeader,
  cloudRunRevisionHeader,
  previewBackendBranchTag,
  previewFrontendOrigin,
  previewGenerationHeader,
  previewProbePath,
  previewRpcPath,
} from "@deskohub/workspace-cloud-run/preview-generation";
import { verifyPreviewProbeResponse } from "@deskohub/workspace-cloud-run/preview-probe-response";
import { previewProofIdentity } from "@deskohub/workspace-cloud-run/preview-proof-target";
import {
  customerApiClientHeader,
  customerApiPathPrefix,
} from "@deskohub/workspace-customer-api";
import { ConfigProvider, Effect, Exit } from "effect";
import { GET as mockCheckout } from "@/app/api/checkout/mock-payment/route";
import { GET as probeRoute } from "@/app/api/internal/backend-preview/route";
import { POST as cacheInvalidationRoute } from "@/app/api/internal/cache-invalidations/route";
import { POST as mockCallback } from "@/app/api/preview-payments/mock-payment/route";
import {
  POST as nexiCallback,
  GET as nexiRead,
} from "@/app/api/preview-payments/nexi/route";
import {
  checkoutPaymentProviderMode,
  paymentProviderSettings,
} from "@/features/checkout/backend/payment/payment-provider-selection";
import { runWorkspaceEffect } from "@/shared/backend/workspace-effect";
import { routeBetterAuth } from "./better-auth-gateway.server";
import { routeCustomerApi } from "./customer-api-gateway.server";
import {
  generationOf,
  originOf,
  workerEmailOf,
} from "./preview-cache-receiver.test-utils";
import { installedPair } from "./preview-frontend-application.test-utils";
import { bootWorld, recordsFor } from "./preview-frontend-bootstrap.test-utils";
import { withPreviewFrontendSession } from "./preview-frontend-request.server";
import {
  conflictingAmbientConfig,
  makeGate,
  requestFixtures,
} from "./preview-frontend-request.test-utils";
import type { PreviewFrontendSession } from "./preview-frontend-session";
import { own } from "./preview-frontend-session.test-utils";
import { bindingFor } from "./preview-frontend-startup.test-utils";
import {
  authBackend,
  customerApiBackend,
  previewTransport,
  workspacePreviewBinding,
} from "./workspace-backend-preview.server";

const { publishedApplication } = await import(
  new URL(
    "../../../deskohub-workspace-api/src/preview-application.test-utils.mjs",
    import.meta.url
  ).href
);
const { taskWorker, signTasks } = await import(
  new URL(
    "../../../deskohub-workspace-api/src/preview-task-worker.test-utils.mjs",
    import.meta.url
  ).href
);

const testBypass = "synthetic-internal-routes-bypass";
const originalBypass = process.env.VERCEL_AUTOMATION_BYPASS_SECRET;
const { disposables, openBootSession } = requestFixtures();

beforeAll(() => {
  process.env.VERCEL_AUTOMATION_BYPASS_SECRET = testBypass;
});

afterAll(() => {
  if (originalBypass === undefined) {
    delete process.env.VERCEL_AUTOMATION_BYPASS_SECRET;
  } else {
    process.env.VERCEL_AUTOMATION_BYPASS_SECRET = originalBypass;
  }
});

const customerApiRequest = (origin: string, originHeader = origin) =>
  new Request(
    `${origin}${customerApiPathPrefix}/booking/offerings?locale=en-US`,
    {
      method: "GET",
      headers: {
        [customerApiClientHeader.name]: customerApiClientHeader.value,
        origin: originHeader,
        "sec-fetch-site": "same-origin",
      },
    }
  );

test("keeps customer requests, readiness probes and signed worker callbacks on their own installed PRs", async () => {
  const {
    mock: sandbox,
    before,
    first,
    second,
    firstVersion,
    secondVersion,
    records,
    versions,
  } = await installedPair();
  const one = await publishedApplication(sandbox, first.options, firstVersion);
  const two = await publishedApplication(
    sandbox,
    second.options,
    secondVersion
  );
  disposables.push(
    () => one.dispose(),
    () => two.dispose()
  );

  const oneOrigin = previewFrontendOrigin(one.frontend.env.VERCEL_URL);
  const twoOrigin = previewFrontendOrigin(two.frontend.env.VERCEL_URL);
  if (!oneOrigin || !twoOrigin) {
    throw new Error("Missing installed preview frontend origins");
  }

  const signer = await signTasks();
  const worldOne = bootWorld(
    one.expected,
    records,
    one.expected.deploymentId,
    one.frontend
  );
  worldOne.provider.answer = (request) => one.handler(request);
  const worldTwo = bootWorld(
    two.expected,
    records,
    two.expected.deploymentId,
    two.frontend
  );
  worldTwo.provider.answer = (request) => two.handler(request);

  const protection = (value: string) =>
    ConfigProvider.layer(
      ConfigProvider.fromEnvRecord({ VERCEL_AUTOMATION_BYPASS_SECRET: value })
    );
  const firstAccess = crypto.randomUUID();
  const secondAccess = crypto.randomUUID();
  const { session: sessionOne } = await openBootSession(
    worldOne,
    {
      ...worldOne.dependencies,
      googleIdentityKeys: signer.keys,
    },
    protection(firstAccess)
  );
  const { session: sessionTwo } = await openBootSession(
    worldTwo,
    {
      ...worldTwo.dependencies,
      googleIdentityKeys: signer.keys,
    },
    protection(secondAccess)
  );

  const waitForCustomer = makeGate();
  const checkCustomerRoutes = async (
    session: PreviewFrontendSession,
    origin: string,
    otherOrigin: string,
    expected: typeof one.expected,
    world: typeof worldOne
  ) => {
    expect(Object.isFrozen(session)).toBe(true);
    expect(Object.keys(session).sort()).toEqual([
      "probe",
      "receive",
      "withClient",
    ]);
    const local = mock(async () => new Response("local"));
    const authRequest = new Request(new URL("/api/auth/get-session", origin));
    await withPreviewFrontendSession(session, authRequest, async () => {
      const before = world.envelopes.length;
      const sibling = new Request(
        new URL("/api/auth/get-session", otherOrigin)
      );
      expect((await routeBetterAuth(sibling, local)).status).toBe(403);
      expect(world.envelopes).toHaveLength(before);
      expect(local).not.toHaveBeenCalled();
    });
    const request = customerApiRequest(origin);
    const foreignOriginRequest = customerApiRequest(origin, otherOrigin);
    await withPreviewFrontendSession(session, request, async () => {
      const before = await runWorkspaceEffect("test.preview.scope.before")(
        Effect.gen(function* () {
          const transport = yield* previewTransport;
          const customer = yield* customerApiBackend;
          const auth = yield* authBackend;
          const binding = yield* workspacePreviewBinding;
          return { transport, customer, auth, binding };
        }).pipe(Effect.provide(conflictingAmbientConfig))
      );
      await waitForCustomer();
      const ownOriginResponse = await routeCustomerApi(request, local);
      const crossOriginResponse = await routeCustomerApi(
        foreignOriginRequest,
        local
      );
      const after = await runWorkspaceEffect("test.preview.scope.after")(
        authBackend.pipe(Effect.provide(conflictingAmbientConfig))
      );

      // The session check rejects a guest, while the origin check stops
      // the sibling's write before a session is checked.
      expect(ownOriginResponse.status).toBe(401);
      expect(crossOriginResponse.status).toBe(403);
      expect(local).not.toHaveBeenCalled();
      expect(before.transport).toBe("preview-rpc");
      expect(before.customer.transport).toBe("preview-rpc");
      expect(before.auth.transport).toBe("preview-rpc");
      expect(before.auth.publicOrigin).toBe(origin);
      expect(after.publicOrigin).toBe(origin);
      expect(before.binding).toEqual({
        installed: true,
        commitSha: expected.commitSha,
        branchTag: previewBackendBranchTag(expected.headRef),
        generation: generationOf(expected),
      });
      expect(before.customer.preview).toBe(before.binding);
      expect(
        world.envelopes.some((entry) => entry.url.endsWith(previewProbePath))
      ).toBe(true);
      expect(
        world.envelopes.some((entry) => entry.url.endsWith(previewRpcPath))
      ).toBe(true);
      expect(
        world.envelopes.every(
          (entry) => entry.bound && entry.authorized && entry.privateRequest
        )
      ).toBe(true);
    });
  };

  const waitForOverlap = makeGate();
  const runPr = async (
    session: PreviewFrontendSession,
    otherSession: PreviewFrontendSession,
    origin: string,
    otherOrigin: string,
    expected: typeof one.expected,
    world: typeof worldOne,
    sample: typeof first,
    installation: typeof firstVersion
  ) => {
    await checkCustomerRoutes(session, origin, otherOrigin, expected, world);
    const unauthorizedProbe = new Request(`${origin}${previewProbePath}`);
    const unauthorizedResponse = await withPreviewFrontendSession(
      session,
      unauthorizedProbe,
      () => probeRoute(unauthorizedProbe)
    );
    expect(unauthorizedResponse.status).toBe(404);
    expect(unauthorizedResponse.headers.get("cache-control")).toBe("no-store");

    const ownAccess = session === sessionOne ? firstAccess : secondAccess;
    const foreignAccess = session === sessionOne ? secondAccess : firstAccess;
    const stagesBeforeProbe = world.stages.length;
    for (const other of [foreignAccess, testBypass]) {
      const wrong = new Request(`${origin}${previewProbePath}`, {
        headers: { "x-vercel-protection-bypass": other },
      });
      const refused = await withPreviewFrontendSession(session, wrong, () =>
        probeRoute(wrong)
      );
      expect(refused.status).toBe(404);
      expect(refused.headers.get("cache-control")).toBe("no-store");
    }
    expect(world.stages).toHaveLength(stagesBeforeProbe);
    const authorizedProbe = new Request(`${origin}${previewProbePath}`, {
      headers: { "x-vercel-protection-bypass": ownAccess },
    });
    const proofResponse = await withPreviewFrontendSession(
      session,
      authorizedProbe,
      async () => {
        await waitForOverlap();
        return probeRoute(authorizedProbe);
      }
    );
    const expectedProof = previewProofIdentity(expected);
    if (!expectedProof) throw new Error("Missing expected synthetic proof");
    const expectedWorkerTag = expectedProof.desired.version.revision_tag;
    const expectedRevision = `${expectedProof.desired.resources.services.api}-${expectedWorkerTag}`;
    expect(proofResponse.status).toBe(200);
    expect(proofResponse.headers.get("cache-control")).toBe(
      "private, no-store"
    );
    expect(proofResponse.headers.get(backendRevisionHeader)).toBe(
      expected.commitSha
    );
    expect(proofResponse.headers.get(cloudRunRevisionHeader)).toBe(
      expectedRevision
    );
    expect(proofResponse.headers.get(previewGenerationHeader)).toBe(
      generationOf(expected)
    );
    const proof = verifyPreviewProbeResponse(expected, {
      status: proofResponse.status,
      headers: proofResponse.headers,
      body: await proofResponse.json(),
    });
    if (!proof) throw new Error("Missing verified preview response");
    expect(proof).toEqual({
      commitSha: expected.commitSha,
      cloudRunRevision: expectedRevision,
      generation: generationOf(expected),
      workerTag: expectedWorkerTag,
    });

    // Deliver a real signed worker cache invalidation through the real POST route.
    const stagesBeforeCallback = world.stages.slice();
    const worker = await taskWorker(
      sandbox,
      sample.options,
      signer,
      () => ({
        receive: (request: Request) =>
          Effect.promise(() =>
            withPreviewFrontendSession(session, request, () =>
              cacheInvalidationRoute(request)
            )
          ),
      }),
      installation
    );
    try {
      const task = await worker.publish("tasks-worker");
      expect(await worker.deliver(task)).toBe(204);
      expect(world.stages).toEqual(stagesBeforeCallback);
      expect(world.expiry.calls).toEqual([
        "tag:workspace-availability-tables",
        "path:/en-US/faq",
      ]);

      // Replaying this PR's signed callback against the sibling PR's route is refused (wrong audience: 401).
      const crossPrCallback = worker.lastCallback(otherOrigin);
      const crossPrResponse = await withPreviewFrontendSession(
        otherSession,
        crossPrCallback,
        () => cacheInvalidationRoute(crossPrCallback)
      );
      expect(crossPrResponse.status).toBe(401);
      expect(crossPrResponse.headers.get("www-authenticate")).toBe("Bearer");

      // A token minted for the sibling PR's audience by this PR's worker is refused (wrong identity: 403).
      const wrongIdentityToken = await signer.sign({
        email: workerEmailOf(expected),
        audience: otherOrigin,
      });
      const wrongIdentityHeaders = new Headers(crossPrCallback.headers);
      wrongIdentityHeaders.set("authorization", `Bearer ${wrongIdentityToken}`);
      const wrongIdentityRequest = new Request(crossPrCallback.url, {
        method: "POST",
        headers: wrongIdentityHeaders,
        body: await worker.lastCallback().clone().text(),
      });
      const wrongIdentityResponse = await withPreviewFrontendSession(
        otherSession,
        wrongIdentityRequest,
        () => cacheInvalidationRoute(wrongIdentityRequest)
      );
      expect(wrongIdentityResponse.status).toBe(403);

      // Tampering with generation or URL is refused without re-expiring.
      const ownCallback = worker.lastCallback();
      const wrongGenHeaders = new Headers(ownCallback.headers);
      wrongGenHeaders.set(previewGenerationHeader, "tampered-generation");
      const wrongGenRequest = new Request(ownCallback.url, {
        method: "POST",
        headers: wrongGenHeaders,
        body: await ownCallback.clone().text(),
      });
      const wrongGenResponse = await withPreviewFrontendSession(
        session,
        wrongGenRequest,
        () => cacheInvalidationRoute(wrongGenRequest)
      );
      expect(wrongGenResponse.status).toBe(503);

      const wrongUrlRequest = new Request(`${ownCallback.url}?extra=1`, {
        method: "POST",
        headers: ownCallback.headers,
        body: await ownCallback.text(),
      });
      const wrongUrlResponse = await withPreviewFrontendSession(
        session,
        wrongUrlRequest,
        () => cacheInvalidationRoute(wrongUrlRequest)
      );
      expect(wrongUrlResponse.status).toBe(503);
    } finally {
      await worker.dispose();
    }
    return proof;
  };

  const [proofOne, proofTwo] = await Promise.all([
    runPr(
      sessionOne,
      sessionTwo,
      oneOrigin,
      twoOrigin,
      one.expected,
      worldOne,
      first,
      firstVersion
    ),
    runPr(
      sessionTwo,
      sessionOne,
      twoOrigin,
      oneOrigin,
      two.expected,
      worldTwo,
      second,
      secondVersion
    ),
  ]);

  expect(proofOne.generation).not.toBe(proofTwo.generation);
  expect(proofOne.cloudRunRevision).not.toBe(proofTwo.cloudRunRevision);
  expect(worldOne.expiry.calls).toEqual([
    "tag:workspace-availability-tables",
    "path:/en-US/faq",
  ]);
  expect(worldTwo.expiry.calls).toEqual([
    "tag:workspace-availability-tables",
    "path:/en-US/faq",
  ]);
  expect(records.reads).toEqual(versions);
  expect(sandbox.writes).toHaveLength(before);
}, 120_000);

test("installed checkout accepts only the host’s protected, explicit mock configuration", async () => {
  const valid = {
    VERCEL_ENV: "preview",
    VERCEL_AUTOMATION_BYPASS_SECRET: crypto.randomUUID(),
    WORKSPACE_PAYMENT_PROVIDER: "mock",
  };
  const host = async (settings: Record<string, string>, enabled: boolean) => {
    const world = bootWorld(own, recordsFor(bindingFor(own)));
    const { session } = await openBootSession(
      world,
      world.dependencies,
      ConfigProvider.layer(ConfigProvider.fromEnvRecord(settings))
    );
    const request = new Request(
      new URL("/api/checkout/mock-payment", originOf(own))
    );
    const conflicting = ConfigProvider.layer(
      ConfigProvider.fromEnvRecord(
        enabled
          ? { VERCEL_ENV: "production", WORKSPACE_PAYMENT_PROVIDER: "nexi" }
          : valid
      )
    );
    const start = world.stages.length;
    const inspect = () =>
      Effect.runPromise(
        Effect.all([
          paymentProviderSettings,
          Effect.exit(checkoutPaymentProviderMode),
        ]).pipe(Effect.provide(conflicting))
      );
    let release!: () => void;
    const afterRequest = new Promise<void>((resume) => {
      release = resume;
    });
    let detached: ReturnType<typeof inspect> | undefined;
    await withPreviewFrontendSession(session, request, async () => {
      const [selection, mode] = await inspect();
      expect(selection.mockEnabled).toBe(enabled);
      expect(selection.mode).toBe("mock");
      if (enabled) {
        expect(mode).toEqual(Exit.succeed("mock"));
      } else {
        expect(Exit.isFailure(mode)).toBe(true);
        expect((await mockCheckout(request)).status).toBe(404);
        expect((await mockCallback(request)).status).toBe(404);
      }
      expect((await nexiRead()).status).toBe(404);
      expect((await nexiCallback(request)).status).toBe(404);
      detached = afterRequest.then(inspect);
    });
    release();
    if (!detached) throw new Error("Missing delayed payment read");
    const [closed, closedMode] = await detached;
    expect(closed.mockEnabled).toBe(false);
    expect(Exit.isFailure(closedMode)).toBe(true);
    expect(world.stages).toHaveLength(start);
  };
  await Promise.all([host(valid, true), host({}, false)]);
  for (const settings of [
    { ...valid, WORKSPACE_PAYMENT_PROVIDER: "" },
    { ...valid, WORKSPACE_PAYMENT_PROVIDER: "nexi" },
    { ...valid, WORKSPACE_PAYMENT_PROVIDER: "fallback" },
    { ...valid, WORKSPACE_PAYMENT_PROVIDER: "bad-mode" },
    { ...valid, VERCEL_ENV: "production" },
    { ...valid, WORKSPACE_DEPLOYMENT_STAGE: "production" },
    { ...valid, WORKSPACE_DEPLOYMENT_STAGE: "sandbox" },
    { ...valid, VERCEL_AUTOMATION_BYPASS_SECRET: " " },
  ])
    await host(settings, false);
});

test("a host without probe access never inherits another deployment’s access at request time", async () => {
  const world = bootWorld(own, recordsFor(bindingFor(own)));
  const { session } = await openBootSession(
    world,
    world.dependencies,
    ConfigProvider.layer(ConfigProvider.fromEnvRecord({}))
  );
  const request = new Request(`${originOf(own)}${previewProbePath}`, {
    headers: { "x-vercel-protection-bypass": testBypass },
  });
  const stages = world.stages.length;
  const response = await withPreviewFrontendSession(session, request, () =>
    probeRoute(request)
  );
  expect(response.status).toBe(404);
  expect(world.stages).toHaveLength(stages);
});

test.each(["request", "session"] as const)(
  "refuses a signed invalidation if its %s ends while reading the body",
  async (ending) => {
    const world = bootWorld(own, recordsFor(bindingFor(own)));
    const { session, close } = await openBootSession(world);
    const signed = await world.callback(own);
    const bytes = new Uint8Array(await signed.arrayBuffer());
    const reading = Promise.withResolvers<void>();
    const resume = Promise.withResolvers<void>();
    const request = new Request(signed.url, {
      method: "POST",
      headers: signed.headers,
      body: new ReadableStream<Uint8Array>(
        {
          async pull(controller) {
            reading.resolve();
            await resume.promise;
            controller.enqueue(bytes);
            controller.close();
          },
        },
        { highWaterMark: 0 }
      ),
    });
    const { pending } = await withPreviewFrontendSession(
      session,
      request,
      async () => {
        const pending = cacheInvalidationRoute(request);
        await reading.promise;
        if (ending === "session") {
          await close();
          resume.resolve();
          await pending;
        }
        return { pending };
      }
    );
    resume.resolve();
    const response = await pending;
    expect(world.expiry.calls).toEqual([]);
    expect(response.status).toBe(503);
    expect(response.headers.get("cache-control")).toBe("private, no-store");
  }
);

test.each(["tag", "path"] as const)(
  "stops before the next %s if the first cache expiry outlives the request",
  async (next) => {
    const world = bootWorld(own, recordsFor(bindingFor(own)));
    const started = Promise.withResolvers<void>();
    const resume = Promise.withResolvers<void>();
    const { session } = await openBootSession(world, {
      ...world.dependencies,
      expireTag: async (tag) => {
        await world.dependencies.expireTag(tag);
        started.resolve();
        await resume.promise;
      },
    });
    const signed = await world.callback(own);
    const first = "workspace-availability-tables";
    const request = new Request(signed.url, {
      method: "POST",
      headers: signed.headers,
      body: JSON.stringify(
        next === "tag"
          ? { tags: [first, "workspace-reservation-records"] }
          : { tags: [first], paths: ["/en-US/faq"] }
      ),
    });
    const { pending } = await withPreviewFrontendSession(
      session,
      request,
      async () => {
        const pending = cacheInvalidationRoute(request);
        await started.promise;
        return { pending };
      }
    );
    resume.resolve();
    const response = await pending;
    expect(world.expiry.calls).toEqual([`tag:${first}`]);
    expect(response.status).toBe(503);
  }
);

test("fails closed on closed scopes and preserves unscoped defaults on both real internal routes", async () => {
  const records = recordsFor(bindingFor(own));
  const world = bootWorld(own, records);
  const { session, close } = await openBootSession(world);
  const ownOrigin = originOf(own);
  const authorizedProbe = () =>
    new Request(`${ownOrigin}${previewProbePath}`, {
      headers: { "x-vercel-protection-bypass": testBypass },
    });

  // 1. Escaped async callbacks after scope completion fail closed for both routes.
  const stagesBefore = world.stages.length;
  let releaseComplete: (() => void) | undefined;
  const completeGate = new Promise<void>((resolve) => {
    releaseComplete = resolve;
  });
  const escapedCallback = await world.callback(own);
  let escapedProbe: Promise<Response> | undefined;
  let escapedCache: Promise<Response> | undefined;
  await withPreviewFrontendSession(session, authorizedProbe(), async () => {
    escapedProbe = completeGate.then(() => probeRoute(authorizedProbe()));
    escapedCache = completeGate.then(() =>
      cacheInvalidationRoute(escapedCallback)
    );
  });
  releaseComplete?.();
  if (!escapedProbe || !escapedCache) {
    throw new Error("Expected escaped route calls");
  }
  const escapedProbeResponse = await escapedProbe;
  expect(escapedProbeResponse.status).toBe(503);
  expect(escapedProbeResponse.headers.get("cache-control")).toBe(
    "private, no-store"
  );
  const escapedCacheResponse = await escapedCache;
  expect(escapedCacheResponse.status).toBe(503);
  expect(escapedCacheResponse.headers.get("cache-control")).toBe(
    "private, no-store"
  );
  expect(world.stages).toHaveLength(stagesBefore);
  expect(world.expiry.calls).toEqual([]);

  // 2. Escaped async callbacks after a failed scope also fail closed.
  const boom = new Error("synthetic scope failure");
  let releaseFailure: (() => void) | undefined;
  const failureGate = new Promise<void>((resolve) => {
    releaseFailure = resolve;
  });
  const failedScopeCallback = await world.callback(own);
  let failedProbe: Promise<Response> | undefined;
  let failedCache: Promise<Response> | undefined;
  await expect(
    withPreviewFrontendSession(session, authorizedProbe(), async () => {
      failedProbe = failureGate.then(() => probeRoute(authorizedProbe()));
      failedCache = failureGate.then(() =>
        cacheInvalidationRoute(failedScopeCallback)
      );
      throw boom;
    })
  ).rejects.toBe(boom);
  releaseFailure?.();
  if (!failedProbe || !failedCache) {
    throw new Error("Expected failed-scope route calls");
  }
  expect((await failedProbe).status).toBe(503);
  expect((await failedCache).status).toBe(503);
  expect(world.stages).toHaveLength(stagesBefore);
  expect(world.expiry.calls).toEqual([]);

  // 3. Session closed mid-request fails closed for both routes.
  const midCloseCallback = await world.callback(own);
  const midClose = await withPreviewFrontendSession(
    session,
    authorizedProbe(),
    async () => {
      await close();
      return {
        probe: await probeRoute(authorizedProbe()),
        cache: await cacheInvalidationRoute(midCloseCallback),
      };
    }
  );
  expect(midClose.probe.status).toBe(503);
  expect(midClose.probe.headers.get("cache-control")).toBe("private, no-store");
  expect(midClose.cache.status).toBe(503);
  expect(midClose.cache.headers.get("cache-control")).toBe("private, no-store");
  expect(world.expiry.calls).toEqual([]);

  // 4. Outside the scope, ordinary defaults remain intact without network calls.
  const unscopedProbe = await probeRoute(authorizedProbe());
  expect(unscopedProbe.status).toBe(404);
  expect(unscopedProbe.headers.get("cache-control")).toBe("no-store");

  const unscopedCache = await cacheInvalidationRoute(await world.callback(own));
  expect(unscopedCache.status).toBe(401);
});

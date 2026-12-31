import { expect, mock, test } from "bun:test";
import { previewServiceOrigin } from "@deskohub/workspace-cloud-run/preview-generation";
import {
  BackendUnavailable,
  CampaignUnsubscribeToken,
  httpExchangePolicies,
} from "@deskohub/workspace-rpc";
import { ConfigProvider, Effect } from "effect";
import { FetchHttpClient } from "effect/http";
import { runWorkspaceEffect } from "@/shared/backend/workspace-effect";
import { orWhenUnsupported } from "./backend-compatibility.server";
import {
  forwardCustomerApi,
  routeCustomerApi,
} from "./customer-api-gateway.server";
import { originOf } from "./preview-cache-receiver.test-utils";
import { bootWorld, recordsFor } from "./preview-frontend-bootstrap.test-utils";
import { withPreviewFrontendSession } from "./preview-frontend-request.server";
import {
  conflictingAmbientConfig,
  makeGate,
  requestFixtures,
} from "./preview-frontend-request.test-utils";
import type { PreviewFrontendSession } from "./preview-frontend-session";
import { own, sibling, updated } from "./preview-frontend-session.test-utils";
import {
  bindingFor,
  previewCaller,
} from "./preview-frontend-startup.test-utils";
import {
  authBackend,
  customerApiBackend,
  PreviewBackendUnavailable,
  previewTransport,
  type WorkspacePreviewBinding,
  workspacePreviewBinding,
} from "./workspace-backend-preview.server";
import {
  RequestCaller,
  WorkspaceRpcConnection,
  withWorkspaceRpcClient,
} from "./workspace-rpc-client.server";

const { openBootSession } = requestFixtures();

// Next.js evaluates server modules once for `instrumentation.ts` and again for
// the app bundles. The query gives each caller its own module instance.
const loadScopeCopy = (
  name: string
): Promise<typeof import("./preview-frontend-request-scope.server")> =>
  import(`./preview-frontend-request-scope.server.ts?copy=${name}`);

const pilotAmbientConfig = ConfigProvider.layer(
  ConfigProvider.fromEnvRecord({
    WORKSPACE_API_ORIGIN: previewServiceOrigin("api"),
    VERCEL_ENV: "preview",
    VERCEL_URL: "workspace-pilot-preview.vercel.app",
    VERCEL_DEPLOYMENT_ID: "dpl_SyntheticPilot",
    VERCEL_GIT_COMMIT_SHA: "b".repeat(40),
    VERCEL_GIT_COMMIT_REF: "feat/manual-pilot",
    DATABASE_URL: "postgresql://ep-pilot-pooler.eu.aws.neon.tech/workspace",
    WORKSPACE_GCP_PROJECT_NUMBER: "123",
    WORKSPACE_WIF_POOL: "test-pool",
    WORKSPACE_WIF_PROVIDER: "test-provider",
    WORKSPACE_FRONTEND_SERVICE_ACCOUNT: [
      "frontend",
      "test-project.iam.gserviceaccount.com",
    ].join("@"),
  })
);

test("isolates replacement deployments, refuses deployment switching, and rejects mismatched or detached bindings", async () => {
  const records = recordsFor(
    bindingFor(own),
    bindingFor(updated),
    bindingFor(sibling)
  );
  const originalWorld = bootWorld(own, records);
  const replacementWorld = bootWorld(updated, records);
  const siblingWorld = bootWorld(sibling, records);

  const { session: originalSession } = await openBootSession(originalWorld);
  const { session: replacementSession } =
    await openBootSession(replacementWorld);
  const { session: siblingSession } = await openBootSession(siblingWorld);
  const siblingStagesAfterBoot = [...siblingWorld.stages];

  const originalOrigin = originOf(own);
  const replacementOrigin = originOf(updated);
  const siblingOrigin = originOf(sibling);

  const waitForOverlap = makeGate();

  const [originalBinding, replacementBinding] = await Promise.all([
    withPreviewFrontendSession(
      originalSession,
      new Request(`${originalOrigin}/en-US/account`),
      async () => {
        await waitForOverlap();
        const { preview } = await runWorkspaceEffect("test.original.backend")(
          customerApiBackend.pipe(Effect.provide(conflictingAmbientConfig))
        );
        const outcome = await runWorkspaceEffect("test.original.rpc")(
          withWorkspaceRpcClient(previewCaller, preview, (client) =>
            client.unsubscribeOneClick({
              token: CampaignUnsubscribeToken.make("original-token"),
            })
          )
        );
        expect(outcome).toBe("withdrawn");
        return preview;
      }
    ),
    withPreviewFrontendSession(
      replacementSession,
      new Request(`${replacementOrigin}/en-US/account`),
      async () => {
        await waitForOverlap();
        const { preview } = await runWorkspaceEffect(
          "test.replacement.backend"
        )(customerApiBackend.pipe(Effect.provide(conflictingAmbientConfig)));
        const outcome = await runWorkspaceEffect("test.replacement.rpc")(
          withWorkspaceRpcClient(previewCaller, preview, (client) =>
            client.unsubscribeOneClick({
              token: CampaignUnsubscribeToken.make("replacement-token"),
            })
          )
        );
        expect(outcome).toBe("withdrawn");
        return preview;
      }
    ),
  ]);

  expect(originalWorld.api.unsubscribed).toEqual(["original-token"]);
  expect(replacementWorld.api.unsubscribed).toEqual(["replacement-token"]);
  expect(siblingWorld.api.unsubscribed).toEqual([]);
  if (!originalBinding || !replacementBinding) {
    throw new Error("Expected verified preview bindings");
  }

  // Inside an active scope: refuse switching deployments and refuse mismatched bindings.
  const nestedUse = mock(async () => "should-not-run");
  const manualPilotBinding = await Effect.runPromise(
    workspacePreviewBinding.pipe(Effect.provide(pilotAmbientConfig))
  );

  await withPreviewFrontendSession(
    replacementSession,
    new Request(`${replacementOrigin}/api/customer/account`),
    async () => {
      await expect(
        withPreviewFrontendSession(
          originalSession,
          new Request(`${originalOrigin}/api/customer/account`),
          nestedUse
        )
      ).rejects.toMatchObject({
        _tag: "PreviewBackendUnavailable",
        reason: "authorization",
      });
      await expect(
        withPreviewFrontendSession(
          siblingSession,
          new Request(`${siblingOrigin}/api/customer/account`),
          nestedUse
        )
      ).rejects.toMatchObject({
        _tag: "PreviewBackendUnavailable",
        reason: "authorization",
      });

      const accessorBinding: WorkspacePreviewBinding = {
        commitSha: replacementBinding.commitSha,
        branchTag: replacementBinding.branchTag,
        get generation() {
          return replacementBinding.generation;
        },
      };

      const mismatchedBindings: WorkspacePreviewBinding[] = [
        originalBinding,
        manualPilotBinding,
        { ...replacementBinding },
        accessorBinding,
        {
          ...replacementBinding,
          generation: "0".repeat(64),
        },
        {
          ...replacementBinding,
          commitSha: "e".repeat(40),
        },
        {
          ...replacementBinding,
          branchTag: "b-000000000000",
        },
      ];

      for (const badBinding of mismatchedBindings) {
        const failure = await Effect.runPromise(
          withWorkspaceRpcClient(previewCaller, badBinding, (client) =>
            client.unsubscribeOneClick({
              token: CampaignUnsubscribeToken.make("mismatched-token"),
            })
          ).pipe(Effect.provide(pilotAmbientConfig), Effect.flip)
        );
        expect(failure).toBeInstanceOf(PreviewBackendUnavailable);
        if (failure instanceof PreviewBackendUnavailable) {
          expect(failure.reason).toBe("authorization");
        }
      }

      // Same-session nested scope stays bound and leaves outer scope intact.
      const nestedSame = await withPreviewFrontendSession(
        replacementSession,
        new Request(`${replacementOrigin}/api/customer/reservations`),
        () =>
          runWorkspaceEffect("test.replacement.nested")(
            withWorkspaceRpcClient(
              previewCaller,
              replacementBinding,
              (client) =>
                client.unsubscribeOneClick({
                  token: CampaignUnsubscribeToken.make("nested-same-session"),
                })
            )
          )
      );
      expect(nestedSame).toBe("withdrawn");

      // Outer scope remains intact and functional after refused and nested calls.
      const stillWorks = await runWorkspaceEffect("test.replacement.after")(
        withWorkspaceRpcClient(previewCaller, replacementBinding, (client) =>
          client.unsubscribeOneClick({
            token: CampaignUnsubscribeToken.make("after-refused-switch"),
          })
        )
      );
      expect(stillWorks).toBe("withdrawn");
    }
  );

  expect(nestedUse).not.toHaveBeenCalled();
  expect(originalWorld.api.unsubscribed).toEqual(["original-token"]);
  expect(replacementWorld.api.unsubscribed).toEqual([
    "replacement-token",
    "nested-same-session",
    "after-refused-switch",
  ]);
  expect(siblingWorld.envelopes).toEqual([]);
  expect(siblingWorld.stages).toEqual(siblingStagesAfterBoot);

  // An installed binding cannot select the manual pilot after a request.
  for (const detached of [
    originalBinding,
    { ...originalBinding },
    structuredClone(originalBinding),
  ]) {
    const failure = await Effect.runPromise(
      withWorkspaceRpcClient(previewCaller, detached, (client) =>
        client.unsubscribeOneClick({
          token: CampaignUnsubscribeToken.make("detached-token"),
        })
      ).pipe(Effect.provide(pilotAmbientConfig), Effect.flip)
    );
    expect(failure).toBeInstanceOf(PreviewBackendUnavailable);
    if (failure instanceof PreviewBackendUnavailable) {
      expect(failure.reason).toBe("authorization");
    }
  }
});

test("preserves caller, deadline, probe, and error contracts while ignoring conflicting ambient transport", async () => {
  const records = recordsFor(bindingFor(own));
  const world = bootWorld(own, records);
  const { session } = await openBootSession(world);
  const origin = originOf(own);

  const hostileFetch = Object.assign(
    async () => {
      throw new Error("ambient http client must not run");
    },
    { preconnect: () => {} }
  );

  await withPreviewFrontendSession(
    session,
    new Request(`${origin}/api/customer/test?foo=bar`),
    async () => {
      // Calling withWorkspaceRpcClient with undefined preview binding still routes through this session.
      const direct = await Effect.runPromise(
        withWorkspaceRpcClient(previewCaller, undefined, (client) =>
          client.unsubscribeOneClick({
            token: CampaignUnsubscribeToken.make("direct-in-scope"),
          })
        ).pipe(
          Effect.provide(conflictingAmbientConfig),
          Effect.provideService(FetchHttpClient.Fetch, hostileFetch),
          Effect.provideService(FetchHttpClient.RequestInit, {
            headers: { "x-ambient": "untrusted" },
            redirect: "follow",
            credentials: "include",
          })
        )
      );
      expect(direct).toBe("withdrawn");

      const { preview } = await Effect.runPromise(
        customerApiBackend.pipe(Effect.provide(conflictingAmbientConfig))
      );

      // Domain error passes through unchanged.
      const domainError = { _tag: "DomainRefusal" } as const;
      const domainOutcome = await Effect.runPromise(
        withWorkspaceRpcClient(RequestCaller.public("en-US"), preview, () =>
          Effect.fail(domainError)
        ).pipe(Effect.flip)
      );
      expect(domainOutcome).toBe(domainError);

      // BackendUnavailable maps to PreviewBackendUnavailable.
      const backendOutcome = await Effect.runPromise(
        withWorkspaceRpcClient(previewCaller, preview, () =>
          Effect.fail(
            new BackendUnavailable({ reason: "http-status", status: 503 })
          )
        ).pipe(Effect.flip)
      );
      expect(backendOutcome).toMatchObject({
        _tag: "PreviewBackendUnavailable",
        reason: "http-status",
        status: 503,
      });

      // Defect maps to PreviewBackendUnavailable("protocol") without leaking message.
      const defectOutcome = await Effect.runPromise(
        withWorkspaceRpcClient(previewCaller, preview, () =>
          Effect.die(new TypeError("secret defect text"))
        ).pipe(Effect.flip)
      );
      expect(defectOutcome).toMatchObject({
        _tag: "PreviewBackendUnavailable",
        reason: "protocol",
      });
      expect(JSON.stringify(defectOutcome)).not.toContain("secret defect text");

      // Custom previewDeadline triggers timeout.
      const timeoutOutcome = await Effect.runPromise(
        withWorkspaceRpcClient(
          previewCaller,
          preview,
          () => Effect.never,
          "standard",
          "100 millis"
        ).pipe(Effect.flip)
      );
      expect(timeoutOutcome).toMatchObject({
        _tag: "PreviewBackendUnavailable",
        reason: "timeout",
        timeoutMs: 100,
      });

      // Forwarded customer API with conflicting ambient config still refuses local fallback.
      const local = mock(async () => new Response("local-must-not-run"));
      const forwardResult = await Effect.runPromise(
        forwardCustomerApi(
          new Request(`${origin}/api/customer/account`, {
            method: "PUT",
            body: new Uint8Array(
              httpExchangePolicies["customer-api"].bodyLimit + 1
            ),
          }),
          local
        ).pipe(Effect.provide(conflictingAmbientConfig))
      );
      expect(local).not.toHaveBeenCalled();
      expect(forwardResult.status).toBe(413);
    }
  );

  expect(world.api.unsubscribed).toEqual(["direct-in-scope"]);
});

test("rejects wrong origins, header spoofing, and unverified sessions before entering", async () => {
  const records = recordsFor(bindingFor(own), bindingFor(sibling));
  const world = bootWorld(own, records);
  const { session } = await openBootSession(world);
  const ownOrigin = originOf(own);
  const siblingOrigin = originOf(sibling);
  const ownHost = new URL(ownOrigin).host;

  const use = mock(async () => "entered");

  const badRequests: Request[] = [
    new Request(`${siblingOrigin}/api/customer/account`),
    new Request(
      "https://workspace-git-feat-1878.vercel.app/api/customer/account"
    ),
    new Request(`http://${ownHost}/api/customer/account`),
    new Request(`https://${ownHost}:8443/api/customer/account`),
    new Request(`https://user:pass@${ownHost}/api/customer/account`),
    new Request("https://workspace.deskohub.cz/api/customer/account"),
    // Spoofed Host / Origin / X-Forwarded-Host headers cannot override request.url.
    new Request(`${siblingOrigin}/api/customer/account`, {
      headers: {
        host: ownHost,
        "x-forwarded-host": ownHost,
        origin: ownOrigin,
      },
    }),
  ];

  for (const request of badRequests) {
    await expect(
      withPreviewFrontendSession(session, request, use)
    ).rejects.toMatchObject({
      _tag: "PreviewBackendUnavailable",
      reason: "authorization",
    });
  }

  // Spoofed, shallow-cloned, or prototype-derived sessions are refused.
  const validRequest = new Request(`${ownOrigin}/api/customer/account`);
  const fakeSessions: PreviewFrontendSession[] = [
    { ...session },
    Object.assign(Object.create(session), {}),
    {
      probe: session.probe,
      receive: session.receive,
      withClient: session.withClient,
    },
  ];
  for (const fake of fakeSessions) {
    await expect(
      withPreviewFrontendSession(fake, validRequest, use)
    ).rejects.toMatchObject({
      _tag: "PreviewBackendUnavailable",
      reason: "authorization",
    });
  }

  expect(use).not.toHaveBeenCalled();
  expect(world.envelopes).toEqual([]);
});

test("does not start an API probe if its request ends during authorization", async () => {
  const world = bootWorld(own, recordsFor(bindingFor(own)));
  const authorizing = Promise.withResolvers<void>();
  const resume = Promise.withResolvers<void>();
  let ready = false;
  const { session } = await openBootSession(world, {
    ...world.dependencies,
    getSubjectToken: async () => {
      if (ready) {
        authorizing.resolve();
        await resume.promise;
      }
      return world.dependencies.getSubjectToken();
    },
  });
  ready = true;
  const request = world.probe();
  const { pending } = await withPreviewFrontendSession(
    session,
    request,
    async () => {
      const pending = session.probe(request);
      await authorizing.promise;
      return { pending };
    }
  );
  resume.resolve();
  expect((await pending).status).toBe(503);
  expect(world.envelopes).toEqual([]);
});

test("a verified RPC client cannot start another write after its request ends", async () => {
  const world = bootWorld(own, recordsFor(bindingFor(own)));
  const { session } = await openBootSession(world);
  const sent = Promise.withResolvers<void>();
  const resume = Promise.withResolvers<void>();
  const { pending } = await withPreviewFrontendSession(
    session,
    world.probe(),
    async () => {
      const pending = Effect.runPromise(
        withWorkspaceRpcClient(previewCaller, undefined, (client) =>
          Effect.gen(function* () {
            yield* client.unsubscribeOneClick({
              token: CampaignUnsubscribeToken.make("first"),
            });
            sent.resolve();
            yield* Effect.promise(() => resume.promise);
            return yield* client.unsubscribeOneClick({
              token: CampaignUnsubscribeToken.make("detached"),
            });
          })
        ).pipe(Effect.flip)
      );
      await sent.promise;
      return { pending };
    }
  );
  resume.resolve();
  expect(await pending).toBeInstanceOf(PreviewBackendUnavailable);
  expect(world.api.unsubscribed).toEqual(["first"]);
  expect(world.envelopes.map(({ method }) => method)).toEqual(["GET", "POST"]);
});

test("prevents fallback to ordinary transport on inactive, mid-closed, completed, or failed scopes", async () => {
  const records = recordsFor(bindingFor(own));
  const world = bootWorld(own, records);
  const { session, close } = await openBootSession(world);
  const origin = originOf(own);
  const request = new Request(`${origin}/api/customer/account`);

  const expectRefused = async <A, E>(effect: Effect.Effect<A, E>) => {
    const failure = await Effect.runPromise(
      effect.pipe(Effect.provide(conflictingAmbientConfig), Effect.flip)
    );
    expect(failure).toBeInstanceOf(PreviewBackendUnavailable);
    if (failure instanceof PreviewBackendUnavailable) {
      expect(failure.reason).toBe("authorization");
    }
  };

  const assertFailsClosed = async () => {
    await expectRefused(previewTransport);
    await expectRefused(customerApiBackend);
    await expectRefused(authBackend);
    await expectRefused(workspacePreviewBinding);
    await expectRefused(
      withWorkspaceRpcClient(previewCaller, undefined, (client) =>
        client.unsubscribeOneClick({
          token: CampaignUnsubscribeToken.make("must-not-run"),
        })
      )
    );
  };

  // 1. Escaped async callback after a completed scope must fail closed, never fall back.
  let runAfterComplete: (() => Promise<void>) | undefined;
  let reenterAfterComplete: (() => Promise<string>) | undefined;
  await withPreviewFrontendSession(session, request, async () => {
    let release: (() => void) | undefined;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const escaped = gate.then(() => assertFailsClosed());
    const escapedReenter = gate.then(() =>
      withPreviewFrontendSession(session, request, async () => "reentered")
    );
    runAfterComplete = async () => {
      release?.();
      await escaped;
    };
    reenterAfterComplete = async () => {
      release?.();
      return escapedReenter;
    };
  });
  if (!runAfterComplete || !reenterAfterComplete) {
    throw new Error("Expected escaped callbacks to be captured");
  }
  await runAfterComplete();
  await expect(reenterAfterComplete()).rejects.toMatchObject({
    _tag: "PreviewBackendUnavailable",
    reason: "authorization",
  });

  // 2. Failed scope (async rejection + sync throw) propagates error and closes scope cleanly.
  const boom = new Error("handler failed");
  let runAfterFailure: (() => Promise<void>) | undefined;
  await expect(
    withPreviewFrontendSession(session, request, async () => {
      let release: (() => void) | undefined;
      const gate = new Promise<void>((resolve) => {
        release = resolve;
      });
      const escaped = gate.then(() => assertFailsClosed());
      runAfterFailure = async () => {
        release?.();
        await escaped;
      };
      throw boom;
    })
  ).rejects.toBe(boom);
  if (!runAfterFailure) {
    throw new Error("Expected failure escaped callback to be captured");
  }
  await runAfterFailure();

  const syncBoom = new Error("sync handler failed");
  await expect(
    withPreviewFrontendSession(session, request, () => {
      throw syncBoom;
    })
  ).rejects.toBe(syncBoom);

  // 3. Session closing mid-request prevents fallback to ordinary transport inside the request.
  await withPreviewFrontendSession(session, request, async () => {
    await close();
    await assertFailsClosed();
  });

  // 4. Already-closed session cannot enter a new scope.
  const useAfterClose = mock(async () => "entered");
  await expect(
    withPreviewFrontendSession(session, request, useAfterClose)
  ).rejects.toMatchObject({
    _tag: "PreviewBackendUnavailable",
    reason: "authorization",
  });
  expect(useAfterClose).not.toHaveBeenCalled();
  expect(world.api.unsubscribed).toEqual([]);
});

test("the serving request chooses its installed session even when the call was created outside it", async () => {
  const ordinary = mock(() =>
    Effect.fail(new BackendUnavailable({ reason: "protocol" }))
  );
  const world = bootWorld(own, recordsFor(bindingFor(own)));
  const { session, close } = await openBootSession(world);
  const call = withWorkspaceRpcClient(previewCaller, undefined, () =>
    Effect.succeed("installed")
  ).pipe(Effect.provideService(WorkspaceRpcConnection, { use: ordinary }));
  const request = new Request(`${originOf(own)}/api/customer/test`);

  await withPreviewFrontendSession(session, request, async () => {
    expect(await Effect.runPromise(call)).toBe("installed");
    await close();
    expect(await Effect.runPromise(Effect.flip(call))).toBeInstanceOf(
      PreviewBackendUnavailable
    );
  });
  expect(ordinary).not.toHaveBeenCalled();

  expect(await Effect.runPromise(Effect.flip(call))).toBeInstanceOf(
    BackendUnavailable
  );
  expect(ordinary).toHaveBeenCalledTimes(1);
});

test("keeps ordinary routes and ambient transport selection identical outside the scope", async () => {
  const local = mock(
    async () => new Response("ordinary-local", { status: 200 })
  );
  const request = new Request(
    "https://workspace.example.test/api/customer/account"
  );

  const response = await routeCustomerApi(request, local);
  expect(local).toHaveBeenCalledTimes(1);
  expect(await response.text()).toBe("ordinary-local");

  const productionConfig = ConfigProvider.layer(
    ConfigProvider.fromEnvRecord({
      VERCEL_ENV: "production",
      WORKSPACE_CUSTOMER_API_TRANSPORT: "rpc",
      WORKSPACE_AUTH_TRANSPORT: "local",
    })
  );
  const ordinary = await Effect.runPromise(
    Effect.gen(function* () {
      const transport = yield* previewTransport;
      const customer = yield* customerApiBackend;
      const auth = yield* authBackend;
      return { transport, customer, auth };
    }).pipe(Effect.provide(productionConfig))
  );
  expect(ordinary).toEqual({
    transport: undefined,
    customer: { transport: "rpc", preview: undefined },
    auth: { transport: "local", preview: undefined, publicOrigin: undefined },
  });

  // Manual pilot preview config outside scope still resolves identically.
  const pilot = await Effect.runPromise(
    Effect.gen(function* () {
      const transport = yield* previewTransport;
      const auth = yield* authBackend;
      return { transport, auth };
    }).pipe(Effect.provide(pilotAmbientConfig))
  );
  expect(pilot.transport).toBe("preview-rpc");
  expect(pilot.auth.transport).toBe("preview-rpc");
  expect(pilot.auth.publicOrigin).toBe(
    "https://workspace-pilot-preview.vercel.app"
  );
  expect(pilot.auth.preview?.generation).toBeDefined();
});

test("every server copy sees the one verified session serving the request", async () => {
  const first = await loadScopeCopy("first");
  const second = await loadScopeCopy("second");
  expect(second.runWithPreviewFrontendRequest).not.toBe(
    first.runWithPreviewFrontendRequest
  );
  // Reading before the installation must not settle on "no installation".
  expect(first.currentPreviewFrontendRequest()).toBeUndefined();

  const world = bootWorld(own, recordsFor(bindingFor(own)));
  const { session } = await openBootSession(world);
  const request = new Request(`${originOf(own)}/api/customer/account`);

  await withPreviewFrontendSession(session, request, async () => {
    const scope = first.currentPreviewFrontendRequest();
    expect(scope?.record.session).toBe(session);
    expect(scope?.isActive()).toBe(true);
    expect(second.currentPreviewFrontendRequest()).toBe(scope);
  });

  // The app's copy enters, and the ordinary modules use the paired API.
  const entered = first.runWithPreviewFrontendRequest(
    session,
    request,
    async () => {
      await Promise.resolve();
      expect(second.currentPreviewFrontendRequest()?.record.session).toBe(
        session
      );
      return Effect.runPromise(
        withWorkspaceRpcClient(previewCaller, undefined, (client) =>
          client.unsubscribeOneClick({
            token: CampaignUnsubscribeToken.make("entered-by-copy"),
          })
        ).pipe(Effect.provide(conflictingAmbientConfig))
      );
    }
  );
  expect(entered).toBeDefined();
  expect(await entered).toBe("withdrawn");
  expect(world.api.unsubscribed).toEqual(["entered-by-copy"]);

  // Nothing stays current once the requests end.
  expect(first.currentPreviewFrontendRequest()).toBeUndefined();
  expect(second.currentPreviewFrontendRequest()).toBeUndefined();
});

test("server copies keep concurrent deployments apart and refuse to switch between them", async () => {
  const first = await loadScopeCopy("first");
  const second = await loadScopeCopy("second");
  const records = recordsFor(bindingFor(own), bindingFor(sibling));
  const { session: ownSession } = await openBootSession(
    bootWorld(own, records)
  );
  const { session: siblingSession } = await openBootSession(
    bootWorld(sibling, records)
  );
  const ownRequest = new Request(`${originOf(own)}/api/customer/account`);
  const siblingRequest = new Request(
    `${originOf(sibling)}/api/customer/account`
  );
  const switched = mock(async () => "should-not-run");
  const waitForOverlap = makeGate();

  const served = await Promise.all([
    first.runWithPreviewFrontendRequest(ownSession, ownRequest, async () => {
      await waitForOverlap();
      expect(
        second.runWithPreviewFrontendRequest(
          siblingSession,
          siblingRequest,
          switched
        )
      ).toBeUndefined();
      expect(second.previewOperationActive(siblingSession)()).toBe(false);
      expect(second.previewOperationActive(ownSession)()).toBe(true);
      return second.currentPreviewFrontendRequest()?.record.publicOrigin;
    }),
    second.runWithPreviewFrontendRequest(
      siblingSession,
      siblingRequest,
      async () => {
        await waitForOverlap();
        expect(
          first.runWithPreviewFrontendRequest(ownSession, ownRequest, switched)
        ).toBeUndefined();
        expect(first.previewOperationActive(ownSession)()).toBe(false);
        return first.currentPreviewFrontendRequest()?.record.publicOrigin;
      }
    ),
  ]);
  expect(served).toEqual([originOf(own), originOf(sibling)]);

  // Another copy checks the origin and the genuine session itself.
  expect(
    second.runWithPreviewFrontendRequest(ownSession, siblingRequest, switched)
  ).toBeUndefined();
  expect(
    second.runWithPreviewFrontendRequest(
      { ...ownSession },
      ownRequest,
      switched
    )
  ).toBeUndefined();
  expect(switched).not.toHaveBeenCalled();
});

test("a finished request or closed session stays refused in every server copy", async () => {
  const first = await loadScopeCopy("first");
  const second = await loadScopeCopy("second");
  const world = bootWorld(own, recordsFor(bindingFor(own)));
  const { session, close } = await openBootSession(world);
  const request = new Request(`${originOf(own)}/api/customer/account`);
  const reentered = mock(async () => "should-not-run");
  const responded = Promise.withResolvers<void>();

  const entered = first.runWithPreviewFrontendRequest(
    session,
    request,
    async () => {
      const isActive = second.previewOperationActive(session);
      expect(isActive()).toBe(true);
      const afterResponse = responded.promise.then(() => {
        const scope = second.currentPreviewFrontendRequest();
        return {
          session: scope?.record.session,
          scopeActive: scope?.isActive(),
          operationActive: isActive(),
          laterOperationActive: second.previewOperationActive(session)(),
          reentry: second.runWithPreviewFrontendRequest(
            session,
            request,
            reentered
          ),
        };
      });
      return { afterResponse };
    }
  );
  if (!entered) throw new Error("Expected the copy to enter the request");
  const { afterResponse } = await entered;
  responded.resolve();
  const late = await afterResponse;
  expect(late.session).toBe(session);
  expect(late).toMatchObject({
    scopeActive: false,
    operationActive: false,
    laterOperationActive: false,
    reentry: undefined,
  });

  // The session outlives that request, and closing it reaches every copy.
  await second.runWithPreviewFrontendRequest(session, request, async () => {
    const scope = first.currentPreviewFrontendRequest();
    expect(scope?.isActive()).toBe(true);
    await close();
    expect(scope?.isActive()).toBe(false);
  });
  for (const copy of [first, second]) {
    expect(copy.previewOperationActive(session)()).toBe(false);
    expect(
      copy.runWithPreviewFrontendRequest(session, request, reentered)
    ).toBeUndefined();
  }
  expect(reentered).not.toHaveBeenCalled();
});

// The shared state lasts as long as its process, so these need fresh ones.
const inFreshProcess = async (script: string) => {
  const child = Bun.spawn(
    [
      process.execPath,
      "--no-env-file",
      "--preload",
      "./shared/testing/workspace-test-env.ts",
      "-e",
      `
        import { AsyncLocalStorage } from "node:async_hooks";
        const key = Symbol.for("@deskohub-workspace/preview-frontend-request-scope");
        const load = (copy) =>
          import("./shared/rpc/preview-frontend-request-scope.server.ts?copy=" + copy);
        const refuses = (run) => {
          try { run(); return false; } catch { return true; }
        };
        const install = (scope) => {
          const session = {};
          scope.registerPreviewFrontendSession(session, { isActive: () => true });
          return session;
        };
        ${script}
      `,
    ],
    {
      cwd: `${import.meta.dir}/../..`,
      stdout: "pipe",
      stderr: "ignore",
    }
  );
  const [output, exitCode] = await Promise.all([
    new Response(child.stdout).text(),
    child.exited,
  ]);
  expect(exitCode).toBe(0);
  return JSON.parse(output);
};

test("an ordinary host shares no state until it installs a session", async () => {
  expect(
    await inFreshProcess(`
      const scope = await load("first");
      const before = [
        scope.currentPreviewFrontendRequest() === undefined,
        scope.previewOperationActive({})(),
        scope.runWithPreviewFrontendRequest({}, new Request("https://a.test"), async () => 1) === undefined,
        Object.hasOwn(globalThis, key),
      ];
      const session = install(scope);
      const slot = Object.getOwnPropertyDescriptor(globalThis, key);
      const other = await load("second");
      const seen = other.previewOperationActive(session)();
      install(other);
      console.log(JSON.stringify({
        before,
        seen,
        fixed: !slot.writable && !slot.configurable && !slot.enumerable && Object.isFrozen(slot.value),
        kept: globalThis[key] === slot.value,
      }));
    `)
  ).toEqual({
    before: [true, false, true, false],
    seen: true,
    fixed: true,
    kept: true,
  });
});

const validState =
  "{ version: 1, installations: new WeakMap(), requests: new AsyncLocalStorage() }";

test.each([
  ["empty", "{ value: undefined }"],
  [
    "from another version",
    `{ value: Object.freeze({ ...${validState}, version: 2 }) }`,
  ],
  [
    "without a session registry",
    `{ value: Object.freeze({ ...${validState}, installations: new Map() }) }`,
  ],
  [
    "without a request context",
    `{ value: Object.freeze({ ...${validState}, requests: { getStore() {} } }) }`,
  ],
  ["open to changes", `{ value: ${validState} }`],
  [
    "replaceable",
    `{ value: Object.freeze(${validState}), writable: true, configurable: true }`,
  ],
  [
    "changing the context on read",
    `{ value: Object.freeze({ ...${validState}, get requests() { reads++; return new AsyncLocalStorage(); } }) }`,
  ],
  ["computed on read", `{ get: () => Object.freeze(${validState}) }`],
])(
  "refuses shared request state that is %s instead of serving as an ordinary host",
  async (_, slot) => {
    expect(
      await inFreshProcess(`
      let reads = 0;
      Object.defineProperty(globalThis, key, ${slot});
      const planted = Object.getOwnPropertyDescriptor(globalThis, key);
      const scope = await load("first");
      const session = {};
      console.log(JSON.stringify({
        current: refuses(() => scope.currentPreviewFrontendRequest()),
        operation: refuses(() => scope.previewOperationActive(session)),
        enter: refuses(() => scope.runWithPreviewFrontendRequest(session, new Request("https://a.test"), async () => 1)),
        install: refuses(() => install(scope)),
        reads,
        untouched: Object.getOwnPropertyDescriptor(globalThis, key).value === planted.value,
      }));
    `)
    ).toEqual({
      current: true,
      operation: true,
      enter: true,
      install: true,
      reads: 0,
      untouched: true,
    });
  }
);

test("a route recognizes only an unsupported method from the other server bundle", async () => {
  const name = "startup";
  const startup: typeof import("./workspace-backend-preview.server") =
    await import(`./workspace-backend-preview.server.ts?copy=${name}`);
  expect(startup.PreviewBackendUnavailable).not.toBe(PreviewBackendUnavailable);
  const optionalRead = <E>(failure: E) =>
    Effect.fail(failure).pipe(orWhenUnsupported("older backend"));

  const unsupported = new startup.PreviewBackendUnavailable({
    reason: "unsupported",
  });
  expect(await Effect.runPromise(optionalRead(unsupported))).toBe(
    "older backend"
  );
  for (const other of [
    new startup.PreviewBackendUnavailable({ reason: "authorization" }),
    new startup.PreviewBackendUnavailable({ reason: "protocol" }),
    new BackendUnavailable({ reason: "transport" }),
    { _tag: "PreviewBackendUnavailable", reason: "unsupported" },
  ]) {
    expect(await Effect.runPromise(Effect.flip(optionalRead(other)))).toBe(
      other
    );
  }
});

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

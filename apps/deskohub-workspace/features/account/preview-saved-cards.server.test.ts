import "@/shared/testing/workspace-test-env";

import { afterEach, describe, expect, mock, test } from "bun:test";
import {
  NexiContractIdSchema,
  NexiCustomerReferenceSchema,
  NexiOrderIdSchema,
} from "@deskohub/nexi";
import { SavedCardContractRepository } from "@deskohub/workspace-backend/features/account/backend/saved-card/saved-card-contract.repository";
import { previewServiceOrigin } from "@deskohub/workspace-cloud-run/preview-generation";
import { ConfigProvider, Effect, Exit, Layer, Scope } from "effect";
import { originOf } from "@/shared/rpc/preview-cache-receiver.test-utils";
import { openScopedSession } from "@/shared/rpc/preview-frontend-request.test-utils";
import { runWithPreviewFrontendRequest } from "@/shared/rpc/preview-frontend-request-scope.server";
import { previewFrontendSession } from "@/shared/rpc/preview-frontend-session";
import {
  frontendWorld,
  own,
} from "@/shared/rpc/preview-frontend-session.test-utils";
import { captureWorkspaceLogs } from "@/shared/testing/workspace-telemetry.test-utils";
import { testLinkedAccount } from "./backend/account-operations.test-utils";
import { SavedPaymentMethodsReleaseGate } from "./backend/account-release-gates";
import { CurrentCustomerAccount } from "./backend/current-customer-account";
import {
  peeking,
  testPeekedStandings,
} from "./backend/current-customer-account.test-utils";
import {
  loadCheckoutCards,
  SavedCardService,
  savedCardNotificationPath,
} from "./backend/saved-card.service";
import type { SavedCardView } from "./contracts";
import { getSavedCardFlowPath } from "./routes";
import {
  makeSavedCardCancelGet,
  makeSavedCardReturnGet,
} from "./saved-card-return-route.server";
import { makeSavedCardWebhookPost } from "./saved-card-webhook-route.server";
import { loadCustomerSavedCards } from "./saved-cards.server";

const globalRelease = mock(async () => "on" as const);
mock.module("@/features/feature-flags/backend/global-release.server", () => ({
  loadGlobalRelease: globalRelease,
}));
const { areSavedPaymentMethodsEnabled, SavedPaymentMethodsReleaseGateRequest } =
  await import("./server/account-release-gates.server");

const disposables: (() => Promise<void>)[] = [];

afterEach(async () => {
  await Promise.all(disposables.splice(0).map((dispose) => dispose()));
});

const openInstalledPreview = async ({
  mockCheckout = false,
}: {
  readonly mockCheckout?: boolean;
} = {}) => {
  const world = frontendWorld(own);
  const fixture = mockCheckout
    ? await (async () => {
        const scope = Scope.makeUnsafe();
        const close = () => Effect.runPromise(Scope.close(scope, Exit.void));
        const session = await Effect.runPromise(
          previewFrontendSession(world.input, world.dependencies).pipe(
            Effect.provide(
              ConfigProvider.layer(
                ConfigProvider.fromEnvRecord({
                  VERCEL_ENV: "preview",
                  WORKSPACE_DEPLOYMENT_STAGE: "preview",
                  WORKSPACE_PAYMENT_PROVIDER: "mock",
                  VERCEL_AUTOMATION_BYPASS_SECRET: "synthetic-bypass-secret",
                })
              )
            ),
            Effect.provideService(Scope.Scope, scope)
          )
        );
        return { session, close };
      })()
    : await openScopedSession(world);
  disposables.push(async () => {
    await fixture.close();
    await world.dispose();
  });
  return {
    origin: originOf(own),
    session: fixture.session,
    close: fixture.close,
  };
};

const runInInstalledPreview = async <A>(
  preview: Awaited<ReturnType<typeof openInstalledPreview>>,
  path: string,
  run: () => Promise<A>
): Promise<A> => {
  const pending = runWithPreviewFrontendRequest(
    preview.session,
    new Request(`${preview.origin}${path}`),
    run
  );
  if (pending === undefined) {
    throw new Error("Expected installed preview request scope to open");
  }
  return await pending;
};

/**
 * Runs `run` inside a preview request scope whose HTTP request has already
 * returned, leaving the closed scope visible on the async continuation.
 */
const runInStalePreviewContinuation = async <A>(
  preview: Awaited<ReturnType<typeof openInstalledPreview>>,
  path: string,
  run: () => Promise<A>
): Promise<A> => {
  const trigger = Promise.withResolvers<void>();
  let continuation: Promise<A> | undefined;
  await runInInstalledPreview(preview, path, async () => {
    continuation = trigger.promise.then(() => run());
  });
  trigger.resolve();
  if (continuation === undefined) {
    throw new Error("Expected stale preview continuation to be scheduled");
  }
  return await continuation;
};

type LiveLayerOwner =
  | typeof SavedCardService
  | typeof CurrentCustomerAccount
  | typeof SavedCardContractRepository;

const withLivePropertyTrap = async <A>(
  target: LiveLayerOwner,
  run: (counts: {
    readonly reads: () => number;
    readonly builds: () => number;
  }) => Promise<A>
): Promise<A> => {
  const original = Object.getOwnPropertyDescriptor(target, "Live");
  let reads = 0;
  let builds = 0;
  const trapLayer = Layer.effectDiscard(
    Effect.sync(() => {
      builds += 1;
      throw new Error("unexpected Live layer build");
    })
  );
  void Object.defineProperty(target, "Live", {
    configurable: true,
    get: () => {
      reads += 1;
      return trapLayer;
    },
  });
  try {
    return await run({
      reads: () => reads,
      builds: () => builds,
    });
  } finally {
    if (original) {
      void Object.defineProperty(target, "Live", original);
    }
  }
};

const withManualPreviewEnv = async <A>(run: () => Promise<A>): Promise<A> => {
  const previousVercelEnv = process.env.VERCEL_ENV;
  const previousApiOrigin = process.env.WORKSPACE_API_ORIGIN;
  process.env.VERCEL_ENV = "preview";
  process.env.WORKSPACE_API_ORIGIN = previewServiceOrigin("api");
  try {
    return await run();
  } finally {
    if (previousVercelEnv === undefined) delete process.env.VERCEL_ENV;
    else process.env.VERCEL_ENV = previousVercelEnv;
    if (previousApiOrigin === undefined)
      delete process.env.WORKSPACE_API_ORIGIN;
    else process.env.WORKSPACE_API_ORIGIN = previousApiOrigin;
  }
};

const sampleCards: readonly SavedCardView[] = [
  { contractId: "dhcardcontract0001", circuit: "VISA", suffix: "4242" },
];

describe("installed preview saved-card reads", () => {
  test("keeps the vault out of Billing and checkout even if every visitor has the release", async () => {
    const preview = await openInstalledPreview();
    const { websiteAccountHost } = await import(
      "@/features/customer-api/customer-account-layers"
    );
    const available = async () => ({
      customerApi: await Effect.runPromise(
        websiteAccountHost.savedCardsSupported
      ),
      billing: await areSavedPaymentMethodsEnabled(),
      checkout: await Effect.runPromise(
        SavedPaymentMethodsReleaseGate.isOpen.pipe(
          Effect.provide(SavedPaymentMethodsReleaseGateRequest)
        )
      ),
    });
    expect(await withManualPreviewEnv(available)).toEqual({
      billing: true,
      checkout: true,
      customerApi: true,
    });
    globalRelease.mockClear();
    expect(
      await runInInstalledPreview(preview, "/account/billing", available)
    ).toEqual({ billing: false, checkout: false, customerApi: false });
    expect(
      await runInStalePreviewContinuation(
        preview,
        "/account/billing",
        available
      )
    ).toEqual({ billing: false, checkout: false, customerApi: false });
    expect(globalRelease).not.toHaveBeenCalled();
    expect(await available()).toEqual({
      billing: true,
      checkout: true,
      customerApi: true,
    });
  });
  test("loadCustomerSavedCards fails closed without constructing ordinary services in active, invalidated, and stale preview scopes", async () => {
    const preview = await openInstalledPreview();
    let savedCardBuilds = 0;
    let accountBuilds = 0;
    const listCards = mock(() => Effect.succeed(sampleCards));

    const trackedSavedCards = Layer.unwrap(
      Effect.sync(() => {
        savedCardBuilds += 1;
        return Layer.mock(SavedCardService, { listCards });
      })
    );
    const trackedAccount = Layer.unwrap(
      Effect.sync(() => {
        accountBuilds += 1;
        return peeking(testPeekedStandings.linked);
      })
    );

    const active = await runInInstalledPreview(
      preview,
      "/en-US/account/billing",
      () => loadCustomerSavedCards(trackedSavedCards, trackedAccount)
    );
    expect(active).toEqual({ kind: "failed" });

    const staleContinuation = await runInStalePreviewContinuation(
      preview,
      "/en-US/account/billing",
      () => loadCustomerSavedCards(trackedSavedCards, trackedAccount)
    );
    expect(staleContinuation).toEqual({ kind: "failed" });

    const invalidated = await runInInstalledPreview(
      preview,
      "/en-US/account/billing",
      async () => {
        await preview.close();
        return await loadCustomerSavedCards(trackedSavedCards, trackedAccount);
      }
    );
    expect(invalidated).toEqual({ kind: "failed" });

    expect(savedCardBuilds).toBe(0);
    expect(accountBuilds).toBe(0);
    expect(listCards).not.toHaveBeenCalled();

    await withLivePropertyTrap(SavedCardService, async (savedCardTrap) => {
      await withLivePropertyTrap(
        CurrentCustomerAccount,
        async (accountTrap) => {
          const freshPreview = await openInstalledPreview();
          const result = await runInInstalledPreview(
            freshPreview,
            "/en-US/account/billing",
            () => loadCustomerSavedCards()
          );
          expect(result).toEqual({ kind: "failed" });
          expect(savedCardTrap.reads()).toBe(0);
          expect(savedCardTrap.builds()).toBe(0);
          expect(accountTrap.reads()).toBe(0);
          expect(accountTrap.builds()).toBe(0);
        }
      );
    });
  });

  test("loadCustomerSavedCards keeps normal behavior outside the preview scope including manual preview hosts", async () => {
    const listCards = mock(() => Effect.succeed(sampleCards));
    const savedCards = Layer.mock(SavedCardService, { listCards });
    const account = peeking(testPeekedStandings.linked);

    const loaded = await withManualPreviewEnv(() =>
      loadCustomerSavedCards(savedCards, account)
    );

    expect(loaded).toEqual({ kind: "loaded", cards: sampleCards });
    expect(listCards).toHaveBeenCalledTimes(1);
  });

  test("loadCheckoutCards returns empty without constructing ordinary repository or account in active, invalidated, and stale preview scopes", async () => {
    const preview = await openInstalledPreview();
    let repoBuilds = 0;
    let accountBuilds = 0;
    const listActiveContracts = mock(() =>
      Effect.succeed([
        {
          customerAccountId: testLinkedAccount.accountId,
          state: "active" as const,
          id: "row",
          providerContractId: NexiContractIdSchema.make("dhcard1234"),
          providerCustomerId: NexiCustomerReferenceSchema.make("customer"),
          displayCircuit: "VISA",
          displaySuffix: "1234",
          createdAt: Temporal.Now.instant(),
          updatedAt: Temporal.Now.instant(),
        },
      ])
    );

    const trackedRepo = Layer.unwrap(
      Effect.sync(() => {
        repoBuilds += 1;
        return Layer.mock(SavedCardContractRepository, {
          listActiveContracts,
        });
      })
    );
    const trackedAccount = Layer.unwrap(
      Effect.sync(() => {
        accountBuilds += 1;
        return peeking(testPeekedStandings.linked);
      })
    );

    expect(
      await runInInstalledPreview(preview, "/en-US/checkout/pay", () =>
        loadCheckoutCards(
          testLinkedAccount.accountId,
          trackedRepo,
          trackedAccount
        )
      )
    ).toEqual([]);

    expect(
      await runInStalePreviewContinuation(preview, "/en-US/checkout/pay", () =>
        loadCheckoutCards(
          testLinkedAccount.accountId,
          trackedRepo,
          trackedAccount
        )
      )
    ).toEqual([]);

    expect(
      await runInInstalledPreview(preview, "/en-US/checkout/pay", async () => {
        await preview.close();
        return await loadCheckoutCards(
          testLinkedAccount.accountId,
          trackedRepo,
          trackedAccount
        );
      })
    ).toEqual([]);

    expect(repoBuilds).toBe(0);
    expect(accountBuilds).toBe(0);
    expect(listActiveContracts).not.toHaveBeenCalled();

    await withLivePropertyTrap(
      SavedCardContractRepository,
      async (repoTrap) => {
        await withLivePropertyTrap(
          CurrentCustomerAccount,
          async (accountTrap) => {
            const freshPreview = await openInstalledPreview();
            const result = await runInInstalledPreview(
              freshPreview,
              "/en-US/checkout/pay",
              () => loadCheckoutCards(testLinkedAccount.accountId)
            );
            expect(result).toEqual([]);
            expect(repoTrap.reads()).toBe(0);
            expect(repoTrap.builds()).toBe(0);
            expect(accountTrap.reads()).toBe(0);
            expect(accountTrap.builds()).toBe(0);
          }
        );
      }
    );
  });

  test("loadCheckoutCards keeps normal behavior outside the preview scope including manual preview hosts", async () => {
    const cards = Layer.mock(SavedCardContractRepository, {
      listActiveContracts: (customerAccountId) =>
        Effect.succeed([
          {
            customerAccountId,
            state: "active",
            id: "row",
            providerContractId: NexiContractIdSchema.make("dhcard1234"),
            providerCustomerId: NexiCustomerReferenceSchema.make("customer"),
            displayCircuit: "VISA",
            displaySuffix: "1234",
            createdAt: Temporal.Now.instant(),
            updatedAt: Temporal.Now.instant(),
          },
        ]),
    });

    const loaded = await withManualPreviewEnv(() =>
      loadCheckoutCards(
        testLinkedAccount.accountId,
        cards,
        peeking(testPeekedStandings.linked)
      )
    );

    expect(loaded).toEqual([
      { contractId: "dhcard1234", circuit: "VISA", suffix: "1234" },
    ]);
  });
});

const expectPrivateNonCacheable503 = (response: Response) => {
  expect(response.status).toBe(503);
  expect(response.headers.get("Cache-Control")).toBe("private, no-store");
  expect(response.headers.get("Referrer-Policy")).toBe("no-referrer");
  expect(response.headers.get("Location")).toBeNull();
};

const cardRouteRequest = (
  origin: string,
  exit: "return" | "cancel",
  orderId: string,
  {
    locale = "en-US",
    target,
  }: { readonly locale?: string; readonly target?: string } = {}
) => ({
  request: new Request(
    `${origin}/${locale}/account/billing/cards/${exit}/${orderId}${target ? `?returnTarget=${target}` : ""}`
  ),
  context: { params: Promise.resolve({ locale, orderId }) },
});

describe("installed preview saved-card return and cancel routes", () => {
  test.each(["return", "cancel"] as const)(
    "%s route returns non-cacheable 503 without constructing ordinary services on paths that would perform work",
    async (exit) => {
      const preview = await openInstalledPreview();
      let savedCardBuilds = 0;
      let accountBuilds = 0;
      const verifyEnrollment = mock(() => Effect.succeed("confirmed" as const));
      const cancelEnrollment = mock(() => Effect.succeed("cancelled" as const));

      const trackedSavedCards = Layer.unwrap(
        Effect.sync(() => {
          savedCardBuilds += 1;
          return Layer.mock(SavedCardService, {
            verifyEnrollment,
            cancelEnrollment,
          });
        })
      );
      const trackedAccount = Layer.unwrap(
        Effect.sync(() => {
          accountBuilds += 1;
          return peeking(testPeekedStandings.linked);
        })
      );

      const handler =
        exit === "return"
          ? makeSavedCardReturnGet({
              savedCards: trackedSavedCards,
              currentAccount: trackedAccount,
            })
          : makeSavedCardCancelGet({
              savedCards: trackedSavedCards,
              currentAccount: trackedAccount,
            });

      const workPaths = [
        cardRouteRequest(preview.origin, exit, "card-order-7"),
        cardRouteRequest(preview.origin, exit, "dhswap-test-order"),
        cardRouteRequest(preview.origin, exit, "dhswap-test-order", {
          target: "native-app",
        }),
      ] as const;

      for (const { request, context } of workPaths) {
        const active = await runInInstalledPreview(
          preview,
          new URL(request.url).pathname,
          () => handler(request, context)
        );
        expectPrivateNonCacheable503(active);

        const stale = await runInStalePreviewContinuation(
          preview,
          new URL(request.url).pathname,
          () => handler(request, context)
        );
        expectPrivateNonCacheable503(stale);
      }

      const invalidatedCall = cardRouteRequest(
        preview.origin,
        exit,
        "card-order-7"
      );
      const invalidated = await runInInstalledPreview(
        preview,
        new URL(invalidatedCall.request.url).pathname,
        async () => {
          await preview.close();
          return await handler(
            invalidatedCall.request,
            invalidatedCall.context
          );
        }
      );
      expectPrivateNonCacheable503(invalidated);

      expect(savedCardBuilds).toBe(0);
      expect(accountBuilds).toBe(0);
      expect(verifyEnrollment).not.toHaveBeenCalled();
      expect(cancelEnrollment).not.toHaveBeenCalled();

      const defaultHandler =
        exit === "return" ? makeSavedCardReturnGet() : makeSavedCardCancelGet();

      await withLivePropertyTrap(SavedCardService, async (savedCardTrap) => {
        await withLivePropertyTrap(
          CurrentCustomerAccount,
          async (accountTrap) => {
            const freshPreview = await openInstalledPreview();
            const call = cardRouteRequest(
              freshPreview.origin,
              exit,
              "card-order-7"
            );
            const response = await runInInstalledPreview(
              freshPreview,
              new URL(call.request.url).pathname,
              () => defaultHandler(call.request, call.context)
            );
            expectPrivateNonCacheable503(response);
            expect(savedCardTrap.reads()).toBe(0);
            expect(savedCardTrap.builds()).toBe(0);
            expect(accountTrap.reads()).toBe(0);
            expect(accountTrap.builds()).toBe(0);
          }
        );
      });
    }
  );

  test.each(["return", "cancel"] as const)(
    "%s route preserves valid no-I/O app redirects and 404 param checks inside installed preview",
    async (exit) => {
      const preview = await openInstalledPreview();
      const defaultHandler =
        exit === "return" ? makeSavedCardReturnGet() : makeSavedCardCancelGet();

      await withLivePropertyTrap(SavedCardService, async (savedCardTrap) => {
        await withLivePropertyTrap(
          CurrentCustomerAccount,
          async (accountTrap) => {
            const order = "dhcard123456789abc";
            const query = `?enrollment=${order}${exit === "cancel" ? "&cancelled=1" : ""}`;

            const nativeCall = cardRouteRequest(preview.origin, exit, order, {
              target: "native-app",
            });
            const nativeResponse = await runInInstalledPreview(
              preview,
              new URL(nativeCall.request.url).pathname,
              () => defaultHandler(nativeCall.request, nativeCall.context)
            );
            expect(nativeResponse.status).toBe(307);
            expect(nativeResponse.headers.get("Cache-Control")).toBe(
              "private, no-store"
            );
            expect(nativeResponse.headers.get("Referrer-Policy")).toBe(
              "no-referrer"
            );
            expect(nativeResponse.headers.get("Location")).toBe(
              `deskohub://account/payment-methods${query}`
            );

            const webCall = cardRouteRequest(preview.origin, exit, order, {
              target: "web-app",
            });
            const webResponse = await runInInstalledPreview(
              preview,
              new URL(webCall.request.url).pathname,
              () => defaultHandler(webCall.request, webCall.context)
            );
            expect(webResponse.status).toBe(307);
            expect(webResponse.headers.get("Location")).toBe(
              `${preview.origin}/app/account/payment-methods${query}`
            );

            const invalidCall = cardRouteRequest(
              preview.origin,
              exit,
              "card-order-7",
              { locale: "xx-XX" }
            );
            const invalidResponse = await runInInstalledPreview(
              preview,
              new URL(invalidCall.request.url).pathname,
              () => defaultHandler(invalidCall.request, invalidCall.context)
            );
            expect(invalidResponse.status).toBe(404);
            expect(invalidResponse.headers.get("Cache-Control")).toBe(
              "private, no-store"
            );
            expect(invalidResponse.headers.get("Location")).toBeNull();

            expect(savedCardTrap.reads()).toBe(0);
            expect(savedCardTrap.builds()).toBe(0);
            expect(accountTrap.reads()).toBe(0);
            expect(accountTrap.builds()).toBe(0);
          }
        );
      });
    }
  );

  test("return and cancel routes keep normal settlement outside the preview scope including manual preview hosts", async () => {
    const verifyEnrollment = mock(() => Effect.succeed("confirmed" as const));
    const cancelEnrollment = mock(() => Effect.succeed("cancelled" as const));
    const layers = {
      savedCards: Layer.mock(SavedCardService, {
        verifyEnrollment,
        cancelEnrollment,
      }),
      currentAccount: peeking(testPeekedStandings.linked),
    };

    const returnCall = cardRouteRequest(
      "https://workspace.test",
      "return",
      "card-order-7"
    );
    const cancelCall = cardRouteRequest(
      "https://workspace.test",
      "cancel",
      "card-order-7"
    );

    const [returned, cancelled] = await withManualPreviewEnv(() =>
      Promise.all([
        makeSavedCardReturnGet(layers)(returnCall.request, returnCall.context),
        makeSavedCardCancelGet(layers)(cancelCall.request, cancelCall.context),
      ])
    );

    expect(returned.status).toBe(307);
    expect(
      new URL(returned.headers.get("Location") ?? "").pathname +
        new URL(returned.headers.get("Location") ?? "").search
    ).toBe(getSavedCardFlowPath("en-US", "confirmed"));
    expect(cancelled.status).toBe(307);
    expect(
      new URL(cancelled.headers.get("Location") ?? "").pathname +
        new URL(cancelled.headers.get("Location") ?? "").search
    ).toBe(getSavedCardFlowPath("en-US", "cancelled"));
    expect(verifyEnrollment).toHaveBeenCalledTimes(1);
    expect(cancelEnrollment).toHaveBeenCalledTimes(1);
  });
});

describe("installed preview Nexi saved-card webhook route", () => {
  const workspaceLogs = captureWorkspaceLogs();
  const securityToken = "synthetic-preview-token-4815";
  const orderId = NexiOrderIdSchema.make("card-order-16");
  const eventId = "synthetic-preview-event-23";

  const webhookRequest = (
    origin: string,
    body: string = JSON.stringify({
      eventId,
      securityToken,
      operation: { orderId },
    })
  ) =>
    new Request(`${origin}${savedCardNotificationPath}`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body,
    });

  test("returns non-cacheable 503 without constructing SavedCardService or leaking payload details in active, invalidated, and stale preview scopes", async () => {
    workspaceLogs.reset();
    const preview = await openInstalledPreview();
    let savedCardBuilds = 0;
    const reconcileEnrollmentByOrderId = mock<
      SavedCardService["Service"]["reconcileEnrollmentByOrderId"]
    >(() => Effect.succeed("confirmed" as const));
    const trackedSavedCards = Layer.unwrap(
      Effect.sync(() => {
        savedCardBuilds += 1;
        return Layer.mock(SavedCardService, {
          reconcileEnrollmentByOrderId,
        });
      })
    );
    const post = makeSavedCardWebhookPost(trackedSavedCards);

    const active = await runInInstalledPreview(
      preview,
      savedCardNotificationPath,
      () => post(webhookRequest(preview.origin))
    );
    expectPrivateNonCacheable503(active);

    const malformed = await runInInstalledPreview(
      preview,
      savedCardNotificationPath,
      () => post(webhookRequest(preview.origin, "not-json"))
    );
    expectPrivateNonCacheable503(malformed);

    const stale = await runInStalePreviewContinuation(
      preview,
      savedCardNotificationPath,
      () => post(webhookRequest(preview.origin))
    );
    expectPrivateNonCacheable503(stale);

    const invalidated = await runInInstalledPreview(
      preview,
      savedCardNotificationPath,
      async () => {
        await preview.close();
        return await post(webhookRequest(preview.origin));
      }
    );
    expectPrivateNonCacheable503(invalidated);

    expect(savedCardBuilds).toBe(0);
    expect(reconcileEnrollmentByOrderId).not.toHaveBeenCalled();

    const defaultPost = makeSavedCardWebhookPost();
    await withLivePropertyTrap(SavedCardService, async (savedCardTrap) => {
      const freshPreview = await openInstalledPreview();
      const response = await runInInstalledPreview(
        freshPreview,
        savedCardNotificationPath,
        () => defaultPost(webhookRequest(freshPreview.origin))
      );
      expectPrivateNonCacheable503(response);
      expect(savedCardTrap.reads()).toBe(0);
      expect(savedCardTrap.builds()).toBe(0);
    });

    const logged = JSON.stringify(workspaceLogs.records());
    expect(logged).not.toContain(securityToken);
    expect(logged).not.toContain(orderId);
    expect(logged).not.toContain(eventId);
  });

  test("keeps normal Nexi webhook settlement outside the preview scope including manual preview hosts", async () => {
    const reconcileEnrollmentByOrderId = mock<
      SavedCardService["Service"]["reconcileEnrollmentByOrderId"]
    >(() => Effect.succeed("confirmed" as const));
    const post = makeSavedCardWebhookPost(
      Layer.mock(SavedCardService, { reconcileEnrollmentByOrderId })
    );

    const response = await withManualPreviewEnv(() =>
      post(webhookRequest("https://workspace.test"))
    );

    expect(response.status).toBe(200);
    expect(reconcileEnrollmentByOrderId.mock.calls).toEqual([
      [orderId, securityToken],
    ]);
  });

  test("fails closed on both healthy mock-checkout previews and broken preview setups", async () => {
    const healthyPreview = await openInstalledPreview({ mockCheckout: true });
    const returnHandler = makeSavedCardReturnGet();
    const cancelHandler = makeSavedCardCancelGet();
    const webhookHandler = makeSavedCardWebhookPost();

    await withLivePropertyTrap(SavedCardService, async (savedCardTrap) => {
      await withLivePropertyTrap(
        SavedCardContractRepository,
        async (repoTrap) => {
          await withLivePropertyTrap(
            CurrentCustomerAccount,
            async (accountTrap) => {
              expect(
                await runInInstalledPreview(
                  healthyPreview,
                  "/en-US/account/billing",
                  () => loadCustomerSavedCards()
                )
              ).toEqual({ kind: "failed" });
              expect(
                await runInInstalledPreview(
                  healthyPreview,
                  "/en-US/checkout/pay",
                  () => loadCheckoutCards(testLinkedAccount.accountId)
                )
              ).toEqual([]);

              const returnCall = cardRouteRequest(
                healthyPreview.origin,
                "return",
                "card-order-7"
              );
              expectPrivateNonCacheable503(
                await runInInstalledPreview(
                  healthyPreview,
                  new URL(returnCall.request.url).pathname,
                  () => returnHandler(returnCall.request, returnCall.context)
                )
              );

              const cancelCall = cardRouteRequest(
                healthyPreview.origin,
                "cancel",
                "card-order-7"
              );
              expectPrivateNonCacheable503(
                await runInInstalledPreview(
                  healthyPreview,
                  new URL(cancelCall.request.url).pathname,
                  () => cancelHandler(cancelCall.request, cancelCall.context)
                )
              );

              expectPrivateNonCacheable503(
                await runInInstalledPreview(
                  healthyPreview,
                  savedCardNotificationPath,
                  () => webhookHandler(webhookRequest(healthyPreview.origin))
                )
              );

              expect(savedCardTrap.reads()).toBe(0);
              expect(savedCardTrap.builds()).toBe(0);
              expect(repoTrap.reads()).toBe(0);
              expect(repoTrap.builds()).toBe(0);
              expect(accountTrap.reads()).toBe(0);
              expect(accountTrap.builds()).toBe(0);
            }
          );
        }
      );
    });
  });
});

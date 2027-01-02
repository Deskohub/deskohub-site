import { describe, expect, test } from "bun:test";
import { randomBytes } from "node:crypto";
import { NexiOrderIdSchema } from "@deskohub/nexi";
import { testEmailAddress } from "@deskohub/test-email";
import {
  customerApiClientHeader,
  customerApiPathPrefix,
} from "@deskohub/workspace-customer-api";
import { customerAccountIdSchema } from "@deskohub/workspace-domain/features/account/customer-account";
import { Effect, Layer } from "effect";
import { WorkspaceDatabaseAdvisoryLock } from "../../db/postgres-advisory-lock";
import { makeRecordingWorkspaceDatabase } from "../../db/recording-database.test-utils";
import {
  PreviewTaskPublication,
  previewTaskPublication,
} from "../../shared/backend/queue/preview-task-publication";
import { makeMemoryRequestBudget } from "../../shared/backend/request-budget/memory-request-budget.test-utils";
import { withWorkspaceRequestContext } from "../../shared/backend/workspace-request-context";
import { containerWebHandlerHost } from "../../shared/container-web-handler";
import {
  PreviewExternalProviders,
  previewExternalProviders,
} from "../../shared/preview-external-providers";
import {
  bindingFor,
  observingConfig,
  runtimeFor,
  runtimeSettingsFor,
  type Settings,
} from "../../shared/preview-runtime.test-utils";
import { routerRequestContext } from "../../shared/router-request-context";
import { toWebHandler } from "../../shared/web-handler";
import { StandaloneBackendHost } from "../../standalone-backend-host";
import {
  ContainerAccountReaders,
  ContainerAuthGateway,
} from "../account/auth/container-auth";
import { CustomerRequestOrigins } from "../account/auth/customer-request-origins.service";
import { WorkspaceSessionAuthority } from "../account/auth/rpc-session";
import {
  type CustomerAccountSession,
  CustomerAuthentication,
} from "../account/backend/customer-authentication.service";
import {
  isInstalledPreviewSavedCardHost,
  withPreviewDisabledSavedCards,
} from "../account/backend/saved-card/preview-saved-card";
import {
  SavedCardError,
  SavedCardService,
} from "../account/backend/saved-card/saved-card.service";
import {
  forbidCheckoutNetwork,
  refusedCheckoutProviders,
  withNexiCredentials,
} from "../checkout/checkout-payment-host.test-utils";
import { ReviewAccounts } from "../review-accounts/backend/review-accounts.repository";
import { CustomerAccountContainerLayers } from "./customer-account-container-layers";
import { CustomerAccountLayers } from "./customer-account-layers";
import { makeWorkspaceCustomerApiLayer } from "./customer-api";
import { CustomerApiGatewayContainer } from "./customer-api-container";
import { CustomerApiGateway } from "./customer-api-gateway";
import { CustomerBookingContainerLayers } from "./customer-booking-container-layers";
import { CustomerPassContainerLayers } from "./customer-pass-container-layers";
import { CustomerReservationContainerLayers } from "./customer-reservation-container-layers";

forbidCheckoutNetwork();

const trustedOrigin = "https://workspace.deskohub.test";
const testAccountId = customerAccountIdSchema.make("preview-card-account-1");
const orderId = NexiOrderIdSchema.make("dhcard012345abcdef");
const contractId = "dh000000000001";

const accountCreatedAt = Temporal.Instant.from("2026-01-01T00:00:00Z");

const activeSession: CustomerAccountSession = {
  accountId: testAccountId,
  email: testEmailAddress("preview-saved-card"),
  deletionRequested: false,
  displayName: "Synthetic Customer",
  accountCreatedAt,
  accountUpdatedAt: accountCreatedAt,
  localePreference: "en-US",
};

const apiRequest = (
  method: "GET" | "POST",
  path: string,
  body?: Readonly<Record<string, string | boolean | undefined>>
): Request =>
  new Request(`${trustedOrigin}${customerApiPathPrefix}${path}`, {
    method,
    headers: {
      [customerApiClientHeader.name]: customerApiClientHeader.value,
      origin: trustedOrigin,
      ...(body !== undefined && { "content-type": "application/json" }),
    },
    ...(body !== undefined && { body: JSON.stringify(body) }),
  });

const emptyReaders = ContainerAccountReaders.fromAuthority(
  {
    listPasskeys: async () => [],
    getOAuthConsents: async () => [],
  },
  { find: () => Effect.succeedNone }
);

const makeContainerServices = async (linked: boolean) => {
  const database = await makeRecordingWorkspaceDatabase((sql) => {
    if (sql.includes('"request_budget_spends"') && /^select\b/i.test(sql)) {
      return [[0, null]];
    }
    return linked && sql.includes('"customer_accounts"') ? [["123456"]] : [];
  });
  const lock = Layer.succeed(
    WorkspaceDatabaseAdvisoryLock,
    WorkspaceDatabaseAdvisoryLock.make({
      client: database.db.$client,
      maxConnections: 2,
    })
  );
  const reviews = Layer.mock(ReviewAccounts, {
    isReviewAccount: () => Effect.succeed(false),
  });
  return {
    database,
    processServices: Layer.mergeAll(
      database.layer,
      lock,
      reviews,
      StandaloneBackendHost
    ),
  };
};

const buildContainerApi = async (options: {
  readonly settings: Settings;
  readonly marker: Layer.Layer<never>;
  readonly markerMode: "container-host" | "container-layers-build-only";
  readonly linked?: boolean;
  readonly session?: CustomerAccountSession | null;
}) => {
  const { processServices } = await makeContainerServices(
    options.linked ?? true
  );
  const config = observingConfig(
    withNexiCredentials({
      ...options.settings,
      POSTHOG_FEATURE_FLAG_OVERRIDES: JSON.stringify({
        saved_payment_methods: true,
      }),
    })
  );
  const session =
    options.session === undefined ? activeSession : options.session;

  const accountLayers =
    options.markerMode === "container-layers-build-only"
      ? CustomerAccountContainerLayers.pipe(
          Layer.provide(
            Layer.mergeAll(emptyReaders, processServices, options.marker)
          )
        )
      : CustomerAccountContainerLayers.pipe(
          Layer.provide(Layer.mergeAll(emptyReaders, processServices))
        );

  const host =
    options.markerMode === "container-host"
      ? await Effect.runPromise(
          containerWebHandlerHost.pipe(
            Effect.provide(Layer.merge(options.marker, config.layer))
          )
        )
      : { layer: Layer.empty, configuration: config.layer };

  const budget = makeMemoryRequestBudget();
  const services = Layer.mergeAll(
    accountLayers,
    Layer.succeed(CustomerAuthentication, {
      currentUser: Effect.succeed(session),
    }),
    CustomerRequestOrigins.fromAuthority({
      isTrustedOrigin: async (origin) => origin === trustedOrigin,
    }),
    budget.layer,
    CustomerBookingContainerLayers.pipe(Layer.provide(processServices)),
    CustomerReservationContainerLayers.pipe(Layer.provide(processServices)),
    CustomerPassContainerLayers.pipe(Layer.provide(processServices))
  );

  const requestContext = routerRequestContext((headers) =>
    withWorkspaceRequestContext(headers)
  );
  const handle = toWebHandler(
    makeWorkspaceCustomerApiLayer(requestContext).pipe(Layer.provide(services)),
    {
      ...host,
      memoMap: Layer.makeMemoMapUnsafe(),
    }
  );
  return { handle, observedConfigKeys: config.observedConfigKeys };
};

describe("withPreviewDisabledSavedCards", () => {
  test("constructs ordinary SavedCardService when no preview marker is installed", async () => {
    let builds = 0;
    const ordinary = Layer.effect(
      SavedCardService,
      Effect.sync(() => {
        builds += 1;
        return SavedCardService.of({
          listCards: () => Effect.succeed([]),
          startEnrollment: () => Effect.die("unused"),
          verifyEnrollment: () => Effect.succeed("confirmed"),
          cancelEnrollment: () => Effect.succeed("cancelled"),
          reconcileEnrollmentByOrderId: () => Effect.die("unused"),
          removeCard: () => Effect.void,
          prepareDeletion: Effect.void,
          deactivateAllForDeletion: Effect.void,
        });
      })
    );

    const cards = await Effect.runPromise(
      Effect.flatMap(SavedCardService, (service) =>
        service.listCards(testAccountId)
      ).pipe(Effect.provide(withPreviewDisabledSavedCards(ordinary)))
    );

    expect(cards).toEqual([]);
    expect(builds).toBe(1);
  });

  test("refuses ordinary SavedCardService construction for every preview marker shape", async () => {
    let builds = 0;
    const ordinary = Layer.effect(
      SavedCardService,
      Effect.suspend(() => {
        builds += 1;
        return Effect.die("ordinary SavedCardService must not be constructed");
      })
    );
    const runtime = runtimeFor(1878, "api");
    const binding = bindingFor(runtime);
    const markers: readonly Layer.Layer<never>[] = [
      previewExternalProviders({
        binding,
        role: "api",
        checkoutPayment: "mock",
      }),
      previewExternalProviders(undefined),
      previewTaskPublication(undefined),
      Reflect.apply(Layer.succeed, undefined, [
        PreviewExternalProviders,
        undefined,
      ]),
      Reflect.apply(Layer.succeed, undefined, [
        PreviewTaskPublication,
        undefined,
      ]),
    ];

    for (const marker of markers) {
      const outcome = await Effect.runPromise(
        Effect.result(
          Effect.service(SavedCardService).pipe(
            Effect.provide(
              withPreviewDisabledSavedCards(ordinary).pipe(
                Layer.provideMerge(marker)
              )
            )
          )
        )
      );
      expect(outcome._tag).toBe("Failure");
      if (outcome._tag === "Failure") {
        expect(outcome.failure).toBeInstanceOf(SavedCardError);
        expect(outcome.failure.code).toBe("unavailable");
      }
    }

    // Build-time-only marker detection also refuses without a runtime marker.
    const buildOnly = await Effect.runPromise(
      Effect.result(
        Effect.service(SavedCardService).pipe(
          Effect.provide(withPreviewDisabledSavedCards(ordinary, true))
        )
      )
    );
    expect(buildOnly._tag).toBe("Failure");
    if (buildOnly._tag === "Failure") {
      expect(buildOnly.failure).toBeInstanceOf(SavedCardError);
      expect(buildOnly.failure.code).toBe("unavailable");
    }

    expect(builds).toBe(0);
  });
});

describe("CustomerAccountContainerLayers installed preview saved cards", () => {
  test("never reads Nexi settings or constructs ordinary SavedCardService across all preview host shapes", async () => {
    const apiRuntime = runtimeFor(1878, "api");
    const apiSettings = runtimeSettingsFor(apiRuntime);
    const apiBinding = bindingFor(apiRuntime);
    const forgedExternal: Layer.Layer<PreviewExternalProviders> = Reflect.apply(
      Layer.succeed,
      undefined,
      [PreviewExternalProviders, undefined]
    );
    const forgedTask: Layer.Layer<PreviewTaskPublication> = Reflect.apply(
      Layer.succeed,
      undefined,
      [PreviewTaskPublication, undefined]
    );

    const cases: readonly {
      readonly settings: Settings;
      readonly marker: Layer.Layer<never>;
    }[] = [
      {
        settings: apiSettings,
        marker: previewExternalProviders({
          binding: apiBinding,
          role: "api",
          checkoutPayment: "mock",
        }),
      },
      ...refusedCheckoutProviders().map(({ settings, providers }) => ({
        settings,
        marker: providers,
      })),
      { settings: apiSettings, marker: forgedExternal },
      {
        settings: apiSettings,
        marker: previewTaskPublication(undefined),
      },
      { settings: apiSettings, marker: forgedTask },
    ];

    for (const { settings, marker } of cases) {
      for (const markerMode of [
        "container-host",
        "container-layers-build-only",
      ] as const) {
        const { handle, observedConfigKeys } = await buildContainerApi({
          settings,
          marker,
          markerMode,
        });

        const list = await handle(apiRequest("GET", "/account/saved-cards"));
        expect(list.status).toBe(200);
        expect(await list.json()).toEqual({ enabled: false, cards: [] });

        const start = await handle(
          apiRequest("POST", "/account/saved-cards/enrollments", {
            locale: "en-US",
            returnTarget: "native-app",
          })
        );
        expect(start.status).toBe(404);
        expect(await start.json()).toEqual({
          _tag: "CustomerSavedPaymentMethodsUnavailable",
        });

        const remove = await handle(
          apiRequest("POST", "/account/saved-cards/remove", { contractId })
        );
        expect(remove.status).toBe(404);
        expect(await remove.json()).toEqual({
          _tag: "CustomerSavedPaymentMethodsUnavailable",
        });

        for (const body of [{ orderId }, { orderId, cancelled: true }]) {
          const verified = await handle(
            apiRequest("POST", "/account/saved-cards/enrollments/verify", body)
          );
          expect(verified.status).toBe(503);
          expect(await verified.json()).toEqual({
            _tag: "CustomerServiceUnavailable",
          });
        }

        expect(
          [...observedConfigKeys].filter((key) => /^NEXI_/.test(key))
        ).toEqual([]);
      }
    }
  });

  test("preserves session and link refusal on verify in the container on an installed preview", async () => {
    const apiRuntime = runtimeFor(1878, "api");
    const marker = previewExternalProviders({
      binding: bindingFor(apiRuntime),
      role: "api",
      checkoutPayment: "mock",
    });
    const settings = runtimeSettingsFor(apiRuntime);

    const unlinked = await buildContainerApi({
      settings,
      marker,
      markerMode: "container-host",
      linked: false,
    });
    const unlinkedResponse = await unlinked.handle(
      apiRequest("POST", "/account/saved-cards/enrollments/verify", { orderId })
    );
    expect(unlinkedResponse.status).toBe(409);
    expect(await unlinkedResponse.json()).toEqual({
      _tag: "CustomerAccountLinkRequired",
      reason: "profile-missing",
    });
    expect(
      [...unlinked.observedConfigKeys].filter((key) => /^NEXI_/.test(key))
    ).toEqual([]);

    const signedOut = await buildContainerApi({
      settings,
      marker,
      markerMode: "container-host",
      session: null,
    });
    const signedOutResponse = await signedOut.handle(
      apiRequest("POST", "/account/saved-cards/enrollments/verify", { orderId })
    );
    expect(signedOutResponse.status).toBe(401);
    expect(await signedOutResponse.json()).toEqual({
      _tag: "CustomerSessionRequired",
    });
  });

  test("direct CustomerAccountContainerLayers.services.savedCards fails closed for both build-only and request-only markers", async () => {
    const apiRuntime = runtimeFor(1878, "api");
    const marker = previewExternalProviders({
      binding: bindingFor(apiRuntime),
      role: "api",
      checkoutPayment: "mock",
    });
    const config = observingConfig(
      withNexiCredentials(runtimeSettingsFor(apiRuntime))
    );
    const { processServices } = await makeContainerServices(true);
    const auth = Layer.succeed(CustomerAuthentication, {
      currentUser: Effect.succeed(activeSession),
    });

    // Build-only marker on CustomerAccountContainerLayers (not merged into caller context)
    const buildOnlyOutcome = await Effect.runPromise(
      Effect.result(
        Effect.gen(function* () {
          const { services, host } = yield* CustomerAccountLayers;
          expect(
            isInstalledPreviewSavedCardHost(yield* Effect.context<never>())
          ).toBe(false);
          expect(yield* host.savedCardsSupported).toBe(false);
          return yield* Effect.service(SavedCardService).pipe(
            Effect.provide(services.savedCards)
          );
        }).pipe(
          Effect.provide(
            Layer.mergeAll(
              CustomerAccountContainerLayers.pipe(
                Layer.provide(
                  Layer.mergeAll(emptyReaders, processServices, marker)
                )
              ),
              auth,
              config.layer
            )
          )
        )
      )
    );
    expect(buildOnlyOutcome._tag).toBe("Failure");
    if (buildOnlyOutcome._tag === "Failure") {
      expect(buildOnlyOutcome.failure).toBeInstanceOf(SavedCardError);
    }

    // Request-only marker provided when building services.savedCards
    const requestOnlyOutcome = await Effect.runPromise(
      Effect.result(
        Effect.gen(function* () {
          const { services } = yield* CustomerAccountLayers;
          return yield* Effect.service(SavedCardService).pipe(
            Effect.provide(services.savedCards.pipe(Layer.provideMerge(marker)))
          );
        }).pipe(
          Effect.provide(
            Layer.mergeAll(
              CustomerAccountContainerLayers.pipe(
                Layer.provide(Layer.mergeAll(emptyReaders, processServices))
              ),
              auth,
              config.layer
            )
          )
        )
      )
    );
    expect(requestOnlyOutcome._tag).toBe("Failure");
    if (requestOnlyOutcome._tag === "Failure") {
      expect(requestOnlyOutcome.failure).toBeInstanceOf(SavedCardError);
    }

    expect(
      [...config.observedConfigKeys].filter((key) => /^NEXI_/.test(key))
    ).toEqual([]);
  });

  test("CustomerApiGatewayContainer refuses saved cards on installed preview without reading Nexi settings", async () => {
    const apiRuntime = runtimeFor(1878, "api");
    const marker = previewExternalProviders({
      binding: bindingFor(apiRuntime),
      role: "api",
      checkoutPayment: "mock",
    });
    const config = observingConfig(
      withNexiCredentials({
        ...runtimeSettingsFor(apiRuntime),
        BETTER_AUTH_SECRETS: `1:${randomBytes(32).toString("base64url")}`,
        POSTHOG_FEATURE_FLAG_OVERRIDES: JSON.stringify({
          saved_payment_methods: true,
        }),
      })
    );
    const { processServices } = await makeContainerServices(true);
    const gateway = await Effect.runPromise(
      CustomerApiGateway.pipe(
        Effect.provide(
          CustomerApiGatewayContainer.pipe(
            Layer.provide(
              Layer.mergeAll(
                processServices,
                Layer.succeed(ContainerAuthGateway, {
                  publicOrigin: trustedOrigin,
                  handler: async () => new Response(null, { status: 404 }),
                  isTrustedOrigin: async (origin) => origin === trustedOrigin,
                }),
                Layer.succeed(ContainerAccountReaders, emptyReaders),
                Layer.succeed(WorkspaceSessionAuthority, {
                  getSession: async () => ({
                    user: {
                      id: testAccountId,
                      email: activeSession.email,
                      emailVerified: true,
                      name: "Synthetic Customer",
                      createdAt: new Date(accountCreatedAt.epochMilliseconds),
                      updatedAt: new Date(accountCreatedAt.epochMilliseconds),
                    },
                  }),
                }),
                marker,
                config.layer
              )
            )
          )
        )
      )
    );
    if (!gateway) throw new Error("expected CustomerApiGateway");

    const list = await gateway(apiRequest("GET", "/account/saved-cards"));
    expect(list.status).toBe(200);
    expect(await list.json()).toEqual({ enabled: false, cards: [] });

    const start = await gateway(
      apiRequest("POST", "/account/saved-cards/enrollments", {
        locale: "en-US",
        returnTarget: "native-app",
      })
    );
    expect(start.status).toBe(404);
    expect(await start.json()).toEqual({
      _tag: "CustomerSavedPaymentMethodsUnavailable",
    });

    const remove = await gateway(
      apiRequest("POST", "/account/saved-cards/remove", { contractId })
    );
    expect(remove.status).toBe(404);
    expect(await remove.json()).toEqual({
      _tag: "CustomerSavedPaymentMethodsUnavailable",
    });

    const verify = await gateway(
      apiRequest("POST", "/account/saved-cards/enrollments/verify", { orderId })
    );
    expect(verify.status).toBe(503);
    expect(await verify.json()).toEqual({
      _tag: "CustomerServiceUnavailable",
    });

    expect(
      [...config.observedConfigKeys].filter((key) => /^NEXI_/.test(key))
    ).toEqual([]);
  });

  test("observes whether preview markers survive into handler context versus build-only layers", async () => {
    const apiRuntime = runtimeFor(1878, "api");
    const marker = previewExternalProviders({
      binding: bindingFor(apiRuntime),
      role: "api",
      checkoutPayment: "mock",
    });
    const config = observingConfig(runtimeSettingsFor(apiRuntime));
    const observations = {
      containerHost: { build: false, handler: false },
      buildOnlyProvide: { build: false, handler: false },
    };

    const probe = async (mode: "containerHost" | "buildOnlyProvide") => {
      const { HttpRouter, HttpServerResponse } = await import("effect/http");
      const route = Layer.unwrap(
        Effect.map(Effect.context<never>(), (buildServices) => {
          observations[mode].build =
            isInstalledPreviewSavedCardHost(buildServices);
          return HttpRouter.add(
            "GET",
            "/probe",
            Effect.map(Effect.context<never>(), (handlerServices) => {
              observations[mode].handler =
                isInstalledPreviewSavedCardHost(handlerServices);
              return HttpServerResponse.empty();
            })
          );
        })
      );
      const host =
        mode === "containerHost"
          ? await Effect.runPromise(
              containerWebHandlerHost.pipe(
                Effect.provide(Layer.merge(marker, config.layer))
              )
            )
          : { layer: Layer.empty, configuration: config.layer };
      const handler = toWebHandler(
        mode === "buildOnlyProvide" ? route.pipe(Layer.provide(marker)) : route,
        { ...host, memoMap: Layer.makeMemoMapUnsafe() }
      );
      await handler(new Request(`${trustedOrigin}/probe`));
    };

    await probe("containerHost");
    await probe("buildOnlyProvide");

    expect(observations.containerHost).toEqual({ build: true, handler: true });
    expect(observations.buildOnlyProvide).toEqual({
      build: true,
      handler: false,
    });
  });
});

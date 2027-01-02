import { GoogleCalendarEventIdSchema } from "@deskohub/google-calendar";
import "@/shared/testing/workspace-test-env";
import "@/shared/polyfills/temporal";

import {
  afterAll,
  afterEach,
  beforeEach,
  describe,
  expect,
  mock,
  test,
} from "bun:test";
import { GoogleCalendarServiceMock } from "@deskohub/google-calendar/backend/service.mock";
import { withAmbientEnv } from "@deskohub/workspace-backend/shared/preview-runtime.test-utils";
import { previewApiRoutes } from "@deskohub/workspace-cloud-run/preview-api-routes";
import type { PreviewProofTarget } from "@deskohub/workspace-cloud-run/preview-proof-target";
import {
  ReservationPricingRpcs,
  ReservationPricingUnavailable,
  WorkspaceRpcSerialization,
} from "@deskohub/workspace-rpc";
import { Effect, Layer, Logger, Redacted, Schema } from "effect";
import { HttpRouter } from "effect/http";
import { type Rpc, type RpcGroup, RpcServer } from "effect/rpc";
import { TestClock } from "effect/testing";
import type { GlobalRelease } from "@/features/feature-flags/backend/global-release";
import { OfficeReleaseGate } from "@/features/office/backend/office-release-gate";
import { getCurrentWorkspaceDate } from "@/features/reservation/reservation-date";
import { TeamTableReleaseGate } from "@/features/team-table/backend/team-table-release-gate";
import * as googleCalendarConfigModule from "@/shared/backend/config/google-calendar.config";
import {
  originOf,
  syntheticDatabaseUrl,
} from "@/shared/rpc/preview-cache-receiver.test-utils";
import {
  bootWorld,
  recordsFor,
} from "@/shared/rpc/preview-frontend-bootstrap.test-utils";
import { withPreviewFrontendSession } from "@/shared/rpc/preview-frontend-request.server";
import {
  conflictingAmbientConfig,
  makeGate,
  requestFixtures,
} from "@/shared/rpc/preview-frontend-request.test-utils";
import { own, sibling } from "@/shared/rpc/preview-frontend-session.test-utils";
import {
  apiEnv,
  bindingFor,
  previewCallerLayer,
  previewPricingHostLayer,
} from "@/shared/rpc/preview-frontend-startup.test-utils";
import { recordNextCache } from "@/shared/testing/next-cache-recorder.test-utils";
import * as discountDefinitionRepositoryModule from "./discount-definition.repository";
import { DiscountDefinitionRepositoryMock } from "./discount-definition.repository.mock";
import { deriveOpaqueDiscountId } from "./opaque-discount-id";
import { storedDiscountIdSchema } from "./persistence-contracts";

const nextCache = recordNextCache();
mock.module("next/cache", () => nextCache.module);

const nextServer = await import("next/server");
mock.module("next/server", () => ({
  ...nextServer,
  connection: async () => undefined,
}));

let calendarSalesRelease: GlobalRelease = "on";
const loadGlobalRelease = mock(() => Promise.resolve(calendarSalesRelease));
mock.module("@/features/feature-flags/backend/global-release.server", () => ({
  loadGlobalRelease,
}));

// Track every attempt to build website DB or Google Calendar config/providers.
let localDbBuilds = 0;
let localGoogleCalendarBuilds = 0;
let localCalendarResourceConfigBuilds = 0;
let localCalendarListCalls = 0;
let localDefinitionLoads = 0;
let allowLocalProviders = false;

const { WorkspaceDatabase } = await import("@/db/database.service");
const { makeRecordingWorkspaceDatabase } = await import(
  "@/shared/testing/workspace-recording-database.test-utils"
);
const recordedDatabase = await makeRecordingWorkspaceDatabase();
const originalDatabaseLayer = WorkspaceDatabase.Default;
WorkspaceDatabase.Default = Layer.unwrap(
  Effect.suspend(() => {
    localDbBuilds += 1;
    if (!allowLocalProviders) {
      return Effect.die(
        new Error("Website database must not initialize on installed previews")
      );
    }
    return Effect.succeed(recordedDatabase.layer);
  })
);

const sharedDiscountId = Schema.decodeUnknownSync(storedDiscountIdSchema)(
  "019bfe6e-8ef0-7def-8b16-55cfbc82edb7"
);
const secondDiscountId = Schema.decodeUnknownSync(storedDiscountIdSchema)(
  "019bfe6e-8ef0-7def-8b16-55cfbc82edb8"
);

const todayDate = getCurrentWorkspaceDate();
const bookingDate = todayDate.toString();
const tomorrowDate = todayDate.add({ days: 1 }).toString();
const yesterdayDate = todayDate.subtract({ days: 1 }).toString();

const pragueStartIso = (date: string) =>
  Temporal.PlainDate.from(date)
    .toZonedDateTime({ timeZone: "Europe/Prague" })
    .toInstant()
    .toString();

const saleWindow = (startDate: string, endDate: string) => {
  const startsAt = Temporal.PlainDate.from(startDate)
    .toZonedDateTime({ timeZone: "Europe/Prague" })
    .toInstant();
  const expiresAt = Temporal.PlainDate.from(endDate)
    .toZonedDateTime({ timeZone: "Europe/Prague" })
    .toInstant();
  return {
    startsAt: startsAt.toString(),
    expiresAt: expiresAt.toString(),
    countdownStartsAt: expiresAt.subtract({ hours: 24 }).toString(),
    lastDay: Temporal.PlainDate.from(endDate).subtract({ days: 1 }).toString(),
  };
};

const activeWindow = saleWindow(bookingDate, tomorrowDate);
const expiredWindow = saleWindow(yesterdayDate, bookingDate);

mock.module("@/shared/backend/config/google-calendar.config", () => ({
  ...googleCalendarConfigModule,
  WorkspaceGoogleCalendarLayer: Layer.unwrap(
    Effect.suspend(() => {
      localGoogleCalendarBuilds += 1;
      if (!allowLocalProviders) {
        return Effect.die(
          new Error(
            "Website Google Calendar must not initialize on installed previews"
          )
        );
      }
      return Effect.succeed(
        GoogleCalendarServiceMock({
          listEvents: () => {
            localCalendarListCalls += 1;
            return Effect.succeed([
              {
                id: GoogleCalendarEventIdSchema.make("ordinary-local-event"),
                summary: "Ordinary operator title",
                description: sharedDiscountId,
                start: { date: bookingDate },
                end: { date: tomorrowDate },
              },
            ]);
          },
        })
      );
    })
  ),
  CalendarResourceConfigLive: Layer.effect(
    googleCalendarConfigModule.CalendarResourceConfig,
    Effect.suspend(() => {
      localCalendarResourceConfigBuilds += 1;
      if (!allowLocalProviders) {
        return Effect.die(
          new Error(
            "Website Calendar resource config must not initialize on installed previews"
          )
        );
      }
      return Effect.succeed({
        salesCalendarId: Schema.decodeUnknownSync(
          googleCalendarConfigModule.salesCalendarIdSchema
        )("ordinary-local-sales-calendar"),
        workspaceLimitationsCalendarId: Schema.decodeUnknownSync(
          googleCalendarConfigModule.workspaceLimitationsCalendarIdSchema
        )("ordinary-local-limitations-calendar"),
      });
    })
  ),
}));

mock.module("./discount-definition.repository", () => ({
  ...discountDefinitionRepositoryModule,
  DiscountDefinitionRepository: class extends discountDefinitionRepositoryModule.DiscountDefinitionRepository {
    static override Default = Layer.unwrap(
      Effect.suspend(() => {
        if (!allowLocalProviders) {
          return Effect.die(
            new Error(
              "Website discount repository must not initialize on installed previews"
            )
          );
        }
        return Effect.succeed(
          DiscountDefinitionRepositoryMock({
            loadById: ({ discountId }) => {
              localDefinitionLoads += 1;
              return Effect.succeed({
                id: discountId,
                labels: {
                  "en-US": "Ordinary website sale",
                  "cs-CZ": "Běžná sleva webu",
                },
                adjustment: { kind: "percentage", basisPoints: 1000 },
                products: [{ kind: "cowork" }],
              });
            },
          })
        );
      })
    );
  },
}));

const { DiscountReleaseGateService } = await import(
  "./discount-release-gate.service"
);
const originalGatesLive = DiscountReleaseGateService.Live;
let visitorCalendarSalesEnabled = true;
DiscountReleaseGateService.Live = Layer.succeed(DiscountReleaseGateService, {
  evaluate: () =>
    Effect.sync(() => ({
      calendarSales: visitorCalendarSalesEnabled,
      customerDiscounts: true,
      discountCodes: true,
    })),
});

const { loadCalendarDiscountSource, calendarDiscountSourceTag } = await import(
  "./calendar-discount-source.server"
);
const { discoverActivePublicSales, getActivePublicSales } = await import(
  "./active-public-sales.server"
);
const { getActiveLandingPageSaleBanner } = await import(
  "@/features/landing-page/landing-page-sale-banner.server"
);

const missingLocalCredentials = {
  DATABASE_URL: undefined,
  GOOGLE_CALENDAR_PRIVATE_KEY: undefined,
  GOOGLE_CALENDAR_SALES_ID: undefined,
  GOOGLE_CALENDAR_SERVICE_ACCOUNT_EMAIL: undefined,
  GOOGLE_CALENDAR_WORKSPACE_LIMITATIONS_ID: undefined,
} as const;

type PreviewSale = {
  readonly calendarId: string;
  readonly eventReference: string;
  readonly occurrenceReference: string;
  readonly occurrenceDate: string;
  readonly discountId: string;
  readonly startsAt: string;
  readonly expiresAt: string;
  readonly countdownStartsAt: string;
  readonly lastDay: string;
};

type PreviewDefinition = {
  readonly id: string;
  readonly labels: { readonly "cs-CZ": string; readonly "en-US": string };
  readonly adjustment:
    | { readonly kind: "percentage"; readonly basisPoints: number }
    | {
        readonly kind: "fixed";
        readonly amount: {
          readonly value: number;
          readonly exponent: number;
          readonly currency: string;
        };
      };
  readonly products: readonly (
    | { readonly kind: "cowork" }
    | { readonly kind: "meeting-room" }
    | { readonly kind: "office" }
    | { readonly kind: "table" }
  )[];
};

const makePreviewSale = (
  tag: string,
  overrides: Partial<PreviewSale> = {}
): PreviewSale => ({
  calendarId: `${tag}-sales-calendar`,
  eventReference: `${tag}-event`,
  occurrenceReference: `${tag}-sales-calendar:${tag}-event`,
  occurrenceDate: bookingDate,
  discountId: sharedDiscountId,
  ...activeWindow,
  ...overrides,
});

const makePreviewDefinition = (
  tag: string,
  overrides: Partial<PreviewDefinition> = {}
): PreviewDefinition => ({
  id: sharedDiscountId,
  labels: {
    "en-US": `${tag} synthetic preview sale`,
    "cs-CZ": `${tag} syntetická náhledová sleva`,
  },
  adjustment: { kind: "percentage", basisPoints: 2000 },
  products: [{ kind: "cowork" }],
  ...overrides,
});

interface PreviewPricingApiOptions {
  readonly calendarSales?: (input: {
    readonly bookingDate: string;
  }) => Effect.Effect<
    { readonly sales: readonly PreviewSale[]; readonly complete: boolean },
    ReservationPricingUnavailable
  >;
  readonly calendarDefinitions?: (input: {
    readonly ids: readonly string[];
  }) => Effect.Effect<
    {
      readonly definitions: readonly PreviewDefinition[];
      readonly complete: boolean;
    },
    ReservationPricingUnavailable
  >;
  readonly calendarDiscounts?: (input: {
    readonly bookingDate: string;
  }) => Effect.Effect<
    {
      readonly sales: readonly {
        readonly sale: PreviewSale;
        readonly definition: PreviewDefinition;
      }[];
      readonly complete: boolean;
    },
    ReservationPricingUnavailable
  >;
  readonly legacyMode?: "no-calendar-sales" | "no-calendar-definitions";
}

const emptySales: readonly PreviewSale[] = [];
const emptyDefinitions: readonly PreviewDefinition[] = [];
const emptyDiscounts: readonly {
  readonly sale: PreviewSale;
  readonly definition: PreviewDefinition;
}[] = [];

const { disposables, openBootSession } = requestFixtures();

const openPricingPreview = async (
  target: PreviewProofTarget,
  options: PreviewPricingApiOptions
) => {
  const calls: Array<{ readonly method: string; readonly payload: unknown }> =
    [];

  const defaultSales = () =>
    Effect.succeed({ sales: emptySales, complete: true });
  const defaultDefinitions = () =>
    Effect.succeed({
      definitions: emptyDefinitions,
      complete: true,
    });
  const defaultDiscounts = () =>
    Effect.succeed({
      sales: emptyDiscounts,
      complete: true,
    });

  const rpcLayer = (path: `/${string}`) => {
    const handlers = ReservationPricingRpcs.toLayer(
      ReservationPricingRpcs.of({
        "ReservationPricing.advertisement": () =>
          Effect.fail(new ReservationPricingUnavailable()),
        "ReservationPricing.previewCode": () =>
          Effect.fail(new ReservationPricingUnavailable()),
        "ReservationPricing.advertisedPrices": () =>
          Effect.fail(new ReservationPricingUnavailable()),
        "ReservationPricing.calendarSales": (payload) => {
          calls.push({ method: "calendarSales", payload });
          return (options.calendarSales ?? defaultSales)(payload);
        },
        "ReservationPricing.calendarDefinitions": (payload) => {
          calls.push({ method: "calendarDefinitions", payload });
          return (options.calendarDefinitions ?? defaultDefinitions)(payload);
        },
        "ReservationPricing.calendarDiscounts": (payload) => {
          calls.push({ method: "calendarDiscounts", payload });
          return (options.calendarDiscounts ?? defaultDiscounts)(payload);
        },
      })
    );
    // Older APIs still serve the combined read. Drop the newer methods
    // from the server's published group, keeping the real wire schemas.
    const combinedOnly = ReservationPricingRpcs.omit(
      "ReservationPricing.calendarDefinitions"
    );
    const serve = <Rpcs extends Rpc.Any>(group: RpcGroup.RpcGroup<Rpcs>) =>
      RpcServer.layerHttp({
        group,
        path,
        protocol: "http",
        disableFatalDefects: true,
      });
    const pricingServer = () => {
      switch (options.legacyMode) {
        case "no-calendar-sales":
          return serve(combinedOnly.omit("ReservationPricing.calendarSales"));
        case "no-calendar-definitions":
          return serve(combinedOnly);
        default:
          return serve(ReservationPricingRpcs);
      }
    };
    return pricingServer().pipe(
      Layer.provide(
        Layer.mergeAll(
          previewCallerLayer,
          previewPricingHostLayer,
          handlers,
          WorkspaceRpcSerialization
        )
      )
    );
  };

  const server = HttpRouter.toWebHandler(
    previewApiRoutes(
      {
        expected: target,
        env: apiEnv(target),
        databaseUrl: Redacted.make(syntheticDatabaseUrl),
      },
      rpcLayer
    ),
    { disableLogger: true }
  );
  disposables.push(() => server.dispose());

  const records = recordsFor(bindingFor(own), bindingFor(sibling));
  const world = bootWorld(target, records);
  world.provider.answer = (request) => server.handler(request);
  const { session, close } = await openBootSession(
    world,
    world.dependencies,
    conflictingAmbientConfig
  );
  const origin = originOf(target);
  const run = <A>(fn: () => Promise<A>) =>
    withPreviewFrontendSession(session, new Request(`${origin}/en-US`), fn);
  return { world, session, close, origin, calls, run };
};

const expectNoLocalProviderInitialization = () => {
  expect(localDbBuilds).toBe(0);
  expect(localGoogleCalendarBuilds).toBe(0);
  expect(localCalendarResourceConfigBuilds).toBe(0);
  expect(localCalendarListCalls).toBe(0);
  expect(localDefinitionLoads).toBe(0);
};

const bannerGates = Layer.mergeAll(
  OfficeReleaseGate.fromDecision(true),
  TeamTableReleaseGate.fromDecision(false)
);

afterAll(() => {
  WorkspaceDatabase.Default = originalDatabaseLayer;
  DiscountReleaseGateService.Live = originalGatesLive;
});

beforeEach(() => {
  calendarSalesRelease = "on";
  visitorCalendarSalesEnabled = true;
  allowLocalProviders = false;
  localDbBuilds = 0;
  localGoogleCalendarBuilds = 0;
  localCalendarResourceConfigBuilds = 0;
  localCalendarListCalls = 0;
  localDefinitionLoads = 0;
  loadGlobalRelease.mockClear();
  nextCache.clear();
});

afterEach(() => {
  allowLocalProviders = false;
});

describe("installed paired public sale banner discovery and calendar source", () => {
  test("two interleaved installed previews return distinct synthetic sales with no local credentials and skip Next cache", async () => {
    const syncAfterSales = makeGate();

    const ownActiveSale = makePreviewSale("own");
    const ownExpiredSale = makePreviewSale("own-expired", {
      eventReference: "own-expired-event",
      occurrenceReference: "own-sales-calendar:own-expired-event",
      occurrenceDate: yesterdayDate,
      discountId: secondDiscountId,
      ...expiredWindow,
    });
    const ownDefinition = makePreviewDefinition("Own", {
      adjustment: { kind: "percentage", basisPoints: 2000 },
      products: [{ kind: "cowork" }],
    });
    const ownExpiredDefinition = makePreviewDefinition("OwnExpired", {
      id: secondDiscountId,
      adjustment: { kind: "percentage", basisPoints: 5000 },
      products: [{ kind: "office" }],
    });

    // Deliberately reuse the exact same bookingDate and discountId UUID on
    // the sibling preview to prove neither sales nor definitions are shared.
    const siblingActiveSale = makePreviewSale("sibling");
    const siblingDefinition = makePreviewDefinition("Sibling", {
      adjustment: { kind: "percentage", basisPoints: 3500 },
      products: [{ kind: "meeting-room" }],
    });

    const ownPreview = await openPricingPreview(own, {
      calendarSales: () =>
        Effect.promise(async () => {
          await syncAfterSales();
          return {
            sales: [ownActiveSale, ownExpiredSale],
            complete: true,
          };
        }),
      calendarDefinitions: ({ ids }) =>
        Effect.succeed({
          definitions: [ownDefinition, ownExpiredDefinition].filter((def) =>
            ids.includes(def.id)
          ),
          complete: true,
        }),
    });

    const siblingPreview = await openPricingPreview(sibling, {
      calendarSales: () =>
        Effect.promise(async () => {
          await syncAfterSales();
          return {
            sales: [siblingActiveSale],
            complete: true,
          };
        }),
      calendarDefinitions: ({ ids }) =>
        Effect.succeed({
          definitions: [siblingDefinition].filter((def) =>
            ids.includes(def.id)
          ),
          complete: true,
        }),
    });

    const [ownResult, siblingResult] = await withAmbientEnv(
      missingLocalCredentials,
      () =>
        Promise.all([
          ownPreview.run(async () => ({
            salesEn: await Effect.runPromise(
              getActivePublicSales({ locale: "en-US" })
            ),
            salesCs: await Effect.runPromise(
              getActivePublicSales({ locale: "cs-CZ" })
            ),
            banner: await Effect.runPromise(
              getActiveLandingPageSaleBanner({ locale: "en-US" }).pipe(
                Effect.provide(bannerGates)
              )
            ),
          })),
          siblingPreview.run(async () => ({
            salesEn: await Effect.runPromise(
              getActivePublicSales({ locale: "en-US" })
            ),
            salesCs: await Effect.runPromise(
              getActivePublicSales({ locale: "cs-CZ" })
            ),
            banner: await Effect.runPromise(
              getActiveLandingPageSaleBanner({ locale: "en-US" }).pipe(
                Effect.provide(bannerGates)
              )
            ),
          })),
        ])
    );

    // Own preview receives only its bookable sale (expired sale filtered out).
    expect(ownResult.salesEn).toEqual([
      {
        discount: {
          id: deriveOpaqueDiscountId({
            providerNamespace: "google-calendar-sales",
            providerReference: ownActiveSale.occurrenceReference,
          }),
          label: "Own synthetic preview sale",
          staffLabel: "Own syntetická náhledová sleva",
          adjustment: { kind: "percentage", basisPoints: 2000 },
          expiresAt: activeWindow.expiresAt,
          countdownStartsAt: activeWindow.countdownStartsAt,
        },
        products: [{ kind: "cowork" }],
      },
    ]);
    expect(ownResult.salesCs[0]?.discount.label).toBe(
      "Own syntetická náhledová sleva"
    );
    expect(ownResult.banner).toMatchObject({
      adjustmentKind: "percentage",
      href: "/en-US/reservation/cowork",
      label: expect.objectContaining({ title: "Own synthetic preview sale" }),
    });

    // Sibling preview receives its own distinct definition for the same UUID.
    expect(siblingResult.salesEn).toEqual([
      {
        discount: {
          id: deriveOpaqueDiscountId({
            providerNamespace: "google-calendar-sales",
            providerReference: siblingActiveSale.occurrenceReference,
          }),
          label: "Sibling synthetic preview sale",
          staffLabel: "Sibling syntetická náhledová sleva",
          adjustment: { kind: "percentage", basisPoints: 3500 },
          expiresAt: activeWindow.expiresAt,
          countdownStartsAt: activeWindow.countdownStartsAt,
        },
        products: [{ kind: "meeting-room" }],
      },
    ]);
    expect(siblingResult.salesCs[0]?.discount.label).toBe(
      "Sibling syntetická náhledová sleva"
    );
    expect(siblingResult.banner).toMatchObject({
      adjustmentKind: "percentage",
      href: "/en-US/reservation/meeting-room",
      label: expect.objectContaining({
        title: "Sibling synthetic preview sale",
      }),
    });

    // Neither preview touched the shared Next cache or local DB/Calendar.
    expect(nextCache.calls).toEqual([]);
    expectNoLocalProviderInitialization();

    // Both previews used split RPCs with authenticated private envelopes and never hit legacy combined RPC.
    expect(ownPreview.calls.map(({ method }) => method)).toContain(
      "calendarSales"
    );
    expect(ownPreview.calls.map(({ method }) => method)).toContain(
      "calendarDefinitions"
    );
    expect(ownPreview.calls.map(({ method }) => method)).not.toContain(
      "calendarDiscounts"
    );
    expect(siblingPreview.calls.map(({ method }) => method)).toContain(
      "calendarSales"
    );
    expect(siblingPreview.calls.map(({ method }) => method)).toContain(
      "calendarDefinitions"
    );
    expect(siblingPreview.calls.map(({ method }) => method)).not.toContain(
      "calendarDiscounts"
    );
    expect(
      ownPreview.world.envelopes.every(
        (env) => env.bound && env.privateRequest && env.authorized
      )
    ).toBe(true);
    expect(
      siblingPreview.world.envelopes.every(
        (env) => env.bound && env.privateRequest && env.authorized
      )
    ).toBe(true);
  });

  test("stale installed requests skip Next cache, fail closed, and never fall back to cached ordinary results or local providers", async () => {
    const ownPreview = await openPricingPreview(own, {
      calendarSales: () =>
        Effect.succeed({
          sales: [makePreviewSale("own")],
          complete: true,
        }),
      calendarDefinitions: () =>
        Effect.succeed({
          definitions: [makePreviewDefinition("Own")],
          complete: true,
        }),
    });

    // Capture a stale installed request scope whose request already finished.
    const releaseStale = Promise.withResolvers<void>();
    let staleReadPromise:
      | Promise<{
          readonly sourceRejected: boolean;
          readonly discoverRejected: boolean;
          readonly publicSales: readonly unknown[];
        }>
      | undefined;

    await ownPreview.run(async () => {
      staleReadPromise = releaseStale.promise.then(async () => {
        const sourceRejected = await loadCalendarDiscountSource(bookingDate)
          .then(() => false)
          .catch(() => true);
        const discoverRejected = await Effect.runPromise(
          discoverActivePublicSales({ locale: "en-US" })
        )
          .then(() => false)
          .catch(() => true);
        const publicSales = await Effect.runPromise(
          getActivePublicSales({ locale: "en-US" })
        );
        return { sourceRejected, discoverRejected, publicSales };
      });
    });

    await withAmbientEnv(missingLocalCredentials, async () => {
      releaseStale.resolve();
      const staleResult = await staleReadPromise;
      expect(staleResult).toEqual({
        sourceRejected: true,
        discoverRejected: true,
        publicSales: [],
      });
    });

    expect(ownPreview.calls).toEqual([]);
    expect(nextCache.calls).toEqual([]);
    expectNoLocalProviderInitialization();

    // Closing a preview session mid-flight between calendarSales and calendarDefinitions
    // fails authorization without retrying calendarDiscounts or touching Next cache.
    const midFlight = await openPricingPreview(own, {
      calendarSales: () =>
        Effect.promise(async () => {
          await midFlight.close();
          return {
            sales: [makePreviewSale("midflight")],
            complete: true,
          };
        }),
      calendarDefinitions: () =>
        Effect.succeed({
          definitions: [makePreviewDefinition("Midflight")],
          complete: true,
        }),
      calendarDiscounts: () =>
        Effect.succeed({
          sales: [
            {
              sale: makePreviewSale("midflight"),
              definition: makePreviewDefinition("Midflight"),
            },
          ],
          complete: true,
        }),
    });

    await withAmbientEnv(missingLocalCredentials, async () => {
      await expect(
        midFlight.run(() => loadCalendarDiscountSource(bookingDate))
      ).rejects.toThrow();
    });

    expect(midFlight.calls.map(({ method }) => method)).toEqual([
      "calendarSales",
    ]);
    expect(nextCache.calls).toEqual([]);
    expectNoLocalProviderInitialization();
  });

  test("preserves older API fallback for unsupported calendarSales or calendarDefinitions only", async () => {
    const legacySale = makePreviewSale("legacy");
    const legacyDefinition = makePreviewDefinition("Legacy", {
      adjustment: { kind: "percentage", basisPoints: 1500 },
      products: [{ kind: "cowork" }],
    });

    // Case 1: older API lacks calendarSales.
    const noSalesPreview = await openPricingPreview(own, {
      legacyMode: "no-calendar-sales",
      calendarDiscounts: () =>
        Effect.succeed({
          sales: [{ sale: legacySale, definition: legacyDefinition }],
          complete: true,
        }),
    });

    // Case 2: older API has calendarSales but lacks calendarDefinitions.
    const noDefsPreview = await openPricingPreview(sibling, {
      legacyMode: "no-calendar-definitions",
      calendarSales: () =>
        Effect.succeed({
          sales: [legacySale],
          complete: true,
        }),
      calendarDiscounts: () =>
        Effect.succeed({
          sales: [{ sale: legacySale, definition: legacyDefinition }],
          complete: true,
        }),
    });

    const { fromNoSales, fromNoDefs } = await withAmbientEnv(
      missingLocalCredentials,
      async () => ({
        fromNoSales: await noSalesPreview.run(() =>
          Effect.runPromise(discoverActivePublicSales({ locale: "en-US" }))
        ),
        fromNoDefs: await noDefsPreview.run(() =>
          Effect.runPromise(discoverActivePublicSales({ locale: "en-US" }))
        ),
      })
    );

    expect(fromNoSales.complete).toBe(true);
    expect(fromNoSales.activeSales[0]?.discount.label).toBe(
      "Legacy synthetic preview sale"
    );
    expect(noSalesPreview.calls.map(({ method }) => method)).toEqual([
      "calendarDiscounts",
    ]);

    expect(fromNoDefs.complete).toBe(true);
    expect(fromNoDefs.activeSales[0]?.discount.label).toBe(
      "Legacy synthetic preview sale"
    );
    expect(noDefsPreview.calls.map(({ method }) => method)).toEqual([
      "calendarSales",
      "calendarDiscounts",
    ]);

    expect(nextCache.calls).toEqual([]);
    expectNoLocalProviderInitialization();
  });

  test("does not retry calendarDiscounts on provider failure and preserves partial and empty reads", async () => {
    const failingPreview = await openPricingPreview(own, {
      calendarSales: () =>
        Effect.succeed({
          sales: [makePreviewSale("failing")],
          complete: true,
        }),
      calendarDefinitions: () =>
        Effect.fail(new ReservationPricingUnavailable()),
      calendarDiscounts: () =>
        Effect.succeed({
          sales: [
            {
              sale: makePreviewSale("failing"),
              definition: makePreviewDefinition("Failing"),
            },
          ],
          complete: true,
        }),
    });

    const logMessages: unknown[] = [];
    const logger = Logger.make((options) => {
      logMessages.push(
        Array.isArray(options.message) ? options.message[0] : options.message
      );
    });

    await withAmbientEnv(missingLocalCredentials, async () => {
      await expect(
        failingPreview.run(() => loadCalendarDiscountSource(bookingDate))
      ).rejects.toThrow();

      await expect(
        failingPreview.run(() =>
          Effect.runPromise(
            discoverActivePublicSales({ locale: "en-US" }).pipe(
              Effect.provide(Logger.layer([logger]))
            )
          )
        )
      ).rejects.toThrow();

      const publicSales = await failingPreview.run(() =>
        Effect.runPromise(getActivePublicSales({ locale: "en-US" }))
      );
      expect(publicSales).toEqual([]);
    });

    expect(failingPreview.calls.map(({ method }) => method)).not.toContain(
      "calendarDiscounts"
    );
    expect(logMessages.length).toBeGreaterThan(0);

    // Partial definitions and empty calendar on installed previews.
    const partialPreview = await openPricingPreview(sibling, {
      calendarSales: ({ bookingDate: requestedDate }) =>
        requestedDate === bookingDate
          ? Effect.succeed({
              sales: [
                makePreviewSale("partial"),
                makePreviewSale("missing", {
                  eventReference: "missing-event",
                  occurrenceReference: "partial-sales-calendar:missing-event",
                  discountId: secondDiscountId,
                }),
              ],
              complete: true,
            })
          : Effect.succeed({ sales: [], complete: true }),
      calendarDefinitions: () =>
        Effect.succeed({
          definitions: [makePreviewDefinition("Partial")],
          complete: false,
        }),
    });

    const { partial, empty } = await withAmbientEnv(
      missingLocalCredentials,
      async () => ({
        partial: await partialPreview.run(() =>
          Effect.runPromise(discoverActivePublicSales({ locale: "en-US" }))
        ),
        empty: await partialPreview.run(() =>
          loadCalendarDiscountSource(tomorrowDate)
        ),
      })
    );

    expect(partial.complete).toBe(false);
    expect(partial.activeSales).toHaveLength(1);
    expect(partial.activeSales[0]?.discount.label).toBe(
      "Partial synthetic preview sale"
    );
    expect(empty).toEqual({ sales: [], complete: true });
    expect(
      partialPreview.calls.filter(
        ({ method }) => method === "calendarDefinitions"
      )
    ).toHaveLength(1);

    expect(nextCache.calls).toEqual([]);
    expectNoLocalProviderInitialization();
  });

  test("preserves calendar sales eligibility boundaries at the exact Prague instant", async () => {
    const fixedDate = "2026-07-14";
    const fixedWindow = saleWindow("2026-07-14", "2026-07-15");
    const timedPreview = await openPricingPreview(own, {
      calendarSales: () =>
        Effect.succeed({
          sales: [
            makePreviewSale("timed", {
              occurrenceDate: fixedDate,
              ...fixedWindow,
            }),
          ],
          complete: true,
        }),
      calendarDefinitions: () =>
        Effect.succeed({
          definitions: [makePreviewDefinition("Timed")],
          complete: true,
        }),
    });

    const insideMillis = Temporal.Instant.from(
      pragueStartIso("2026-07-14")
    ).epochMilliseconds;
    const expiredMillis = Temporal.Instant.from(
      pragueStartIso("2026-07-15")
    ).epochMilliseconds;

    const { inside, atExpiry } = await withAmbientEnv(
      missingLocalCredentials,
      async () => ({
        inside: await timedPreview.run(() =>
          Effect.runPromise(
            Effect.gen(function* () {
              yield* TestClock.setTime(insideMillis);
              return yield* discoverActivePublicSales({ locale: "en-US" });
            }).pipe(Effect.provide(TestClock.layer()))
          )
        ),
        atExpiry: await timedPreview.run(() =>
          Effect.runPromise(
            Effect.gen(function* () {
              yield* TestClock.setTime(expiredMillis);
              return yield* discoverActivePublicSales({ locale: "en-US" });
            }).pipe(Effect.provide(TestClock.layer()))
          )
        ),
      })
    );

    expect(inside.complete).toBe(true);
    expect(inside.activeSales).toHaveLength(1);
    expect(inside.activeSales[0]?.discount.label).toBe(
      "Timed synthetic preview sale"
    );
    expect(atExpiry.complete).toBe(true);
    expect(atExpiry.activeSales).toEqual([]);
    expect(nextCache.calls).toEqual([]);
    expectNoLocalProviderInitialization();
  });

  test("keeps release gates in place on installed previews and preserves ordinary cached discovery outside them", async () => {
    const gatedPreview = await openPricingPreview(own, {
      calendarSales: () =>
        Effect.succeed({
          sales: [makePreviewSale("gated")],
          complete: true,
        }),
      calendarDefinitions: () =>
        Effect.succeed({
          definitions: [makePreviewDefinition("Gated")],
          complete: true,
        }),
    });

    calendarSalesRelease = "off";
    const whenGlobalOff = await withAmbientEnv(missingLocalCredentials, () =>
      gatedPreview.run(() =>
        Effect.runPromise(getActivePublicSales({ locale: "en-US" }))
      )
    );
    expect(whenGlobalOff).toEqual([]);

    calendarSalesRelease = "undecided";
    visitorCalendarSalesEnabled = false;
    const whenVisitorOff = await withAmbientEnv(missingLocalCredentials, () =>
      gatedPreview.run(() =>
        Effect.runPromise(getActivePublicSales({ locale: "en-US" }))
      )
    );
    expect(whenVisitorOff).toEqual([]);
    expect(gatedPreview.calls).toEqual([]);
    expect(nextCache.calls).toEqual([]);
    expectNoLocalProviderInitialization();

    // Outside any installed preview scope, ordinary cached discovery still runs
    // with the expected Next cache lifetimes and tags.
    allowLocalProviders = true;
    calendarSalesRelease = "on";
    visitorCalendarSalesEnabled = true;

    const ordinary = await Effect.runPromise(
      discoverActivePublicSales({ locale: "en-US" })
    );
    expect(ordinary.complete).toBe(true);
    expect(ordinary.activeSales).toHaveLength(1);
    expect(ordinary.activeSales[0]?.discount.label).toBe(
      "Ordinary website sale"
    );
    expect(nextCache.calls).toEqual([
      { cacheLife: { revalidate: 21600, expire: 28800 } },
      { cacheTag: [calendarDiscountSourceTag] },
      { cacheLife: "advertisedPricingSources" },
      { cacheTag: [calendarDiscountSourceTag] },
    ]);
    expect(localCalendarListCalls).toBe(1);
    expect(localDefinitionLoads).toBe(1);
  });
});

import { GoogleCalendarEventIdSchema } from "@deskohub/google-calendar";
import "@/shared/testing/workspace-test-env";
import "@/shared/polyfills/temporal";

import { beforeEach, describe, expect, test } from "bun:test";
import { inspect } from "node:util";
import { DotyposServiceMock } from "@deskohub/dotypos/backend/service.mock";
import { GoogleCalendarServiceMock } from "@deskohub/google-calendar/backend/service.mock";
import { makeRecordingAdvisoryLock } from "@deskohub/workspace-backend/db/postgres-advisory-lock.test-utils";
import {
  makeRecordingWorkspaceDatabase,
  rowValues,
} from "@deskohub/workspace-backend/db/recording-database.test-utils";
import { discounts } from "@deskohub/workspace-backend/db/schema";
import { openAdvertisedPriceState } from "@deskohub/workspace-backend/features/checkout/backend/checkout/advertised-price-state";
import {
  onlyReleased,
  releasedWhile,
} from "@deskohub/workspace-backend/features/feature-flags/backend/fixed-release-switches.test-utils";
import { ReservationPricingRpcHandlers } from "@deskohub/workspace-backend/features/reservation/pricing-rpc-handlers";
import { previewTaskPublication } from "@deskohub/workspace-backend/shared/backend/queue/preview-task-publication";
import {
  CalendarResourceConfig,
  CalendarResourceConfigSchema,
} from "@deskohub/workspace-backend/shared/calendar-resource-config";
import { previewExternalProviders } from "@deskohub/workspace-backend/shared/preview-external-providers";
import { installedPreviewStatement } from "@deskohub/workspace-backend/shared/preview-host-markers.test-utils";
import {
  configured,
  withAmbientEnv,
} from "@deskohub/workspace-backend/shared/preview-runtime.test-utils";
import { SealedStateKeys } from "@deskohub/workspace-backend/shared/sealed-state-keys.service";
import { previewApiRoutes } from "@deskohub/workspace-cloud-run/preview-api-routes";
import { previewRpcPath } from "@deskohub/workspace-cloud-run/preview-generation";
import type { PreviewProofTarget } from "@deskohub/workspace-cloud-run/preview-proof-target";
import {
  type AdvertisedPrice,
  type AdvertisedPriceRequest,
  type CoworkAdvertisedPrice,
  isCoworkAdvertisedPrice,
} from "@deskohub/workspace-domain/features/checkout/advertised-price";
import { encodeAdvertisedPricePart } from "@deskohub/workspace-domain/features/checkout/advertised-price-batch";
import { canonicalPromotionCodeSchema } from "@deskohub/workspace-domain/features/discounts/contracts";
import type { PostHogFeatureFlagKey } from "@deskohub/workspace-domain/features/feature-flags/generated/contract";
import {
  instantStringSchema,
  plainDateStringSchema,
} from "@deskohub/workspace-domain/shared/utils/temporal";
import {
  ReservationPricingRpcs,
  ReservationPricingUnavailable,
  WorkspaceRpcSerialization,
} from "@deskohub/workspace-rpc";
import { Effect, Exit, Layer, Logger, Redacted, Schema } from "effect";
import { HttpRouter } from "effect/http";
import { RpcServer } from "effect/rpc";
import { storedDiscountIdSchema } from "@/features/discounts/persistence-contracts";
import { getCurrentWorkspaceDate } from "@/features/reservation/reservation-date";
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
import { RequestCaller } from "@/shared/rpc/workspace-rpc-client.server";
import { syntheticSealedStateKeyRing } from "@/shared/testing/sealed-state-keys.test-utils";
import { mockWorkspaceActionRequest } from "@/shared/testing/workspace-action-request.test-utils";

await mockWorkspaceActionRequest();

const { CheckoutPricingService } = await import(
  "@/features/checkout/backend/checkout/checkout-pricing.service"
);

// The website's own pricing: refused, unless a test runs an ordinary request.
let websitePricingBuilds = 0;
let ordinaryPrice: CoworkAdvertisedPrice | undefined;
CheckoutPricingService.Live = Layer.effect(
  CheckoutPricingService,
  Effect.suspend(() => {
    websitePricingBuilds += 1;
    const refused = Effect.die(
      new Error("The website must not price on an installed preview")
    );
    if (!ordinaryPrice) return refused;
    const { quote } = ordinaryPrice;
    return Effect.succeed({
      quoteAdvertisement: ({ reservation }) =>
        reservation.kind === "cowork"
          ? Effect.succeed({
              kind: "cowork" as const,
              quote,
              reservation,
              discountsComplete: true,
            })
          : refused,
      affirmAdvertisement: () => refused,
      quoteForCustomer: () => refused,
      repriceForPayment: () => refused,
      affirmForPayment: () => refused,
      applyDiscountCode: () => refused,
      clearDiscountCode: () => refused,
    });
  })
);

const { getAdvertisedPrices } = await import("../actions/get-advertised-price");
const { preloadPageAdvertisedPrices } = await import(
  "./advertised-prices.server"
);

const withoutWebsiteProviders = {
  CHECKOUT_PAY_STATE_KEYS: undefined,
  DATABASE_URL: undefined,
  DOTYPOS_API_URL: undefined,
  DOTYPOS_CLIENT_SECRET: undefined,
  DOTYPOS_REFRESH_TOKEN: undefined,
  GOOGLE_CALENDAR_PRIVATE_KEY: undefined,
  GOOGLE_CALENDAR_SALES_ID: undefined,
  GOOGLE_CALENDAR_SERVICE_ACCOUNT_EMAIL: undefined,
  GOOGLE_CALENDAR_WORKSPACE_LIMITATIONS_ID: undefined,
} as const;

const discountId = Schema.decodeUnknownSync(storedDiscountIdSchema)(
  "019bfe6e-8ef0-7def-8b16-55cfbc82edb7"
);
const today = getCurrentWorkspaceDate();
const dayAfter = (days: number) =>
  plainDateStringSchema.make(today.add({ days }).toString());

const cowork = (
  day = 0,
  extra: Pick<AdvertisedPriceRequest, "submittedCode"> & {
    readonly locale?: AdvertisedPriceRequest["locale"];
  } = {}
): AdvertisedPriceRequest => ({
  locale: "en-US",
  ...extra,
  reservation: {
    kind: "cowork",
    details: {
      kind: "cowork",
      entryTier: "basic",
      coffee: false,
      date: dayAfter(day),
    },
  },
});
const meetingRoom: AdvertisedPriceRequest = {
  locale: "en-US",
  reservation: {
    kind: "meeting-room",
    details: {
      kind: "meeting-room",
      duration: { unit: "day", amount: 1 },
      reservationDate: dayAfter(1),
      lastServiceDate: dayAfter(1),
    },
  },
};
const office: AdvertisedPriceRequest = {
  locale: "en-US",
  reservation: {
    kind: "office",
    details: {
      kind: "office",
      seats: 2,
      startsOn: dayAfter(1),
      endsOn: dayAfter(1),
    },
  },
};
const tableStart = today
  .add({ days: 1 })
  .toZonedDateTime({ timeZone: "Europe/Prague", plainTime: "12:00" });
const table: AdvertisedPriceRequest = {
  locale: "en-US",
  reservation: {
    kind: "table",
    details: {
      kind: "table",
      seats: 4,
      startsAt: instantStringSchema.make(tableStart.toInstant().toString()),
      endsAt: instantStringSchema.make(
        tableStart.add({ hours: 2 }).toInstant().toString()
      ),
    },
  },
};

const { disposables, openBootSession } = requestFixtures();

interface AnsweredPrice {
  readonly kind: "cowork" | "meeting-room" | "office" | "table";
  readonly advertisedPriceToken: string;
  readonly quote: Schema.JsonObject;
  readonly summary: Schema.JsonObject;
}

interface PreviewSite {
  readonly kid: string;
  readonly fill: number;
  /** The preview's calendar sale on Cowork, in basis points. */
  readonly sale: number;
  readonly released?: readonly PostHogFeatureFlagKey[];
  readonly beforeCalendar?: () => Promise<void>;
  /** Replaces the preview's real answer. */
  readonly answer?: () => Effect.Effect<
    readonly AnsweredPrice[],
    ReservationPricingUnavailable
  >;
  /** The answer is cut off on its way to the website. */
  readonly truncated?: true;
  /** The API revision doesn't serve the read yet. */
  readonly unsupported?: boolean;
  /** The API holds only part of its installation. */
  readonly incomplete?: boolean;
}

const openSite = async (target: PreviewProofTarget, site: PreviewSite) => {
  const keys = syntheticSealedStateKeyRing([site.kid, site.fill]);
  const now = Temporal.Now.instant();
  const definition = rowValues(discounts, {
    id: discountId,
    labels: {
      "en-US": `${site.kid} synthetic sale`,
      "cs-CZ": `${site.kid} syntetická sleva`,
    },
    percentageBasisPoints: site.sale,
    fixedAmountValue: null,
    fixedAmountExponent: null,
    fixedAmountCurrency: null,
    createdAt: now,
    updatedAt: now,
  });
  const database = await makeRecordingWorkspaceDatabase((sql) =>
    sql.includes('from "discounts"')
      ? [[...definition, discountId, { kind: "cowork" }]]
      : []
  );
  const lock = makeRecordingAdvisoryLock();
  let incompleteGateReads = 0;
  const host = Layer.mergeAll(
    lock.layer,
    database.layer,
    site.incomplete
      ? releasedWhile(() => {
          incompleteGateReads++;
          return false;
        })
      : onlyReleased(...(site.released ?? ["calendar_sales"])),
    configured({
      ...apiEnv(target),
      DATABASE_URL: syntheticDatabaseUrl,
      CHECKOUT_PAY_STATE_KEYS: keys,
    }),
    installedPreviewStatement(bindingFor(target)),
    site.incomplete
      ? previewTaskPublication(undefined)
      : previewExternalProviders({
          binding: bindingFor(target),
          role: "api",
          dotypos: DotyposServiceMock({}),
          calendarResources: Layer.effect(
            CalendarResourceConfig,
            Schema.decodeEffect(CalendarResourceConfigSchema)({
              salesCalendarId: `${site.kid}-sales`,
              workspaceLimitationsCalendarId: `${site.kid}-limits`,
            }).pipe(Effect.orDie)
          ),
          calendar: GoogleCalendarServiceMock({
            listEvents: () =>
              Effect.promise(async () => {
                await site.beforeCalendar?.();
                return [
                  {
                    id: GoogleCalendarEventIdSchema.make(`${site.kid}-event`),
                    summary: "Synthetic operator title",
                    description: discountId,
                    start: { date: today.toString() },
                    end: { date: dayAfter(1) },
                  },
                ];
              }),
          }),
        })
  );
  const refuse = () => Effect.fail(new ReservationPricingUnavailable());
  const handlers = site.answer
    ? Layer.merge(
        previewPricingHostLayer,
        ReservationPricingRpcs.toLayer(
          ReservationPricingRpcs.of({
            "ReservationPricing.advertisement": refuse,
            "ReservationPricing.previewCode": refuse,
            "ReservationPricing.calendarSales": refuse,
            "ReservationPricing.calendarDefinitions": refuse,
            "ReservationPricing.calendarDiscounts": refuse,
            "ReservationPricing.advertisedPrices": site.answer,
          })
        )
      )
    : ReservationPricingRpcHandlers;
  const rpcLayer = (path: `/${string}`) => {
    const options = {
      path,
      protocol: "http",
      disableFatalDefects: true,
    } as const;
    return (
      site.unsupported
        ? RpcServer.layerHttp({
            ...options,
            group: ReservationPricingRpcs.omit(
              "ReservationPricing.advertisedPrices"
            ),
          })
        : RpcServer.layerHttp({ ...options, group: ReservationPricingRpcs })
    ).pipe(
      Layer.provide(
        Layer.mergeAll(previewCallerLayer, handlers, WorkspaceRpcSerialization)
      ),
      Layer.provide(host)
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

  const world = bootWorld(
    target,
    recordsFor(bindingFor(own), bindingFor(sibling))
  );
  world.provider.answer = async (request) => {
    const response = await server.handler(request);
    if (!site.truncated || !request.url.endsWith(previewRpcPath)) {
      return response;
    }
    const { status, headers } = response;
    headers.delete("content-length");
    const answer = await response.arrayBuffer();
    return new Response(answer.slice(0, -8), {
      status,
      headers,
    });
  };
  const { session, close } = await openBootSession(
    world,
    world.dependencies,
    conflictingAmbientConfig
  );
  const run = <A>(use: () => Promise<A>) =>
    withPreviewFrontendSession(
      session,
      new Request(`${originOf(target)}/en-US/reservation/cowork`),
      use
    );
  const opened = (price: AdvertisedPrice | undefined) =>
    Effect.runPromiseExit(
      openAdvertisedPriceState(price?.advertisedPriceToken ?? "").pipe(
        Effect.provide(SealedStateKeys.fromConfiguration(keys))
      )
    );
  return {
    session,
    close,
    run,
    database,
    lock,
    incompleteGateReads: () => incompleteGateReads,
    calls: () =>
      world.envelopes.filter(({ url }) => url.endsWith(previewRpcPath)),
    /** What the offer holds, for the preview that made it. */
    offered: async (price: AdvertisedPrice | undefined) => {
      const state = await opened(price);
      return Exit.isSuccess(state)
        ? {
            locale: state.value.locale,
            reservation: state.value.reservation,
            requestedDiscountCode: state.value.requestedDiscountCode,
          }
        : undefined;
    },
  };
};

const preload = (requests: readonly AdvertisedPriceRequest[]) =>
  Effect.runPromise(preloadPageAdvertisedPrices(requests));

/** Both public entries: what the page renders with, and what its client asks. */
const readBoth = async (requests: readonly AdvertisedPriceRequest[]) => ({
  preloaded: await preload(requests),
  loaded: await getAdvertisedPrices([...requests]),
});

/** Only facts that are safe to print when an assertion fails. */
const facts = (
  prices:
    | readonly {
        readonly request: AdvertisedPriceRequest;
        readonly advertisedPrice: AdvertisedPrice;
      }[]
    | undefined
) =>
  prices?.map(({ request, advertisedPrice }) => ({
    request,
    kind: advertisedPrice.kind,
    discounts: advertisedPrice.quote.payment.discounts.map(({ discount }) => [
      discount.label,
      discount.adjustment,
    ]),
    sections: advertisedPrice.summary.sections.length > 0,
  }));

const sold = (
  request: AdvertisedPriceRequest,
  label: string,
  basisPoints: number
) => ({
  request,
  kind: request.reservation.kind,
  discounts: [[label, { kind: "percentage" as const, basisPoints }]],
  sections: true,
});
const unsold = (request: AdvertisedPriceRequest) => ({
  request,
  kind: request.reservation.kind,
  discounts: [],
  sections: true,
});

const ownSite = { kid: "own", fill: 11, sale: 2000 } satisfies PreviewSite;

beforeEach(() => {
  websitePricingBuilds = 0;
  ordinaryPrice = undefined;
});

describe("advertised prices on an installed preview", () => {
  test("two previews serving at once each make their own offer, for both entries", async () => {
    const both = makeGate();
    const [ownPreview, siblingPreview] = [
      await openSite(own, { ...ownSite, beforeCalendar: both }),
      await openSite(sibling, {
        kid: "sibling",
        fill: 22,
        sale: 3500,
        beforeCalendar: both,
      }),
    ];
    const request = cowork();

    const [ownRead, siblingRead] = await withAmbientEnv(
      withoutWebsiteProviders,
      () =>
        Promise.all([
          ownPreview.run(() => readBoth([request])),
          siblingPreview.run(() => readBoth([request])),
        ])
    );

    const ownFacts = [sold(request, "own synthetic sale", 2000)];
    const siblingFacts = [sold(request, "sibling synthetic sale", 3500)];
    expect(facts(ownRead.preloaded)).toEqual(ownFacts);
    expect(facts(ownRead.loaded.data)).toEqual(ownFacts);
    expect(facts(siblingRead.preloaded)).toEqual(siblingFacts);
    expect(facts(siblingRead.loaded.data)).toEqual(siblingFacts);

    const offer = {
      locale: "en-US",
      reservation: request.reservation,
      requestedDiscountCode: undefined,
    } as const;
    for (const [site, other, read] of [
      [ownPreview, siblingPreview, ownRead],
      [siblingPreview, ownPreview, siblingRead],
    ] as const) {
      for (const price of [
        read.preloaded[0]?.advertisedPrice,
        read.loaded.data?.[0]?.advertisedPrice,
      ]) {
        expect(await site.offered(price)).toEqual(offer);
        expect(await other.offered(price)).toBeUndefined();
      }
      expect(site.calls()).toHaveLength(2);
      expect(
        site
          .calls()
          .every(
            ({ bound, privateRequest, authorized }) =>
              bound && privateRequest && authorized
          )
      ).toBe(true);
      // Making an offer only reads.
      expect(site.lock.entered).toEqual([]);
      expect(
        site.database.statements.every(({ sql }) => /^select\b/i.test(sql))
      ).toBe(true);
    }
    expect(websitePricingBuilds).toBe(0);
  });

  test("each preview's own releases decide which kinds it prices", async () => {
    const closed = await openSite(own, ownSite);
    const open = await openSite(sibling, {
      ...ownSite,
      kid: "sibling",
      released: ["office_page", "team_table_page"],
    });
    const requests = [office, cowork(), table, meetingRoom];

    const [fromClosed, fromOpen] = await withAmbientEnv(
      withoutWebsiteProviders,
      () =>
        Promise.all([
          closed.run(() => readBoth(requests)),
          open.run(() => readBoth(requests)),
        ])
    );

    const partial = [
      sold(cowork(), "own synthetic sale", 2000),
      unsold(meetingRoom),
    ];
    expect(facts(fromClosed.preloaded)).toEqual(partial);
    expect(facts(fromClosed.loaded.data)).toEqual(partial);
    // Its calendar sales are closed, and its two gated pages are open.
    const full = requests.map(unsold);
    expect(facts(fromOpen.preloaded)).toEqual(full);
    expect(facts(fromOpen.loaded.data)).toEqual(full);
    expect(websitePricingBuilds).toBe(0);
  });

  test("keeps request order, drops repeats, and prices each request in its locale and with its code", async () => {
    const site = await openSite(own, ownSite);
    const submittedCode = Schema.decodeUnknownSync(
      canonicalPromotionCodeSchema
    )("SYNTHETIC2026");
    const czech = cowork(0, { locale: "cs-CZ" });
    const coded = cowork(0, { submittedCode });
    const requests = [meetingRoom, czech, meetingRoom, coded, czech];

    const { preloaded, loaded } = await withAmbientEnv(
      withoutWebsiteProviders,
      () => site.run(() => readBoth(requests))
    );

    const expected = [
      unsold(meetingRoom),
      sold(czech, "own syntetická sleva", 2000),
      sold(coded, "own synthetic sale", 2000),
    ];
    expect(facts(preloaded)).toEqual(expected);
    expect(facts(loaded.data)).toEqual(expected);
    for (const prices of [preloaded, loaded.data ?? []]) {
      expect(await site.offered(prices[1]?.advertisedPrice)).toMatchObject({
        locale: "cs-CZ",
        requestedDiscountCode: undefined,
      });
      expect(await site.offered(prices[2]?.advertisedPrice)).toMatchObject({
        locale: "en-US",
        requestedDiscountCode: submittedCode,
      });
    }
  });

  test("a page asks for more prices than one call takes in further calls", async () => {
    const site = await openSite(own, { ...ownSite, released: [] });
    const requests = Array.from({ length: 17 }, (_, day) => cowork(day));

    const { preloaded, none } = await withAmbientEnv(
      withoutWebsiteProviders,
      () =>
        site.run(async () => ({
          none: await preload([]),
          preloaded: await preload(requests),
        }))
    );

    expect(none).toEqual([]);
    expect(facts(preloaded)).toEqual(requests.map(unsold));
    expect(site.calls()).toHaveLength(2);
  });

  const secretMarker = "synthetic-unprintable-token";
  const wrongPrice: AnsweredPrice = {
    kind: "cowork",
    advertisedPriceToken: secretMarker,
    quote: { price: secretMarker },
    summary: { sections: [] },
  };
  const brokenAnswers: [string, Partial<PreviewSite>][] = [
    [
      "refuses",
      { answer: () => Effect.fail(new ReservationPricingUnavailable()) },
    ],
    ["doesn't serve the read", { unsupported: true }],
    ["holds only part of its installation", { incomplete: true, released: [] }],
    ["answers fewer prices than asked", { answer: () => Effect.succeed([]) }],
    [
      "answers a price it can't have made",
      { answer: () => Effect.succeed([wrongPrice]) },
    ],
    [
      "is cut off",
      { answer: () => Effect.succeed([wrongPrice]), truncated: true },
    ],
  ];
  const expectNoOffer = async (site: Awaited<ReturnType<typeof openSite>>) => {
    const logged: unknown[] = [];
    const logger = Logger.make(({ message }) => {
      logged.push(message);
    });

    const { preloaded, loaded } = await withAmbientEnv(
      withoutWebsiteProviders,
      () =>
        site.run(async () => ({
          preloaded: await Effect.runPromise(
            preloadPageAdvertisedPrices([cowork()]).pipe(
              Effect.provide(Logger.layer([logger]))
            )
          ),
          loaded: await getAdvertisedPrices([cowork()]),
        }))
    );

    expect(preloaded.length).toBe(0);
    expect(loaded.data === undefined).toBe(true);
    expect(loaded.serverError).toEqual(expect.any(String));
    expect(site.calls()).toHaveLength(2);
    expect(websitePricingBuilds).toBe(0);
    expect(logged.length).toBeGreaterThan(0);
    return inspect([logged, loaded], { depth: null });
  };

  test.each(brokenAnswers)(
    "offers nothing of its own when the paired API %s",
    async (_, broken) => {
      const site = await openSite(own, { ...ownSite, ...broken });
      const visible = await expectNoOffer(site);
      if (broken.incomplete) expect(site.incompleteGateReads()).toBe(0);
      expect(visible.includes(secretMarker)).toBe(false);
    }
  );

  test("refuses a real price for another kind than it asked for", async () => {
    const offices = await openSite(sibling, {
      ...ownSite,
      released: ["office_page"],
    });
    const [priced] = await withAmbientEnv(withoutWebsiteProviders, () =>
      offices.run(() => preload([office]))
    );
    const price = priced?.advertisedPrice;
    expect(price?.kind).toBe("office");
    if (!price) return;
    const answer = {
      kind: price.kind,
      advertisedPriceToken: price.advertisedPriceToken,
      quote: await Effect.runPromise(encodeAdvertisedPricePart(price.quote)),
      summary: await Effect.runPromise(
        encodeAdvertisedPricePart(price.summary)
      ),
    };

    const visible = await expectNoOffer(
      await openSite(own, {
        ...ownSite,
        answer: () => Effect.succeed([answer]),
      })
    );
    expect(visible.includes(price.advertisedPriceToken)).toBe(false);
  });

  test("a page stops waiting for the paired API at its preload deadline", async () => {
    const site = await openSite(own, {
      ...ownSite,
      answer: () => Effect.never,
    });

    const preloaded = await withAmbientEnv(withoutWebsiteProviders, () =>
      site.run(() => preload([cowork()]))
    );

    expect(preloaded).toEqual([]);
    expect(site.calls()).toHaveLength(1);
    expect(websitePricingBuilds).toBe(0);
  });

  test("work left over from an ended request or a closed session gets no price", async () => {
    const site = await openSite(own, ownSite);
    const ended = Promise.withResolvers<void>();

    await withAmbientEnv(withoutWebsiteProviders, async () => {
      let leftover: ReturnType<typeof readBoth> | undefined;
      await site.run(async () => {
        leftover = ended.promise.then(() => readBoth([cowork()]));
      });
      ended.resolve();
      const late = await leftover;
      expect(late?.preloaded.length).toBe(0);
      expect(late?.loaded.data === undefined).toBe(true);

      const afterClose = await site.run(async () => {
        await site.close();
        return readBoth([cowork()]);
      });
      expect(afterClose.preloaded.length).toBe(0);
      expect(afterClose.loaded.data === undefined).toBe(true);
    });

    expect(site.calls()).toEqual([]);
    expect(websitePricingBuilds).toBe(0);
  });

  test("the paired API refuses input the public price form can't send", async () => {
    const site = await openSite(own, ownSite);
    const valid = {
      locale: "en-US" as const,
      reservation: {
        kind: "cowork",
        details: {
          kind: "cowork",
          entryTier: "basic",
          coffee: false,
          date: dayAfter(0),
        },
      },
    };
    const ask = (
      requests: readonly {
        readonly locale: "en-US";
        readonly submittedCode?: string;
        readonly reservation: Schema.JsonObject;
      }[]
    ) =>
      Effect.runPromiseExit(
        site.session.withClient(RequestCaller.public("en-US"), (client) =>
          client.advertisedPrices({ requests })
        )
      );

    const accepted = await ask([valid]);
    expect(Exit.isSuccess(accepted)).toBe(true);
    for (const requests of [
      [],
      Array.from({ length: 17 }, () => valid),
      [{ ...valid, reservation: { ...valid.reservation, email: "x" } }],
      [{ ...valid, reservation: { kind: "cowork", details: {} } }],
      [valid, { ...valid, submittedCode: "not a code!" }],
    ]) {
      expect(Exit.isFailure(await ask(requests))).toBe(true);
    }
  });

  test("the public action refuses input it doesn't know before asking", async () => {
    const site = await openSite(own, ownSite);
    const request = { ...cowork(), unknown: true };
    const refused = await site.run(() => getAdvertisedPrices([request]));
    expect(refused.data === undefined).toBe(true);
    expect(refused.validationErrors === undefined).toBe(false);
    expect(site.calls()).toEqual([]);
  });

  test("an ordinary request keeps pricing on the website, beside a preview", async () => {
    const site = await openSite(own, ownSite);
    const priced = await withAmbientEnv(withoutWebsiteProviders, () =>
      site.run(() => preload([cowork()]))
    );
    const price = priced[0]?.advertisedPrice;
    ordinaryPrice = isCoworkAdvertisedPrice(price) ? price : undefined;
    expect(ordinaryPrice === undefined).toBe(false);

    const { preloaded, loaded } = await readBoth([cowork()]);

    const expected = [sold(cowork(), "own synthetic sale", 2000)];
    expect(facts(preloaded)).toEqual(expected);
    expect(facts(loaded.data)).toEqual(expected);
    expect(websitePricingBuilds).toBe(2);
    expect(site.calls()).toHaveLength(1);
    // Sealed with the website's keys, not the preview's.
    expect(await site.offered(preloaded[0]?.advertisedPrice)).toBeUndefined();
  });
});

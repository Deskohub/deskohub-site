import "@/shared/testing/workspace-test-env";

import { expect, mock, test } from "bun:test";
import { DotyposCustomerIdSchema } from "@deskohub/dotypos";
import {
  priceAdvertisement,
  pricePromotionPreview,
} from "@deskohub/workspace-backend/features/discounts/advertisement-pricing";
import { CalendarSalesSourceSchema } from "@deskohub/workspace-backend/features/discounts/calendar-discount-source";
import { previewApiRoutes } from "@deskohub/workspace-cloud-run/preview-api-routes";
import type { PreviewProofTarget } from "@deskohub/workspace-cloud-run/preview-proof-target";
import { instantFromIsoStringSchema } from "@deskohub/workspace-domain/shared/utils/temporal";
import {
  ReservationPricingRpcs,
  ReservationPricingUnavailable,
  WorkspaceRpcSerialization,
} from "@deskohub/workspace-rpc";
import { ConfigProvider, Effect, Layer, Redacted, Schema } from "effect";
import { HttpRouter } from "effect/http";
import { RpcServer } from "effect/rpc";
import { ReferralServiceMock } from "@/features/referrals/referral.service.mock";
import { ReferralReleaseGate } from "@/features/referrals/referral-release-gate";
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
import {
  affirmedDiscountAdvertisementQuoteCodec,
  canonicalPromotionCodeSchema,
  type DiscountAdvertisementInput,
  discountIdSchema,
  discountQuoteCodec,
} from "./contracts";
import type { DiscountReleaseGates } from "./discount-release-gate.service";
import { PromotionCodeProviderMock } from "./promotion-code-provider.service.mock";

const nextCache = recordNextCache();
mock.module("next/cache", () => nextCache.module);

const { DiscountService, makeDiscountServiceLayer } = await import(
  "./discount.service"
);
const { DiscountReleaseGateService } = await import(
  "./discount-release-gate.service"
);

const { disposables, openBootSession } = requestFixtures();

const money = (value: number) => ({
  value,
  exponent: 2,
  currency: "CZK" as const,
});
const saleId = "019bfe6e-8ef0-7def-8b16-55cfbc82edb7";
const saveCode = canonicalPromotionCodeSchema.make("SAVE");
const dotyposCustomerId = DotyposCustomerIdSchema.make("synthetic-customer");

const advertisement: DiscountAdvertisementInput = {
  product: { kind: "cowork", tier: "basic" },
  discountableSubtotal: money(10_000),
  firstServiceDate: "2026-07-20",
  lastServiceDate: "2026-07-20",
  bookedAt: Temporal.Instant.from("2026-07-20T10:00:00Z"),
  locale: "en-US",
};
const baseQuote = discountQuoteCodec.make({
  product: advertisement.product,
  discountableSubtotal: money(10_000),
  discounts: [],
  totalDiscount: money(0),
  discountedSubtotal: money(10_000),
});
const codeInput = {
  baseQuote,
  firstServiceDate: "2026-07-20",
  locale: "en-US",
  submittedCode: saveCode,
} as const;

const allGates: DiscountReleaseGates = {
  calendarSales: true,
  customerDiscounts: true,
  discountCodes: true,
};
const noSales: DiscountReleaseGates = { ...allGates, calendarSales: false };

/**
 * A preview whose paired API prices with the backend's own arithmetic over one
 * synthetic Calendar sale and one synthetic code.
 */
const openPreview = async (
  target: PreviewProofTarget,
  { saleBasisPoints = 2000, codeBasisPoints = 1000, available = true } = {}
) => {
  const calls: string[] = [];
  const answer = <A, E>(method: string, read: Effect.Effect<A, E>) =>
    Effect.suspend((): Effect.Effect<A, E | string> => {
      calls.push(method);
      return available ? read : Effect.fail("unavailable");
    }).pipe(Effect.mapError(() => new ReservationPricingUnavailable()));
  const sale = {
    calendarId: "synthetic-sales",
    eventReference: "synthetic-event",
    occurrenceReference: "synthetic-occurrence",
    occurrenceDate: "2026-07-14",
    discountId: saleId,
    startsAt: "2026-07-13T22:00:00Z",
    expiresAt: "2026-08-01T22:00:00Z",
    countdownStartsAt: "2026-07-30T22:00:00Z",
    lastDay: "2026-08-01",
  };
  const definition = {
    id: saleId,
    labels: { "en-US": "Synthetic sale", "cs-CZ": "Syntetická sleva" },
    adjustment: { kind: "percentage" as const, basisPoints: saleBasisPoints },
    products: [{ kind: "cowork" as const }],
  };
  const codes = PromotionCodeProviderMock({
    preview: () =>
      Effect.succeed([
        {
          discount: {
            id: discountIdSchema.make("synthetic-code"),
            label: "SAVE",
            adjustment: { kind: "percentage", basisPoints: codeBasisPoints },
          },
          provenance: {
            providerNamespace: "synthetic",
            providerReference: "synthetic-code",
          },
        },
      ]),
  });
  const handlers = ReservationPricingRpcs.toLayer({
    "ReservationPricing.advertisedPrices": () =>
      Effect.fail(new ReservationPricingUnavailable()),
    "ReservationPricing.advertisement": (input) =>
      answer(
        "advertisement",
        Effect.gen(function* () {
          return yield* priceAdvertisement({
            ...input,
            bookedAt: yield* Schema.decodeEffect(instantFromIsoStringSchema)(
              input.bookedAt
            ),
            calendarSource: yield* Schema.decodeUnknownEffect(
              Schema.NullOr(CalendarSalesSourceSchema)
            )(input.calendarSource),
            locale: "en-US",
          });
        })
      ),
    "ReservationPricing.previewCode": (input) =>
      answer(
        "previewCode",
        Effect.gen(function* () {
          return yield* pricePromotionPreview({
            baseQuote: yield* Schema.decodeUnknownEffect(discountQuoteCodec)(
              input.baseQuote
            ),
            submittedCode: yield* Schema.decodeEffect(
              canonicalPromotionCodeSchema
            )(input.submittedCode),
            firstServiceDate: input.firstServiceDate,
            locale: "en-US",
          });
        }).pipe(Effect.provide(codes))
      ),
    "ReservationPricing.calendarSales": () =>
      answer(
        "calendarSales",
        Effect.succeed({ complete: true, sales: [sale] })
      ),
    "ReservationPricing.calendarDefinitions": () =>
      answer(
        "calendarDefinitions",
        Effect.succeed({ complete: true, definitions: [definition] })
      ),
    "ReservationPricing.calendarDiscounts": () =>
      answer(
        "calendarDiscounts",
        Effect.succeed({ complete: true, sales: [{ sale, definition }] })
      ),
  });
  const server = HttpRouter.toWebHandler(
    previewApiRoutes(
      {
        expected: target,
        env: apiEnv(target),
        databaseUrl: Redacted.make(syntheticDatabaseUrl),
      },
      (path) =>
        RpcServer.layerHttp({
          group: ReservationPricingRpcs,
          path,
          protocol: "http",
          disableFatalDefects: true,
        }).pipe(
          Layer.provide(
            Layer.mergeAll(
              previewCallerLayer,
              previewPricingHostLayer,
              handlers,
              WorkspaceRpcSerialization
            )
          )
        )
    ),
    { disableLogger: true }
  );
  disposables.push(() => server.dispose());
  const world = bootWorld(
    target,
    recordsFor(bindingFor(own), bindingFor(sibling))
  );
  world.provider.answer = (request) => server.handler(request);
  const { session } = await openBootSession(world);
  const origin = originOf(target);
  return {
    calls,
    run: <A>(use: () => Promise<A>) =>
      withPreviewFrontendSession(
        session,
        new Request(`${origin}/en-US/reservation/cowork`),
        use
      ),
  };
};

/**
 * Working settings for every ordinary provider, so only the choice of
 * providers keeps a request from building them, and each name read.
 */
const ambientSettings = () => {
  const reads: string[] = [];
  const settings = ConfigProvider.fromEnv();
  const provider = ConfigProvider.make((path) =>
    Effect.suspend(() => {
      const name = path.join("_");
      if (/^(DATABASE_|DOTYPOS_|GOOGLE_CALENDAR_)/.test(name)) reads.push(name);
      return settings.load(path);
    })
  );
  return { reads, layer: ConfigProvider.layer(provider) };
};

/** The composition Live uses, counting each build of the referral service. */
const recordedDiscounts = (
  evaluate: () => DiscountReleaseGates = () => allGates
) => {
  const builds = { referrals: 0 };
  return {
    builds,
    layer: makeDiscountServiceLayer({
      service: DiscountService.Default,
      releaseGates: Layer.succeed(DiscountReleaseGateService, {
        evaluate: () => Effect.sync(evaluate),
      }),
      referrals: Layer.unwrap(
        Effect.sync(() => {
          builds.referrals += 1;
          return ReferralServiceMock();
        })
      ),
    }),
  };
};

const readPrices = Effect.gen(function* () {
  const discounts = yield* DiscountService;
  return {
    advertised: yield* discounts.discoverAdvertisedDiscounts(advertisement),
    code: yield* Effect.result(discounts.previewDiscountCode(codeInput)),
  };
});

// First in the file: no ordinary run has built the shared providers yet.
test("prices an installed request on its paired API without building an ordinary provider", async () => {
  const preview = await openPreview(own);
  const ambient = ambientSettings();
  const withheldReferrals = ReferralReleaseGate.fromDecision(false);

  const decided = await preview.run(() =>
    readPrices.pipe(
      Effect.provide(
        DiscountService.withReleaseGates(allGates).pipe(
          Layer.provide(withheldReferrals),
          Layer.provideMerge(ambient.layer)
        )
      ),
      Effect.runPromise
    )
  );
  const live = await preview.run(() =>
    DiscountService.pipe(
      Effect.flatMap((discounts) =>
        discounts.discoverAdvertisedDiscounts(advertisement)
      ),
      Effect.provide(
        DiscountService.Live.pipe(
          Layer.provide(withheldReferrals),
          Layer.provideMerge(ambient.layer)
        )
      ),
      Effect.runPromise
    )
  );

  expect(decided.advertised).toMatchObject({
    complete: true,
    quote: {
      discounts: [{ discount: { id: expect.any(String) } }],
      totalDiscount: { value: 2000 },
      discountedSubtotal: { value: 8000 },
    },
  });
  expect(decided.code).toMatchObject({
    _tag: "Success",
    success: {
      application: { discount: { id: "synthetic-code" } },
      quote: { discountedSubtotal: { value: 9000 } },
    },
  });
  expect(live.quote.discountableSubtotal).toEqual(money(10_000));
  expect(preview.calls.filter((call) => call === "advertisement")).toHaveLength(
    2
  );
  expect(ambient.reads).toEqual([]);
});

test("keeps the providers ordinary requests share apart from an installed request", async () => {
  const preview = await openPreview(own);
  const discounts = recordedDiscounts(() => noSales);
  const ambient = ambientSettings();
  const advertise = () =>
    DiscountService.pipe(
      Effect.flatMap((service) =>
        service.discoverAdvertisedDiscounts(advertisement)
      ),
      Effect.provide(discounts.layer.pipe(Layer.provideMerge(ambient.layer))),
      Effect.runPromise
    );

  const first = await advertise();
  const built = [...ambient.reads];
  expect(built).not.toEqual([]);
  expect(discounts.builds.referrals).toBe(1);

  await preview.run(advertise);
  expect(preview.calls).toEqual(["advertisement"]);
  expect(discounts.builds.referrals).toBe(1);

  // Ordinary requests still share the first one's providers.
  expect(await advertise()).toEqual(first);
  expect(discounts.builds.referrals).toBe(2);
  expect(ambient.reads).toEqual(built);
  expect(preview.calls).toEqual(["advertisement"]);
});

test("prices overlapping previews on their own APIs", async () => {
  const previews = await Promise.all([
    openPreview(own, { saleBasisPoints: 2000, codeBasisPoints: 1000 }),
    openPreview(sibling, { saleBasisPoints: 5000, codeBasisPoints: 3000 }),
  ]);
  const { builds, layer } = recordedDiscounts();
  const overlap = makeGate();

  const prices = await Promise.all(
    previews.map((preview) =>
      preview.run(async () => {
        await overlap();
        return await Effect.runPromise(readPrices.pipe(Effect.provide(layer)));
      })
    )
  );

  expect(prices).toMatchObject([
    {
      advertised: { quote: { discountedSubtotal: { value: 8000 } } },
      code: { success: { quote: { discountedSubtotal: { value: 9000 } } } },
    },
    {
      advertised: { quote: { discountedSubtotal: { value: 5000 } } },
      code: { success: { quote: { discountedSubtotal: { value: 7000 } } } },
    },
  ]);
  for (const { calls } of previews) {
    expect(calls.toSorted()).toEqual([
      "advertisement",
      "calendarDefinitions",
      "calendarSales",
      "previewCode",
    ]);
  }
  expect(builds.referrals).toBe(0);
});

const unavailablePrices = {
  advertised: {
    complete: false,
    quote: { discounts: [], discountedSubtotal: { value: 10_000 } },
  },
  code: { _tag: "Failure", failure: { _tag: "DiscountProviderError" } },
};

test("shows the regular price and no code when the paired API fails", async () => {
  const preview = await openPreview(own, { available: false });
  const { builds, layer } = recordedDiscounts(() => noSales);
  const ambient = ambientSettings();

  const prices = await preview.run(() =>
    readPrices.pipe(
      Effect.provide(layer.pipe(Layer.provideMerge(ambient.layer))),
      Effect.runPromise
    )
  );

  expect(prices).toMatchObject(unavailablePrices);
  expect(preview.calls).toEqual(["advertisement", "previewCode"]);
  expect(builds.referrals).toBe(0);
  expect(ambient.reads).toEqual([]);
});

test("refuses reads that outlive their installed request", async () => {
  const preview = await openPreview(own);
  const { builds, layer } = recordedDiscounts(() => noSales);
  const ambient = ambientSettings();
  const responded = Promise.withResolvers<void>();
  const read = readPrices.pipe(
    Effect.provide(layer.pipe(Layer.provideMerge(ambient.layer)))
  );

  // One run starts after the response, still inside the request's context.
  // The other keeps the service and reads outside it.
  const { late, kept } = await preview.run(async () => ({
    late: { prices: responded.promise.then(() => Effect.runPromise(read)) },
    kept: await Effect.runPromise(DiscountService.pipe(Effect.provide(layer))),
  }));
  responded.resolve();

  expect(await late.prices).toMatchObject(unavailablePrices);
  expect(
    await readPrices.pipe(
      Effect.provideService(DiscountService, kept),
      Effect.provide(ambient.layer),
      Effect.runPromise
    )
  ).toMatchObject(unavailablePrices);
  expect(preview.calls).toEqual([]);
  expect(builds.referrals).toBe(0);
  expect(ambient.reads).toEqual([]);
});

test("reads the release settings for each installed operation", async () => {
  const preview = await openPreview(own);
  let gates = allGates;
  const { layer } = recordedDiscounts(() => gates);

  const [open, closed] = await preview.run(() =>
    Effect.gen(function* () {
      const before = yield* readPrices;
      gates = { ...allGates, calendarSales: false, discountCodes: false };
      preview.calls.length = 0;
      return [before, yield* readPrices] as const;
    }).pipe(Effect.provide(layer), Effect.runPromise)
  );

  expect(open.advertised.quote.discountedSubtotal.value).toBe(8000);
  expect(open.code._tag).toBe("Success");
  expect(closed.advertised.quote.discountedSubtotal.value).toBe(10_000);
  expect(closed.code).toMatchObject({
    _tag: "Failure",
    failure: {
      _tag: "PromotionCodeUnavailableError",
      reason: "feature_disabled",
    },
  });
  // The closed settings neither read the sales nor send the code.
  expect(preview.calls).toEqual(["advertisement"]);
});

test("leaves checkout pricing to the paired API's own checkout", async () => {
  const preview = await openPreview(own);
  const { builds, layer } = recordedDiscounts();
  const ambient = ambientSettings();
  const displayedId = discountIdSchema.make("displayed-discount");
  const affirmedAdvertisement =
    affirmedDiscountAdvertisementQuoteCodec.make(baseQuote);

  const outcome = await preview.run(() =>
    Effect.gen(function* () {
      const discounts = yield* DiscountService;
      const customerInput = {
        ...advertisement,
        firstServiceDate: "2026-07-20",
        dotyposCustomerId,
      };
      return {
        activeSales: yield* discounts.discoverActiveSales({ locale: "en-US" }),
        quote: yield* Effect.exit(discounts.quote(customerInput)),
        advertised: yield* Effect.result(
          discounts.affirmAdvertisement({
            ...advertisement,
            advertisedDiscountIds: [displayedId],
          })
        ),
        customer: yield* Effect.result(
          discounts.applyCustomerDiscount({
            affirmedAdvertisement,
            dotyposCustomerId,
            firstServiceDate: "2026-07-20",
            locale: "en-US",
          })
        ),
        displayed: yield* Effect.result(
          discounts.affirmDisplayedDiscounts({
            ...customerInput,
            displayedDiscountIds: [],
          })
        ),
        code: yield* Effect.result(
          discounts.applyDiscountCode({ ...codeInput, dotyposCustomerId })
        ),
      };
    }).pipe(
      Effect.provide(layer.pipe(Layer.provideMerge(ambient.layer))),
      Effect.runPromise
    )
  );

  const unaffirmed = (discountIds: readonly string[]) => ({
    _tag: "Failure",
    failure: { _tag: "DiscountAffirmationUnavailableError", discountIds },
  });
  expect(outcome).toMatchObject({
    activeSales: [],
    // Neither a price nor a commitment that the paired API did not make.
    quote: { _tag: "Failure" },
    advertised: unaffirmed([displayedId]),
    customer: unaffirmed([]),
    displayed: unaffirmed([]),
    code: { _tag: "Failure", failure: { _tag: "DiscountProviderError" } },
  });
  expect(preview.calls).toEqual([]);
  expect(builds.referrals).toBe(0);
  expect(ambient.reads).toEqual([]);
});

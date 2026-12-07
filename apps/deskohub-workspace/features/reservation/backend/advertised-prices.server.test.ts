import assert from "node:assert/strict";
import "@/shared/testing/workspace-test-env";
import { describe, expect, mock, test } from "bun:test";
import {
  type AdvertisedPriceRequest,
  advertisedPriceRequestBatchSize,
} from "@deskohub/workspace-domain/features/checkout/advertised-price";
import { Deferred, Effect, Fiber, Layer, Logger, Option, Queue } from "effect";
import { TestClock } from "effect/testing";
import { pagePreloadDeadline } from "./page-preload";

mock.module("server-only", () => ({}));

let inFlightBuilds = 0;
let peakInFlightBuilds = 0;
let releaseGates: Queue.Queue<Deferred.Deferred<void>>;
let buildPrice:
  | ((request: AdvertisedPriceRequest) => Effect.Effect<unknown>)
  | undefined;
let pricingLive: Layer.Layer<never, Error> | undefined;

mock.module(
  "@/features/checkout/backend/checkout/checkout-pricing.service",
  () => ({
    CheckoutPricingService: {
      get Live() {
        return pricingLive ?? Layer.empty;
      },
    },
  })
);

mock.module(
  "@/features/checkout/backend/checkout/advertised-price.server",
  () => ({
    buildAdvertisedPrice: (request: AdvertisedPriceRequest) =>
      buildPrice?.(request) ??
      Effect.gen(function* () {
        const releaseGate = yield* Deferred.make<void>();
        inFlightBuilds += 1;
        peakInFlightBuilds = Math.max(peakInFlightBuilds, inFlightBuilds);
        yield* Queue.offer(releaseGates, releaseGate);
        yield* Deferred.await(releaseGate);
        inFlightBuilds -= 1;
        return { advertisedPriceToken: JSON.stringify(request) };
      }),
  })
);

const { loadAdvertisedPrices, preloadPageAdvertisedPrices } = await import(
  "./advertised-prices.server"
);

const requests: ReadonlyArray<AdvertisedPriceRequest> = Array.from(
  { length: advertisedPriceRequestBatchSize },
  (_, index) => ({
    locale: "en-US",
    reservation: {
      kind: "cowork",
      details: {
        kind: "cowork",
        entryTier: "basic",
        coffee: false,
        date: `2099-07-${String(index + 1).padStart(2, "0")}`,
      },
    },
  })
);

describe("loadAdvertisedPrices", () => {
  test("loads a full unique batch with at most six concurrent price builds", async () => {
    const outcome = await Effect.runPromise(
      Effect.gen(function* () {
        releaseGates = yield* Queue.unbounded<Deferred.Deferred<void>>();
        const batch = yield* Effect.forkChild(loadAdvertisedPrices(requests));
        // Hold builds until six are in flight or no further build starts.
        const heldGates: Array<Deferred.Deferred<void>> = [];
        while (heldGates.length < 6) {
          const gate = yield* Queue.take(releaseGates).pipe(
            Effect.timeoutOption("1 second")
          );
          if (Option.isNone(gate)) break;
          heldGates.push(gate.value);
        }
        for (const gate of heldGates) {
          yield* Deferred.succeed(gate, undefined);
        }
        for (
          let remaining = requests.length - heldGates.length;
          remaining > 0;
          remaining -= 1
        ) {
          yield* Deferred.succeed(yield* Queue.take(releaseGates), undefined);
        }
        return { peak: peakInFlightBuilds, results: yield* Fiber.join(batch) };
      })
    );

    expect(outcome.peak).toBe(6);
    expect(outcome.results).toEqual(
      requests.map((request) => ({
        request,
        advertisedPrice: { advertisedPriceToken: JSON.stringify(request) },
      }))
    );
  });
});

describe("preloadPageAdvertisedPrices", () => {
  const [ready, dying] = requests;

  test("seeds the prices that load when another price dies", async () => {
    buildPrice = (request) =>
      request === dying
        ? Effect.die(new Error("defect"))
        : Effect.succeed({ advertisedPriceToken: "ready" });

    assert(ready && dying);
    const preloaded = await Effect.runPromise(
      preloadPageAdvertisedPrices([ready, dying])
    ).finally(() => {
      buildPrice = undefined;
    });

    expect(preloaded).toEqual([
      { request: ready, advertisedPrice: { advertisedPriceToken: "ready" } },
    ]);
  });

  test("leaves every price to the client when pricing cannot start", async () => {
    pricingLive = Layer.effectDiscard(
      Effect.fail(new Error("pricing configuration unavailable"))
    );

    assert(ready);
    const preloaded = await Effect.runPromise(
      preloadPageAdvertisedPrices([ready])
    ).finally(() => {
      pricingLive = undefined;
    });

    expect(preloaded).toEqual([]);
  });

  test("does not log an error when the page preload deadline interrupts in-flight price builds", async () => {
    buildPrice = () => Effect.never;
    const logged: Array<{ level: string; message: unknown }> = [];
    const captureLogger = Logger.make(({ logLevel, message }) => {
      logged.push({ level: logLevel, message });
    });

    assert(ready && dying);
    const preloaded = await Effect.runPromise(
      Effect.gen(function* () {
        const preload = yield* Effect.forkChild(
          preloadPageAdvertisedPrices([ready, dying])
        );
        yield* TestClock.adjust(pagePreloadDeadline);
        return yield* Fiber.join(preload);
      }).pipe(
        Effect.provide(
          Layer.mergeAll(
            Layer.fresh(TestClock.layer()),
            Logger.layer([captureLogger])
          )
        )
      )
    ).finally(() => {
      buildPrice = undefined;
    });

    expect(preloaded).toEqual([]);
    expect(logged.filter((entry) => entry.level === "Error")).toEqual([]);
    expect(logged.some((entry) => entry.level === "Warn")).toBe(true);
  });
});

import { Cause, Effect, Exit, Schema } from "effect";
import {
  type AdvertisedPrice,
  type AdvertisedPriceRequest,
  advertisedPriceRequestEquals,
  type PreloadedAdvertisedPrice,
} from "./advertised-price";

/** One advertised offer per distinct selection, wherever the price is issued. */

const jsonObject = Schema.fromJsonString(Schema.JsonObject);
const json = Schema.fromJsonString(Schema.Unknown);

/** A value as its RPC carries it, without undefined optional properties. */
export const encodeAdvertisedPricePart = (
  value:
    | AdvertisedPriceRequest["reservation"]
    | AdvertisedPrice["quote"]
    | AdvertisedPrice["summary"]
) =>
  Schema.encodeEffect(json)(value).pipe(
    Effect.flatMap(Schema.decodeEffect(jsonObject))
  );

/** The first of each repeated request, in the order they were asked. */
export const distinctAdvertisedPriceRequests = (
  requests: ReadonlyArray<AdvertisedPriceRequest>
) =>
  requests.filter(
    (request, index) =>
      requests.findIndex((candidate) =>
        advertisedPriceRequestEquals(candidate, request)
      ) === index
  );

/**
 * Prices each distinct request with `build`, in order. A price that fails is
 * logged and left out, so it never costs the page the others.
 */
export const priceAdvertisedRequests = Effect.fnUntraced(function* <E, R>(
  requests: ReadonlyArray<AdvertisedPriceRequest>,
  build: (
    request: AdvertisedPriceRequest
  ) => Effect.Effect<AdvertisedPrice, E, R>
) {
  const results = yield* Effect.all(
    distinctAdvertisedPriceRequests(requests).map((request) =>
      build(request).pipe(
        Effect.exit,
        Effect.flatMap(
          Exit.match({
            onFailure: (cause) =>
              Cause.hasInterruptsOnly(cause)
                ? Effect.failCause(cause)
                : Effect.logError("Advertised price load failed", {
                    cause,
                    reservationKind: request.reservation.kind,
                  }).pipe(Effect.as([])),
            onSuccess: (advertisedPrice) =>
              Effect.succeed<Array<PreloadedAdvertisedPrice>>([
                { request, advertisedPrice },
              ]),
          })
        )
      )
    ),
    { concurrency: 6 }
  );

  return results.flat();
});

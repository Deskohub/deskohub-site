import "server-only";

import {
  type AdvertisedPriceRequest,
  advertisedPriceRequestBatchSize,
  type PreloadedAdvertisedPrice,
} from "@deskohub/workspace-domain/features/checkout/advertised-price";
import {
  distinctAdvertisedPriceRequests,
  encodeAdvertisedPricePart,
} from "@deskohub/workspace-domain/features/checkout/advertised-price-batch";
import { checkoutSummarySchema } from "@deskohub/workspace-domain/features/checkout/checkout-summary";
import { coworkReservationQuoteSchema } from "@deskohub/workspace-domain/features/checkout/reservation-quote-cowork";
import { meetingRoomReservationQuoteSchema } from "@deskohub/workspace-domain/features/checkout/reservation-quote-meeting-room";
import { officeReservationQuoteSchema } from "@deskohub/workspace-domain/features/checkout/reservation-quote-office";
import { tableReservationQuoteSchema } from "@deskohub/workspace-domain/features/checkout/reservation-quote-table";
import { Array as Arr, Effect, Schema } from "effect";
import {
  activeScopedPreviewRequest,
  failPreviewBackend,
} from "@/shared/rpc/workspace-backend-preview.server";
import {
  RequestCaller,
  withWorkspaceRpcClient,
} from "@/shared/rpc/workspace-rpc-client.server";

const offer = {
  advertisedPriceToken: Schema.NonEmptyString,
  summary: checkoutSummarySchema,
};

const answeredPricesSchema = Schema.Array(
  Schema.NullOr(
    Schema.Union([
      Schema.Struct({
        ...offer,
        kind: Schema.Literal("cowork"),
        quote: coworkReservationQuoteSchema,
      }),
      Schema.Struct({
        ...offer,
        kind: Schema.Literal("meeting-room"),
        quote: meetingRoomReservationQuoteSchema,
      }),
      Schema.Struct({
        ...offer,
        kind: Schema.Literal("office"),
        quote: officeReservationQuoteSchema,
      }),
      Schema.Struct({
        ...offer,
        kind: Schema.Literal("table"),
        quote: tableReservationQuoteSchema,
      }),
    ])
  )
);

// Names no cause: the answer it would quote holds the sealed offer.
const unreadableAnswer = failPreviewBackend({
  reason: "protocol",
  causeName: "SchemaError",
});

const readBatch = Effect.fnUntraced(function* (
  requests: Arr.NonEmptyReadonlyArray<AdvertisedPriceRequest>
) {
  // Each call checks the request again: it can end between two batches.
  const scoped = yield* activeScopedPreviewRequest();
  if (!scoped) return yield* failPreviewBackend({ reason: "authorization" });
  const payload = yield* Effect.forEach(
    requests,
    ({ locale, submittedCode, reservation }) =>
      Effect.map(encodeAdvertisedPricePart(reservation), (json) => ({
        locale,
        ...(submittedCode !== undefined && { submittedCode }),
        reservation: json,
      }))
  );
  const answer = yield* withWorkspaceRpcClient(
    RequestCaller.public(requests[0].locale),
    scoped.binding,
    (client) => client.advertisedPrices({ requests: payload })
  );
  const prices = yield* Schema.decodeUnknownEffect(answeredPricesSchema)(
    answer
  ).pipe(Effect.catch(() => unreadableAnswer));
  if (prices.length !== requests.length) return yield* unreadableAnswer;

  const priced: PreloadedAdvertisedPrice[] = [];
  for (const [request, advertisedPrice] of Arr.zip(requests, prices)) {
    if (advertisedPrice === null) continue;
    if (advertisedPrice.kind !== request.reservation.kind) {
      return yield* unreadableAnswer;
    }
    priced.push({ request, advertisedPrice });
  }
  return priced;
});

/**
 * The prices the installed preview's own API offers, sealed with its own keys.
 * A price it couldn't make is left out. A failed or unreadable answer fails
 * the read: the website never makes an offer in its place.
 */
export const readInstalledAdvertisedPrices = Effect.fn(
  "reservation.readInstalledAdvertisedPrices"
)(function* (requests: ReadonlyArray<AdvertisedPriceRequest>) {
  const batches = Arr.chunksOf(
    distinctAdvertisedPriceRequests(requests),
    advertisedPriceRequestBatchSize
  );
  return (yield* Effect.forEach(batches, readBatch)).flat();
});

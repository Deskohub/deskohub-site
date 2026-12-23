import "server-only";

import type { PreviewDiscountCodeInput } from "@deskohub/workspace-backend/features/discounts/discount.service";
import { logDiscountFailure } from "@deskohub/workspace-backend/features/discounts/log-discount-failure";
import { Effect, Option, Schema } from "effect";
import { reservationReadsBackend } from "@/shared/rpc/workspace-backend-preview.server";
import {
  RequestCaller,
  withWorkspaceRpcClient,
} from "@/shared/rpc/workspace-rpc-client.server";
import { calculateDiscounts } from "./calculator";
import { loadCalendarDiscountSource } from "./calendar-discount-source.server";
import { getCalendarSaleBookingDate } from "./calendar-sale";
import {
  appliedDiscountCodec,
  type DiscountAdvertisementInput,
  discountAdvertisementQuoteCodec,
  discountQuoteCodec,
} from "./contracts";
import type { DiscountReleaseGates } from "./discount-release-gate.service";
import { DiscountProviderError, PromotionCodeUnavailableError } from "./errors";

/*
 * The discount service's read adapters: they select where a discount read
 * runs, in this process or through the RPC client against a preview backend.
 * They return `undefined` for a local read, which the service then answers.
 */

export const readAdvertisedDiscounts = Effect.fnUntraced(function* (
  input: DiscountAdvertisementInput,
  release: DiscountReleaseGates
) {
  const backend = yield* reservationReadsBackend.pipe(Effect.option);
  if (Option.isNone(backend) || backend.value.transport !== "local") {
    const remote = yield* Effect.gen(function* () {
      const selected = yield* Effect.fromOption(backend);
      const calendarSource = release.calendarSales
        ? yield* Effect.tryPromise(() =>
            loadCalendarDiscountSource(
              getCalendarSaleBookingDate(input.bookedAt)
            )
          )
        : null;
      const { quote, complete } = yield* withWorkspaceRpcClient(
        RequestCaller.public(input.locale),
        selected.preview,
        (client) =>
          client.advertisedDiscountQuote({
            product: input.product,
            discountableSubtotal: input.discountableSubtotal,
            lastServiceDate: input.lastServiceDate,
            bookedAt: input.bookedAt.toString(),
            calendarSource,
          })
      );
      const decoded =
        yield* Schema.decodeUnknownEffect(discountQuoteCodec)(quote);
      return { quote: discountAdvertisementQuoteCodec.make(decoded), complete };
    }).pipe(
      Effect.mapError(
        DiscountProviderError.fromCause({
          reason: "provider_failure",
          message: "The remote advertised discount quote was unavailable.",
        })
      ),
      Effect.tapError((cause) =>
        logDiscountFailure({
          cause,
          reason: cause.reason,
          operation: "discover_advertised_discounts",
          provider: "calendar",
        })
      ),
      Effect.option
    );
    if (Option.isSome(remote)) return remote.value;
    const { quote } = yield* calculateDiscounts({
      ...input,
      candidates: [],
    });
    return {
      quote: discountAdvertisementQuoteCodec.make(quote),
      complete: false,
    };
  }

  return undefined;
});

export const readDiscountCodePreview = Effect.fnUntraced(function* (
  input: PreviewDiscountCodeInput
) {
  const backend = yield* reservationReadsBackend.pipe(
    Effect.mapError(
      (cause) =>
        new DiscountProviderError({
          reason: "provider_failure",
          message: "The discount code preview backend was unavailable.",
          cause,
        })
    )
  );
  if (backend.transport !== "local") {
    const remote = yield* withWorkspaceRpcClient(
      RequestCaller.public(input.locale),
      backend.preview,
      (client) =>
        client.previewDiscountCode({
          baseQuote: input.baseQuote,
          firstServiceDate: input.firstServiceDate,
          submittedCode: input.submittedCode,
        })
    ).pipe(
      Effect.flatMap((result) =>
        result === null
          ? Effect.succeed(null)
          : Schema.decodeUnknownEffect(
              Schema.Struct({
                quote: discountQuoteCodec,
                application: appliedDiscountCodec,
              })
            )(result)
      ),
      Effect.mapError(
        (cause) =>
          new DiscountProviderError({
            reason: "provider_failure",
            message: "The remote discount code preview was unavailable.",
            cause,
          })
      )
    );
    if (remote !== null) return remote;
    return yield* new PromotionCodeUnavailableError({
      reason: "no_eligible_subtotal",
      message: "The discount code has no applicable amount.",
    });
  }
  return undefined;
});

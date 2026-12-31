import "server-only";

import type { PreviewDiscountCodeInput } from "@deskohub/workspace-backend/features/discounts/discount.service";
import { Effect, Option, Result, Schema } from "effect";
import {
  activeScopedPreviewRequest,
  failPreviewBackend,
  reservationReadsBackend,
  type WorkspacePreviewBinding,
} from "@/shared/rpc/workspace-backend-preview.server";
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
import { logDiscountResolutionFailure } from "./resolution-logging";

/*
 * The discount service's read adapters: they select where a discount read
 * runs, in this process or through the RPC client against a preview backend.
 * They return `undefined` for a local read, which the service then answers.
 * The installed adapters have no local read to select.
 */

const readRemoteAdvertisedDiscounts = Effect.fnUntraced(function* <E>(
  input: DiscountAdvertisementInput,
  release: DiscountReleaseGates,
  selectPreview: Effect.Effect<WorkspacePreviewBinding | undefined, E>
) {
  const remote = yield* Effect.gen(function* () {
    const preview = yield* selectPreview;
    const calendarSource = release.calendarSales
      ? yield* Effect.tryPromise(() =>
          loadCalendarDiscountSource(getCalendarSaleBookingDate(input.bookedAt))
        )
      : null;
    const { quote, complete } = yield* withWorkspaceRpcClient(
      RequestCaller.public(input.locale),
      preview,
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
      logDiscountResolutionFailure({
        cause,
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
});

export const readAdvertisedDiscounts = Effect.fnUntraced(function* (
  input: DiscountAdvertisementInput,
  release: DiscountReleaseGates
) {
  const backend = yield* Effect.result(reservationReadsBackend);
  if (Result.isSuccess(backend) && backend.success.transport === "local") {
    return undefined;
  }
  return yield* readRemoteAdvertisedDiscounts(
    input,
    release,
    Effect.map(Effect.fromResult(backend), ({ preview }) => preview)
  );
});

const codePreviewBackendUnavailable = DiscountProviderError.fromCause({
  reason: "provider_failure",
  message: "The discount code preview backend was unavailable.",
});

const readRemoteDiscountCodePreview = Effect.fnUntraced(function* (
  input: PreviewDiscountCodeInput,
  preview: WorkspacePreviewBinding | undefined
) {
  const remote = yield* withWorkspaceRpcClient(
    RequestCaller.public(input.locale),
    preview,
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
});

export const readDiscountCodePreview = Effect.fnUntraced(function* (
  input: PreviewDiscountCodeInput
) {
  const backend = yield* Effect.mapError(
    reservationReadsBackend,
    codePreviewBackendUnavailable
  );
  return backend.transport === "local"
    ? undefined
    : yield* readRemoteDiscountCodePreview(input, backend.preview);
});

/**
 * The paired API of the installed request being served. Refuses a request
 * that ended, and work outside one, instead of asking the ambient settings.
 */
const installedPreview = Effect.flatMap(
  activeScopedPreviewRequest(),
  (scoped) =>
    scoped
      ? Effect.succeed(scoped.binding)
      : failPreviewBackend({ reason: "authorization" })
);

export const readInstalledAdvertisedDiscounts = (
  input: DiscountAdvertisementInput,
  release: DiscountReleaseGates
) => readRemoteAdvertisedDiscounts(input, release, installedPreview);

export const readInstalledDiscountCodePreview = (
  input: PreviewDiscountCodeInput
) =>
  installedPreview.pipe(
    Effect.mapError(codePreviewBackendUnavailable),
    Effect.flatMap((preview) => readRemoteDiscountCodePreview(input, preview))
  );

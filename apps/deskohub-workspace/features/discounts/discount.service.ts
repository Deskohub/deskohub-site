import {
  DiscountService as BackendDiscountService,
  type PreviewDiscountCodeInput,
} from "@deskohub/workspace-backend/features/discounts/discount.service";

export type { DisplayedDiscountAffirmationInput } from "@deskohub/workspace-backend/features/discounts/discount.service";

import { shareAcrossRequests } from "@deskohub/workspace-backend/shared/share-across-requests";
import { Effect, Layer, Option, Schema } from "effect";
import { WorkspaceDatabase } from "@/db/database.service";
import { ReferralService } from "@/features/referrals";
import { CalendarResourceConfigLive } from "@/shared/backend/config/calendar-resource.config";
import { WorkspaceDotyposLayer } from "@/shared/backend/config/dotypos.config";
import { WorkspaceGoogleCalendarLayer } from "@/shared/backend/config/google-calendar.config";
import { reservationReadsBackend } from "@/shared/rpc/workspace-backend-preview.server";
import {
  RequestCaller,
  withWorkspaceRpcClient,
} from "@/shared/rpc/workspace-rpc-client.server";
import { calculateDiscounts } from "./calculator";
import { CalendarDiscountProvider } from "./calendar-discount-provider.service";
import { loadCalendarDiscountSource } from "./calendar-discount-source.server";
import { getCalendarSaleBookingDate } from "./calendar-sale";
import {
  appliedDiscountCodec,
  type DiscountAdvertisementInput,
  discountAdvertisementQuoteCodec,
  discountQuoteCodec,
} from "./contracts";
import { CustomerDiscountProvider } from "./customer-discount-provider.service";
import { DiscountDefinitionRepository } from "./discount-definition.repository";
import {
  DiscountReleaseGateService,
  type DiscountReleaseGates,
} from "./discount-release-gate.service";
import { DiscountProviderError, PromotionCodeUnavailableError } from "./errors";
import { PromotionCodeRepository } from "./promotion-code.repository";
import { PromotionCodeProvider } from "./promotion-code-provider.service";

const readAdvertisedDiscounts = Effect.fnUntraced(function* (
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
    }).pipe(Effect.option);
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

const readDiscountCodePreview = Effect.fnUntraced(function* (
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

// Shared by every discount service; see `makeDiscountServiceLayer`, below.
const processDiscountProviders = shareAcrossRequests(
  Layer.mergeAll(
    CalendarDiscountProvider.Live,
    CustomerDiscountProvider.Default,
    PromotionCodeProvider.Default
  ).pipe(
    Layer.provide(
      Layer.mergeAll(
        Layer.mergeAll(
          DiscountDefinitionRepository.Default,
          PromotionCodeRepository.Default
        ).pipe(Layer.provide(WorkspaceDatabase.Default)),
        WorkspaceGoogleCalendarLayer,
        CalendarResourceConfigLive,
        WorkspaceDotyposLayer
      )
    )
  )
);

export class DiscountService extends BackendDiscountService {
  static Default = BackendDiscountService.withReadAdapters(
    readAdvertisedDiscounts,
    readDiscountCodePreview
  );

  static Live = makeDiscountServiceLayer({
    service: this.Default,
    releaseGates: DiscountReleaseGateService.Live,
    referrals: ReferralService.Live,
  });

  /**
   * The live discounts under release gates the caller already decided, for
   * work that must not read the request, such as a cached render.
   */
  static withReleaseGates = (gates: DiscountReleaseGates) =>
    makeDiscountServiceLayer({
      service: this.Default,
      releaseGates: DiscountReleaseGateService.fromDecisions(gates),
      referrals: ReferralService.Live,
    });
}

/**
 * Builds the discount providers once per process, shared by every discount
 * service: they hold clients and configuration and read nothing from the
 * request. The release gates, the referral service and the discount service
 * over them are built per run, so each run sees its own request's decisions
 * (`DiscountReleaseGateService`, `ReferralReleaseGate`).
 */
export function makeDiscountServiceLayer<E, R>(input: {
  readonly service: typeof DiscountService.Default;
  readonly releaseGates: Layer.Layer<DiscountReleaseGateService>;
  readonly referrals: Layer.Layer<ReferralService, E, R>;
}) {
  return input.service.pipe(
    Layer.provide(
      Layer.mergeAll(
        processDiscountProviders,
        input.releaseGates,
        input.referrals
      )
    )
  );
}

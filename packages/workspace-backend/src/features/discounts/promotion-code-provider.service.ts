import type { DotyposCustomerId } from "@deskohub/dotypos";
import type { SupportedLocale } from "@deskohub/i18n/locale-registry";
import type { WorkspaceProductIdentity } from "@deskohub/workspace-domain/features/checkout/product-identity";
import type { CanonicalPromotionCode } from "@deskohub/workspace-domain/features/discounts/contracts";
import { DiscountCalculationError } from "@deskohub/workspace-domain/features/discounts/discount-calculation-error";
import { discountLabelFor } from "@deskohub/workspace-domain/features/discounts/discount-label";
import { DiscountProviderError } from "@deskohub/workspace-domain/features/discounts/discount-provider-error";
import { workspaceProductTargetMatches } from "@deskohub/workspace-domain/features/discounts/product-target";
import {
  evaluatePromotionAvailability,
  getAvailableVoucherCredit,
  type PromotionAvailabilityFacts,
  type PromotionAvailabilityStage,
} from "@deskohub/workspace-domain/features/discounts/promotion-availability";
import {
  type DiscountCodeConfiguration,
  getPromotionTiming,
  type PromotionCodeConfigurationError,
  type SubmittedPromotionConfiguration,
  type VoucherAvailability,
} from "@deskohub/workspace-domain/features/discounts/promotion-code";
import { PromotionCodeUnavailableError } from "@deskohub/workspace-domain/features/discounts/promotion-code-unavailable";
import {
  type Money,
  sameMoneyUnit,
} from "@deskohub/workspace-domain/shared/money/money";
import { staffLocale } from "@deskohub/workspace-domain/shared/staff-locale";
import { currentInstant } from "@deskohub/workspace-domain/shared/utils/temporal";
import type { EffectDrizzleQueryError } from "drizzle-orm/effect-core";
import { Context, Effect, Layer, Match, Option, Result } from "effect";
import type { DiscountDefinition } from "./discount-definition";
import { DiscountDefinitionRepository } from "./discount-definition.repository";
import { toDiscountDefinitionProviderError } from "./discount-definition-provider-error";
import { deriveOpaqueDiscountId } from "./opaque-discount-id";
import { PromotionCodeRepository } from "./promotion-code.repository";
import type { DiscountCandidate } from "./provider";

type VoucherLabel = (locale: SupportedLocale) => string;
type ProductKey = (product: WorkspaceProductIdentity) => string;

export type PromotionCodeProviderInput = {
  readonly discountableSubtotal: Money;
  readonly dotyposCustomerId: DotyposCustomerId;
  readonly firstServiceDate: string;
  readonly locale: SupportedLocale;
  readonly product: WorkspaceProductIdentity;
  readonly submittedCode?: CanonicalPromotionCode;
};

export type PromotionCodePreviewInput = Omit<
  PromotionCodeProviderInput,
  "dotyposCustomerId"
>;

type PromotionCodeProviderError =
  | PromotionCodeUnavailableError
  | DiscountProviderError;

export interface IPromotionCodeProvider {
  readonly preview: (
    input: PromotionCodePreviewInput
  ) => Effect.Effect<readonly DiscountCandidate[], PromotionCodeProviderError>;
  readonly revalidate: (
    input: PromotionCodeProviderInput
  ) => Effect.Effect<readonly DiscountCandidate[], PromotionCodeProviderError>;
}

export class PromotionCodeProvider extends Context.Service<
  PromotionCodeProvider,
  IPromotionCodeProvider
>()("@deskohub-workspace/discounts/PromotionCodeProvider") {
  static withLabels = (voucherLabel: VoucherLabel, productKey: ProductKey) =>
    Layer.effect(
      this,
      Effect.gen(function* () {
        const promotions = yield* PromotionCodeRepository;
        const definitions = yield* DiscountDefinitionRepository;

        const loadCodeConfiguration = Effect.fn(
          "PromotionCodeProvider.loadCodeConfiguration"
        )((input: { readonly code: CanonicalPromotionCode }) =>
          promotions
            .findByCode({ code: input.code })
            .pipe(
              Effect.mapError(toPromotionCodeProviderError),
              Effect.flatMap(requirePromotionConfiguration)
            )
        );

        const loadDiscountDefinition = Effect.fn(
          "PromotionCodeProvider.loadDiscountDefinition"
        )((input: { readonly configuration: DiscountCodeConfiguration }) =>
          definitions
            .loadById({ discountId: input.configuration.discountId })
            .pipe(Effect.mapError(toDiscountDefinitionProviderError))
        );

        const resolveConfiguredCode = Effect.fn(
          "PromotionCodeProvider.resolveConfiguredCode"
        )(
          (
            input: PromotionCodeProviderInput & {
              readonly configuration: SubmittedPromotionConfiguration;
            }
          ) =>
            Match.value(input.configuration).pipe(
              Match.discriminatorsExhaustive("kind")({
                discount: (configuration) =>
                  promotions
                    .loadDiscountCodeAvailability({
                      promotionCodeId: configuration.promotionCodeId,
                      codeId: configuration.id,
                      dotyposCustomerId: input.dotyposCustomerId,
                    })
                    .pipe(
                      Effect.mapError(toPromotionCodeProviderError),
                      Effect.map((availability) => ({
                        ...input,
                        availability,
                        configuration,
                      })),
                      Effect.tap((input) =>
                        requirePromotionAvailable(
                          input.configuration,
                          "pricingDiscountCode",
                          {
                            audience: input.availability,
                            discountCode: input.configuration,
                            firstServiceDate: input.firstServiceDate,
                            uses: input.availability,
                          }
                        )
                      ),
                      Effect.bind("definition", loadDiscountDefinition),
                      Effect.tap(validateDiscountCodeProduct),
                      Effect.tap(validateFixedAdjustmentCompatibility),
                      Effect.map(toDiscountCodeCandidate)
                    ),
                voucher: (configuration) =>
                  promotions
                    .loadVoucherAvailability({
                      promotionCodeId: configuration.promotionCodeId,
                      voucherId: configuration.id,
                      dotyposCustomerId: input.dotyposCustomerId,
                    })
                    .pipe(
                      Effect.mapError(toPromotionCodeProviderError),
                      Effect.map((availability) => ({
                        ...input,
                        availability,
                        configuration,
                      })),
                      Effect.tap((input) =>
                        requirePromotionAvailable(
                          input.configuration,
                          "pricingVoucher",
                          {
                            audience: input.availability,
                            voucher: input.configuration,
                            voucherUses: input.availability,
                          }
                        )
                      ),
                      Effect.flatMap((input) =>
                        toVoucherCandidate(input, voucherLabel)
                      )
                    ),
              })
            )
        );

        const previewConfiguredCode = Effect.fn(
          "PromotionCodeProvider.previewConfiguredCode"
        )(
          (
            input: PromotionCodePreviewInput & {
              readonly configuration: SubmittedPromotionConfiguration;
            }
          ) =>
            Match.value(input.configuration).pipe(
              Match.discriminatorsExhaustive("kind")({
                discount: (configuration) =>
                  promotions
                    .loadDiscountCodePreviewAvailability({
                      promotionCodeId: configuration.promotionCodeId,
                      codeId: configuration.id,
                    })
                    .pipe(
                      Effect.mapError(toPromotionCodeProviderError),
                      Effect.map((availability) => ({
                        ...input,
                        availability,
                        configuration,
                      })),
                      Effect.tap((input) =>
                        requirePromotionAvailable(
                          input.configuration,
                          "pricingDiscountCodePreview",
                          {
                            discountCode: input.configuration,
                            firstServiceDate: input.firstServiceDate,
                            uses: input.availability,
                          }
                        )
                      ),
                      Effect.bind("definition", loadDiscountDefinition),
                      Effect.tap(validateDiscountCodeProduct),
                      Effect.tap(validateFixedAdjustmentCompatibility),
                      Effect.map(toDiscountCodeCandidate)
                    ),
                voucher: (configuration) =>
                  unavailable(configuration, "customer_ineligible"),
              })
            )
        );

        const resolveCode = Effect.fn("PromotionCodeProvider.resolveCode")(
          (
            input: PromotionCodeProviderInput & {
              readonly code: CanonicalPromotionCode;
            }
          ) =>
            Effect.succeed(input).pipe(
              Effect.bind("at", () => currentInstant),
              Effect.bind("configuration", loadCodeConfiguration),
              Effect.tap(requirePromotionScheduled),
              Effect.flatMap(resolveConfiguredCode)
            )
        );

        const previewCode = Effect.fn("PromotionCodeProvider.previewCode")(
          (
            input: PromotionCodePreviewInput & {
              readonly code: CanonicalPromotionCode;
            }
          ) =>
            Effect.succeed(input).pipe(
              Effect.bind("at", () => currentInstant),
              Effect.bind("configuration", loadCodeConfiguration),
              Effect.tap(requirePromotionScheduled),
              Effect.flatMap(previewConfiguredCode)
            )
        );

        const resolveSubmittedCode = Effect.fn(
          "PromotionCodeProvider.resolveSubmittedCode"
        )(
          (
            input: PromotionCodeProviderInput & {
              readonly code: Option.Option<CanonicalPromotionCode>;
            }
          ) =>
            input.code.pipe(
              Option.map((code) => resolveCode({ ...input, code })),
              Effect.transposeOption
            )
        );

        const resolve = Effect.fn("PromotionCodeProvider.resolve")(
          (input: PromotionCodeProviderInput) =>
            Effect.succeed(input).pipe(
              Effect.let("code", ({ submittedCode }) =>
                Option.fromNullishOr(submittedCode)
              ),
              Effect.bind("candidate", resolveSubmittedCode),
              Effect.map(({ candidate }) => Option.toArray(candidate))
            )
        );

        const revalidate = Effect.fn("PromotionCodeProvider.revalidate")(
          (input: PromotionCodeProviderInput) => resolve(input),
          withProviderAnnotations("revalidate", productKey)
        );

        const preview = Effect.fn("PromotionCodeProvider.preview")(
          (input: PromotionCodePreviewInput) =>
            Option.fromNullishOr(input.submittedCode).pipe(
              Option.map((code) => previewCode({ ...input, code })),
              Effect.transposeOption,
              Effect.map(Option.toArray)
            ),
          withProviderAnnotations("preview", productKey)
        );

        return { preview, revalidate } satisfies IPromotionCodeProvider;
      })
    );
}

const requirePromotionConfiguration = (
  configuration: Option.Option<SubmittedPromotionConfiguration>
) =>
  Option.match(configuration, {
    onNone: () =>
      Effect.fail(
        new PromotionCodeUnavailableError({
          reason: "unknown_code",
          message: "The submitted promotion code does not exist.",
        })
      ),
    onSome: Effect.succeed,
  });

/** The promotion is on and inside its validity window at `at`. */
const requirePromotionScheduled = (input: {
  readonly at: Temporal.Instant;
  readonly configuration: SubmittedPromotionConfiguration;
}) =>
  requirePromotionAvailable(input.configuration, "pricingSchedule", {
    at: input.at,
    promotion: input.configuration,
  });

const requirePromotionAvailable = <Stage extends PromotionAvailabilityStage>(
  configuration: SubmittedPromotionConfiguration,
  stage: Stage,
  facts: PromotionAvailabilityFacts<Stage>
) =>
  Result.match(evaluatePromotionAvailability(stage, facts), {
    onSuccess: () => Effect.void,
    onFailure: ({ reason }) => unavailable(configuration, reason),
  });

const validateDiscountCodeProduct = (input: {
  readonly configuration: DiscountCodeConfiguration;
  readonly definition: DiscountDefinition;
  readonly product: WorkspaceProductIdentity;
}) =>
  input.definition.products.some((product) =>
    workspaceProductTargetMatches(product, input.product)
  )
    ? Effect.void
    : unavailable(input.configuration, "product_ineligible");

const validateFixedAdjustmentCompatibility = (input: {
  readonly configuration: DiscountCodeConfiguration;
  readonly definition: DiscountDefinition;
  readonly discountableSubtotal: Money;
}) => {
  const { adjustment } = input.definition;

  return Match.value(adjustment).pipe(
    Match.discriminatorsExhaustive("kind")({
      percentage: () => Effect.void,
      fixed: (fixedAdjustment) =>
        Option.liftPredicate(
          fixedAdjustment.amount,
          (amount) => !sameMoneyUnit(amount, input.discountableSubtotal)
        ).pipe(
          Option.map(
            (amount) =>
              new DiscountProviderError({
                reason: "malformed_configuration",
                message:
                  "The discount code fixed adjustment is incompatible with the requested subtotal.",
                cause: new DiscountCalculationError({
                  reason:
                    amount.currency !== input.discountableSubtotal.currency
                      ? "currency_mismatch"
                      : "exponent_mismatch",
                  message:
                    "Fixed discount currency and exponent must match the discountable subtotal.",
                  discountId: input.definition.id,
                }),
              })
          ),
          Option.map(Effect.fail),
          Effect.transposeOption,
          Effect.asVoid
        ),
    })
  );
};

const toDiscountCodeCandidate = (input: {
  readonly configuration: DiscountCodeConfiguration;
  readonly definition: DiscountDefinition;
  readonly dotyposCustomerId?: DotyposCustomerId;
  readonly locale: PromotionCodeProviderInput["locale"];
  readonly product: WorkspaceProductIdentity;
}): DiscountCandidate => {
  const timing = getPromotionTiming(input.configuration.validUntil);

  return {
    discount: {
      id: input.definition.id,
      label: discountLabelFor(input.definition.labels, input.locale),
      staffLabel: discountLabelFor(input.definition.labels, staffLocale),
      adjustment: input.definition.adjustment,
      ...timing,
    },
    provenance: {
      providerNamespace: "database-discount-code",
      providerReference: input.configuration.id,
      details: {
        discountCodeId: input.configuration.id,
        storedDiscountId: input.definition.id,
      },
    },
    ...(input.dotyposCustomerId && {
      claim: {
        kind: "discount_code" as const,
        codeId: input.configuration.id,
        storedDiscountId: input.definition.id,
        dotyposCustomerId: input.dotyposCustomerId,
        product: input.product,
      },
    }),
  };
};

const toVoucherCandidate = (
  input: {
    readonly availability: VoucherAvailability;
    readonly configuration: Extract<
      SubmittedPromotionConfiguration,
      { readonly kind: "voucher" }
    >;
    readonly discountableSubtotal: Money;
    readonly dotyposCustomerId: DotyposCustomerId;
    readonly locale: PromotionCodeProviderInput["locale"];
  },
  voucherLabel: VoucherLabel
): Effect.Effect<DiscountCandidate, DiscountProviderError> => {
  const availableAmount = getAvailableVoucherCredit(
    input.configuration.amount,
    input.availability.usedValue
  );
  if (!sameMoneyUnit(availableAmount, input.discountableSubtotal)) {
    return Effect.fail(
      new DiscountProviderError({
        reason: "malformed_configuration",
        message:
          "The voucher credit is incompatible with the requested subtotal.",
        cause: new DiscountCalculationError({
          reason:
            availableAmount.currency !== input.discountableSubtotal.currency
              ? "currency_mismatch"
              : "exponent_mismatch",
          message:
            "Voucher currency and exponent must match the discountable subtotal.",
        }),
      })
    );
  }

  const id = deriveOpaqueDiscountId({
    providerNamespace: "database-voucher",
    providerReference: input.configuration.id,
  });
  return Effect.succeed({
    discount: {
      id,
      label: voucherLabel(input.locale),
      staffLabel: voucherLabel(staffLocale),
      adjustment: { kind: "fixed", amount: availableAmount },
      ...getPromotionTiming(input.configuration.validUntil),
    },
    provenance: {
      providerNamespace: "database-voucher",
      providerReference: input.configuration.id,
      details: { voucherId: input.configuration.id },
    },
    claim: {
      kind: "voucher",
      voucherId: input.configuration.id,
      availableAmount,
      dotyposCustomerId: input.dotyposCustomerId,
    },
  });
};

const unavailable = (
  configuration: SubmittedPromotionConfiguration,
  reason: PromotionCodeUnavailableError["reason"]
) =>
  Effect.fail(
    new PromotionCodeUnavailableError({
      reason,
      message: "The submitted promotion code is unavailable.",
      codeId: configuration.id,
    })
  );

const toPromotionCodeProviderError = (
  cause: EffectDrizzleQueryError | PromotionCodeConfigurationError
) =>
  new DiscountProviderError({
    reason:
      cause._tag === "EffectDrizzleQueryError"
        ? "provider_failure"
        : "malformed_configuration",
    message:
      cause._tag === "EffectDrizzleQueryError"
        ? "Stored promotion codes could not be loaded."
        : "A stored promotion code is malformed.",
    cause,
  });

const withProviderAnnotations =
  (operation: "preview" | "revalidate", productKey: ProductKey) =>
  <A, E>(
    effect: Effect.Effect<A, E>,
    input: Pick<PromotionCodeProviderInput, "product">
  ) =>
    effect.pipe(
      Effect.annotateLogs({
        discountOperation: operation,
        discountProductKind: input.product.kind,
        discountProductKey: productKey(input.product),
      })
    );

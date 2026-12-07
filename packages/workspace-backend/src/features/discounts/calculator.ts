import {
  getCanonicalWorkspaceProductIdentity,
  type WorkspaceProductIdentity,
} from "@deskohub/workspace-domain/features/checkout/product-identity";
import type {
  AppliedDiscount,
  Discount,
  DiscountQuote,
} from "@deskohub/workspace-domain/features/discounts/contracts";
import { applyBasisPoints } from "@deskohub/workspace-domain/features/discounts/discount-arithmetic";
import { DiscountCalculationError } from "@deskohub/workspace-domain/features/discounts/discount-calculation-error";
import {
  type Money,
  moneyWithValue,
  nonNegativeMoneyCodec,
} from "@deskohub/workspace-domain/shared/money/money";
import { Effect, Match, Option, Schema } from "effect";
import { logDiscountFailure } from "./log-discount-failure";
import type { DiscountCandidate } from "./provider";

type DiscountCalculationInput = {
  readonly product: WorkspaceProductIdentity;
  readonly discountableSubtotal: Money;
  readonly candidates: readonly DiscountCandidate[];
};

export type CalculatedDiscountApplication = {
  readonly candidate: DiscountCandidate;
  readonly application: AppliedDiscount;
};

export type DiscountCalculation = {
  readonly quote: DiscountQuote;
  readonly applications: readonly CalculatedDiscountApplication[];
};

type DiscountCalculationState = {
  readonly candidates: readonly DiscountCandidate[];
  readonly index: number;
  readonly remaining: Money;
  readonly applications: readonly CalculatedDiscountApplication[];
};

export const calculateDiscounts = Effect.fn("DiscountCalculator.calculate")(
  (input: DiscountCalculationInput) =>
    Effect.succeed(input).pipe(
      Effect.bind("validatedSubtotal", validateDiscountableSubtotal),
      Effect.bind("calculation", calculateApplications),
      Effect.map(toDiscountCalculation)
    )
);

/**
 * Calculates candidates on the quote's remaining subtotal and appends them,
 * returning the extended quote and the new applications.
 */
export const appendDiscountCalculation = Effect.fn(
  "DiscountCalculator.appendCalculation"
)(
  (input: {
    readonly baseQuote: DiscountQuote;
    readonly candidates: readonly DiscountCandidate[];
  }) =>
    calculateDiscounts({
      product: input.baseQuote.product,
      discountableSubtotal: input.baseQuote.discountedSubtotal,
      candidates: input.candidates,
    }).pipe(
      Effect.map(
        (additional): DiscountCalculation => ({
          quote: {
            product: input.baseQuote.product,
            discountableSubtotal: input.baseQuote.discountableSubtotal,
            discounts: [
              ...input.baseQuote.discounts,
              ...additional.quote.discounts,
            ],
            totalDiscount: moneyWithValue(
              input.baseQuote.totalDiscount.value +
                additional.quote.totalDiscount.value,
              input.baseQuote.totalDiscount
            ),
            discountedSubtotal: additional.quote.discountedSubtotal,
          },
          applications: additional.applications,
        })
      )
    )
);

export const appendDiscounts = Effect.fn("DiscountCalculator.append")(
  (input: {
    readonly baseQuote: DiscountQuote;
    readonly candidates: readonly DiscountCandidate[];
  }) => appendDiscountCalculation(input).pipe(Effect.map(({ quote }) => quote))
);

const validateDiscountableSubtotal = (input: {
  readonly discountableSubtotal: Money;
}) =>
  Schema.decodeEffect(nonNegativeMoneyCodec)(input.discountableSubtotal).pipe(
    Effect.mapError(
      (cause) =>
        new DiscountCalculationError({
          reason: "invalid_discountable_subtotal",
          message:
            "Discountable subtotal must be non-negative integer money with a valid exponent and currency.",
          cause,
        })
    )
  );

const calculateApplications = (input: {
  readonly candidates: readonly DiscountCandidate[];
  readonly validatedSubtotal: Money;
}) =>
  applyNextCandidate({
    nextState: {
      candidates: input.candidates,
      index: 0,
      remaining: input.validatedSubtotal,
      applications: [],
    },
  });

const applyNextCandidate = (input: {
  readonly nextState: DiscountCalculationState;
}): Effect.Effect<
  Pick<DiscountCalculationState, "applications" | "remaining">,
  DiscountCalculationError
> => {
  const state = input.nextState;
  const candidate = state.candidates[state.index];

  if (!candidate || state.remaining.value === 0) {
    return Effect.succeed({
      remaining: state.remaining,
      applications: state.applications,
    });
  }

  return Effect.succeed({
    state,
    candidate,
    remaining: state.remaining,
  }).pipe(
    Effect.bind("appliedValue", (candidateInput) =>
      getAppliedValue(candidateInput).pipe(
        Effect.tapError((cause) =>
          logDiscountFailure({
            cause,
            reason: cause.reason,
            operation: "apply_candidate",
            provider: "calculator",
          })
        ),
        Effect.option
      )
    ),
    Effect.let("nextState", advanceCalculationState),
    Effect.flatMap(applyNextCandidate)
  );
};

const advanceCalculationState = (input: {
  readonly state: DiscountCalculationState;
  readonly candidate: DiscountCandidate;
  readonly appliedValue: Option.Option<number>;
}): DiscountCalculationState =>
  input.appliedValue.pipe(
    Option.map((appliedValue) =>
      toNextCalculationState({ ...input, appliedValue })
    ),
    Option.getOrElse(() => ({
      ...input.state,
      index: input.state.index + 1,
    }))
  );

const getAppliedValue = (input: {
  readonly candidate: DiscountCandidate;
  readonly remaining: Money;
}) => {
  const { adjustment } = input.candidate.discount;

  return Match.value(adjustment).pipe(
    Match.discriminatorsExhaustive("kind")({
      percentage: (percentageAdjustment) =>
        Effect.succeed(
          Math.min(
            input.remaining.value,
            applyBasisPoints(
              input.remaining.value,
              percentageAdjustment.basisPoints
            )
          )
        ),
      fixed: (fixedAdjustment) => {
        if (fixedAdjustment.amount.currency !== input.remaining.currency) {
          return Effect.fail(
            calculationError(
              "currency_mismatch",
              "Fixed discount currency must match the discountable subtotal.",
              input.candidate.discount
            )
          );
        }

        if (fixedAdjustment.amount.exponent !== input.remaining.exponent) {
          return Effect.fail(
            calculationError(
              "exponent_mismatch",
              "Fixed discount exponent must match the discountable subtotal.",
              input.candidate.discount
            )
          );
        }

        return Effect.succeed(
          Math.min(input.remaining.value, fixedAdjustment.amount.value)
        );
      },
    })
  );
};

const toNextCalculationState = (input: {
  readonly state: DiscountCalculationState;
  readonly candidate: DiscountCandidate;
  readonly appliedValue: number;
}): DiscountCalculationState => {
  const amount = moneyWithValue(input.appliedValue, input.state.remaining);
  const subtotalAfter = moneyWithValue(
    input.state.remaining.value - input.appliedValue,
    input.state.remaining
  );
  const discount = toPublicDiscount(input.candidate.discount);

  return {
    ...input.state,
    index: input.state.index + 1,
    remaining: subtotalAfter,
    applications:
      input.appliedValue === 0
        ? input.state.applications
        : [
            ...input.state.applications,
            {
              candidate: input.candidate,
              application: {
                discount,
                subtotalBefore: input.state.remaining,
                amount,
                subtotalAfter,
              },
            },
          ],
  };
};

const toDiscountCalculation = (input: {
  readonly product: WorkspaceProductIdentity;
  readonly validatedSubtotal: Money;
  readonly calculation: Pick<
    DiscountCalculationState,
    "applications" | "remaining"
  >;
}): DiscountCalculation => ({
  quote: {
    product: getCanonicalWorkspaceProductIdentity(input.product),
    discountableSubtotal: input.validatedSubtotal,
    discounts: input.calculation.applications.map(
      ({ application }) => application
    ),
    totalDiscount: moneyWithValue(
      input.validatedSubtotal.value - input.calculation.remaining.value,
      input.validatedSubtotal
    ),
    discountedSubtotal: input.calculation.remaining,
  },
  applications: input.calculation.applications,
});

const calculationError = (
  reason: DiscountCalculationError["reason"],
  message: string,
  discount: Discount
) =>
  new DiscountCalculationError({
    reason,
    message,
    discountId: discount.id,
  });

const toPublicDiscount = (discount: Discount): Discount => ({
  id: discount.id,
  label: discount.label,
  ...(discount.staffLabel !== undefined && {
    staffLabel: discount.staffLabel,
  }),
  adjustment: Match.value(discount.adjustment).pipe(
    Match.discriminatorsExhaustive("kind")({
      percentage: (adjustment) => ({
        kind: adjustment.kind,
        basisPoints: adjustment.basisPoints,
      }),
      fixed: (adjustment) => ({
        kind: adjustment.kind,
        amount: {
          value: adjustment.amount.value,
          exponent: adjustment.amount.exponent,
          currency: adjustment.amount.currency,
        },
      }),
    })
  ),
  ...(discount.expiresAt !== undefined && { expiresAt: discount.expiresAt }),
  ...(discount.countdownStartsAt !== undefined && {
    countdownStartsAt: discount.countdownStartsAt,
  }),
});

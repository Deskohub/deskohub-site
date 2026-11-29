import { Context, Effect, Layer } from "effect";

type DiscountReleaseGateOperation =
  | "quote"
  | "discover_active_sales"
  | "discover_advertised_discounts"
  | "affirm_advertisement"
  | "apply_customer_discount"
  | "affirm_displayed_discounts"
  | "apply_discount_code";

export type DiscountReleaseGates = {
  readonly calendarSales: boolean;
  readonly customerDiscounts: boolean;
  readonly discountCodes: boolean;
};

export interface IDiscountReleaseGateService {
  /**
   * The discount gates' one decision. Every operation reads the same
   * decision; the first one to ask annotates the decision's logs.
   */
  readonly evaluate: (input: {
    readonly operation: DiscountReleaseGateOperation;
  }) => Effect.Effect<DiscountReleaseGates>;
}

export const gatesFromDecision = (
  decision: Effect.Effect<DiscountReleaseGates>
): IDiscountReleaseGateService => ({
  evaluate: Effect.fn("DiscountReleaseGateService.evaluate")((input) =>
    decision.pipe(
      Effect.annotateLogs({
        discountBoundary: "release_gate",
        discountOperation: input.operation,
      })
    )
  ),
});

export class DiscountReleaseGateService extends Context.Service<
  DiscountReleaseGateService,
  IDiscountReleaseGateService
>()("@deskohub-workspace/discounts/DiscountReleaseGateService") {
  /**
   * Gates the caller already decided for this request, for work that must
   * not read the request itself, such as a cached render.
   */
  static fromDecisions = (gates: DiscountReleaseGates) =>
    Layer.succeed(this, gatesFromDecision(Effect.succeed(gates)));
}

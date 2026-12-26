import { paymentAttemptIdSchema } from "@deskohub/workspace-domain/features/checkout/checkout-identifiers";
import { Effect, Layer } from "effect";
import {
  type LatePaymentMoney,
  LatePaymentMoneyError,
  LatePaymentMoneyService,
} from "./late-payment-money.service";

const unanswered = new LatePaymentMoneyError({
  paymentAttemptId: paymentAttemptIdSchema.make("unanswered-attempt"),
  cause: "The synthetic provider did not answer.",
});

/**
 * What the provider says is left of a recovered payment on each check, the
 * last answer repeating. All of it unless a test says otherwise.
 */
export const latePaymentMoneyAnswering = (
  ...answers: readonly (LatePaymentMoney | "unanswered")[]
) => {
  const remaining = [...answers];
  return Layer.succeed(LatePaymentMoneyService, {
    check: () =>
      Effect.suspend(() => {
        const answer =
          (remaining.length > 1 ? remaining.shift() : remaining[0]) ?? "kept";
        return answer === "unanswered"
          ? Effect.fail(unanswered)
          : Effect.succeed(answer);
      }),
  });
};

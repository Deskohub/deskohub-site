import type { PaymentAttemptId } from "@deskohub/workspace-domain/features/checkout/checkout-identifiers";
import { eq } from "drizzle-orm";
import { Context, Data, Duration, Effect, Layer } from "effect";
import { WorkspaceDatabase } from "../../../../db/database.service";
import { orders, paymentAttempts } from "../../../../db/schema";
import { toPaymentAttempt } from "../repositories/payment-attempt.repository";
import { PaymentProviders } from "./payment-provider";
import { isVerifiableProviderPaymentAttempt } from "./verifiable-provider-payment-attempt";

/**
 * What is left of a late payment's money: all of it, none or only a part
 * because the provider gave it back, or an amount the provider no longer
 * confirms.
 */
export type LatePaymentMoney =
  | "kept"
  | "returned"
  | "partly_returned"
  | "unconfirmed";

/** The provider or the database didn't answer, so nothing is known. */
export class LatePaymentMoneyError extends Data.TaggedError(
  "LatePaymentMoneyError"
)<{
  readonly paymentAttemptId: PaymentAttemptId;
  readonly cause: unknown;
}> {}

const verificationDeadline = Duration.seconds(20);

export interface ILatePaymentMoneyService {
  /**
   * Asks the provider whether the late payment is still paid. A recovery can
   * run long after its payment was verified, and staff may have refunded it in
   * between. A payment without a provider to ask, such as a bank transfer,
   * counts as kept.
   */
  readonly check: (
    paymentAttemptId: PaymentAttemptId
  ) => Effect.Effect<LatePaymentMoney, LatePaymentMoneyError>;
}

export class LatePaymentMoneyService extends Context.Service<
  LatePaymentMoneyService,
  ILatePaymentMoneyService
>()("@deskohub-workspace/checkout/LatePaymentMoneyService") {
  static Default = Layer.effect(
    this,
    Effect.gen(function* () {
      const { db } = yield* WorkspaceDatabase;
      const providers = yield* PaymentProviders;

      const check = Effect.fn("LatePaymentMoneyService.check")(
        function* (paymentAttemptId: PaymentAttemptId) {
          const [row] = yield* db
            .select({
              attempt: paymentAttempts,
              correlationId: orders.correlationId,
            })
            .from(paymentAttempts)
            .innerJoin(orders, eq(orders.id, paymentAttempts.orderId))
            .where(eq(paymentAttempts.id, paymentAttemptId))
            .limit(1);
          const attempt = row && toPaymentAttempt(row.attempt);
          if (!attempt || !isVerifiableProviderPaymentAttempt(attempt)) {
            return "kept" as const;
          }
          const verification = yield* providers
            .forAttempt(attempt.provider)
            .verify({
              providerOrderId: attempt.providerOrderId,
              correlationId: row.correlationId,
              amount: attempt.amount,
              securityToken: attempt.securityToken,
              deadline: verificationDeadline,
            });
          if (verification.status === "success") return "kept" as const;
          yield* Effect.logWarning(
            "Provider no longer reports a late payment as paid",
            {
              mismatches: verification.mismatches,
              moneyReturned: verification.moneyReturned,
              providerStatus: verification.providerStatus,
            }
          );
          if (verification.moneyReturned === "fully") return "returned";
          return verification.moneyReturned === "partly"
            ? "partly_returned"
            : "unconfirmed";
        },
        (effect, paymentAttemptId) =>
          effect.pipe(
            Effect.mapError(
              (cause) => new LatePaymentMoneyError({ paymentAttemptId, cause })
            ),
            Effect.annotateLogs({ paymentAttemptId })
          )
      );

      return LatePaymentMoneyService.of({ check });
    })
  );
}

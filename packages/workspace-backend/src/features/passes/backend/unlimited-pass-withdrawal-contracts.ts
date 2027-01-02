import type { CustomerAccountId } from "@deskohub/workspace-domain/features/account/customer-account";
import { getConsumerWithdrawalPeriodCutoff } from "@deskohub/workspace-domain/features/legal/early-performance";
import type { OrderId } from "@deskohub/workspace-domain/features/order/order";
import {
  type PassTier,
  unlimitedPassDays,
} from "@deskohub/workspace-domain/features/passes/pass-offer";
import {
  getUnlimitedPassEndDate,
  getUnlimitedPassWithdrawal,
} from "@deskohub/workspace-domain/features/passes/unlimited-pass";
import { getCoworkReservationInterval } from "@deskohub/workspace-domain/features/reservation/cowork-reservation-time";
import { getWorkspaceDate } from "@deskohub/workspace-domain/features/reservation/reservation-date";
import type {
  WithdrawalAssessment,
  WithdrawalRefundBasis,
} from "@deskohub/workspace-domain/features/withdrawal/withdrawal-assessment";
import { currencyCZK } from "@deskohub/workspace-domain/shared/money/currencies";
import {
  type Money,
  sameMoneyUnit,
} from "@deskohub/workspace-domain/shared/money/money";
import {
  type PlainDate,
  plainDateStringSchema,
} from "@deskohub/workspace-domain/shared/utils/temporal";
import { eq } from "drizzle-orm";
import { Context, Effect, Layer, Option } from "effect";
import {
  WorkspaceDatabase,
  WorkspaceTransaction,
} from "../../../db/database.service";
import { passPurchases } from "../../../db/schema";
import { AccountingDocumentSnapshots } from "../../accounting/accounting-document-snapshots";
import { releaseWithdrawnPromotions } from "../../withdrawal/backend/withdrawn-promotions";
import {
  type ContractWithdrawalRecorder,
  type WithdrawableContract,
  type WithdrawableContractReader,
  WithdrawableContractUnavailableError,
  WithdrawalContractChangedError,
} from "../../withdrawal/withdrawable-contract";
import { getPassWithdrawalLabel } from "./pass-withdrawal-label";
import {
  decodePassWithdrawalOrderId,
  lockPassOrderForWithdrawal,
  markPassWithdrawalRefund,
  paidPassAmount,
  readPaidPassForWithdrawal,
  readPassEarlyPerformanceConsent,
  sameRefundBasis,
} from "./pass-withdrawal-payment";
import { endPassRenewal } from "./unlimited-auto-renewal-ledger";

const kind = "unlimited-pass" as const;

type UnlimitedWithdrawalTerms = WithdrawalAssessment &
  ({ readonly withdrawable: false } | { readonly accessEndsOn: PlainDate });

const assessUnlimitedPassWithdrawal = (input: {
  readonly pass: {
    readonly validFrom: PlainDate;
    readonly validUntil: PlainDate;
    readonly tier: PassTier;
    readonly buyerConfirmationDeliveredAt: Temporal.Instant | null;
  };
  readonly paid: Money;
  readonly now: Temporal.Instant;
  readonly earlyPerformanceConsent: boolean;
}): UnlimitedWithdrawalTerms => {
  const { pass, paid, now, earlyPerformanceConsent } = input;
  const delivery = pass.buyerConfirmationDeliveredAt;
  if (!delivery || Temporal.Instant.compare(delivery, now) > 0) {
    return { withdrawable: false, reason: "not_withdrawable" };
  }
  const periodEndsAt = getConsumerWithdrawalPeriodCutoff(delivery);
  if (Temporal.Instant.compare(now, periodEndsAt) >= 0) {
    return { withdrawable: false, reason: "period_ended" };
  }
  const finalDay = Temporal.PlainDate.from(pass.validUntil).subtract({
    days: 1,
  });
  const interval = getCoworkReservationInterval(
    pass.tier === "open-space" ? "open-space" : "reserved-desk",
    finalDay.toString()
  );
  if (
    earlyPerformanceConsent &&
    Temporal.Instant.compare(now, interval.endsAt) >= 0
  ) {
    return { withdrawable: false, reason: "performance_started" };
  }
  const today = getWorkspaceDate(now);
  const { accessEndsOn: paidDaysEnd, refund } = getUnlimitedPassWithdrawal({
    startDate: pass.validFrom,
    withdrawalDate: plainDateStringSchema.make(today.toString()),
    paid,
  });
  const unstarted = Temporal.PlainDate.from(paidDaysEnd).until(
    getUnlimitedPassEndDate(pass.validFrom)
  ).days;
  const beforeStart = unstarted === unlimitedPassDays;
  const fullRefund = beforeStart || !earlyPerformanceConsent;
  const retainedThrough =
    Temporal.PlainDate.compare(today, finalDay) < 0 ? today : finalDay;
  return {
    withdrawable: true,
    accessEndsOn: beforeStart
      ? pass.validFrom
      : plainDateStringSchema.make(retainedThrough.add({ days: 1 }).toString()),
    refundAmount: fullRefund ? paid : refund,
    refundBasis: fullRefund
      ? { kind: "full" }
      : { kind: "partial", unit: "day", unstarted, total: unlimitedPassDays },
    periodEndsAt,
  };
};

/** The cutoff and refund obligation commit with the buyer's statement. */
const recordUnlimitedPassWithdrawal = Effect.fn(
  "recordUnlimitedPassWithdrawal"
)(function* (input: {
  readonly orderId: OrderId;
  readonly accountId: CustomerAccountId;
  readonly submittedAt: Temporal.Instant;
  readonly paidAmount: Money;
  readonly refundAmount: Money;
  readonly refundBasis: WithdrawalRefundBasis;
}) {
  const { db } = yield* WorkspaceTransaction;
  const [pass] = yield* readPaidPassForWithdrawal(
    db,
    input.orderId,
    input.accountId,
    "unlimited"
  ).for("no key update", { of: passPurchases });
  if (pass?.status !== "active") return;
  const paid = paidPassAmount(pass);
  if (
    !sameMoneyUnit(paid, currencyCZK(0)) ||
    !sameMoneyUnit(paid, input.paidAmount) ||
    paid.value !== input.paidAmount.value
  ) {
    return;
  }
  const earlyPerformanceConsent = yield* readPassEarlyPerformanceConsent(
    db,
    input.orderId
  );
  if (earlyPerformanceConsent === undefined) return;
  const terms = assessUnlimitedPassWithdrawal({
    pass,
    paid,
    now: input.submittedAt,
    earlyPerformanceConsent,
  });
  if (!terms.withdrawable) return;
  const { accessEndsOn, refundAmount: refund, periodEndsAt } = terms;
  if (
    !sameMoneyUnit(refund, input.refundAmount) ||
    refund.value !== input.refundAmount.value ||
    !sameRefundBasis(terms.refundBasis, input.refundBasis)
  ) {
    return;
  }
  yield* db
    .update(passPurchases)
    .set({ status: "withdrawn", accessEndsOn })
    .where(eq(passPurchases.id, input.orderId));
  yield* markPassWithdrawalRefund(pass.attemptId, refund, input.submittedAt);
  if (terms.refundBasis.kind === "full") {
    yield* releaseWithdrawnPromotions({
      paymentAttemptId: pass.attemptId,
      releasedAt: input.submittedAt,
    });
  }
  yield* endPassRenewal(input.orderId, "withdrawn", input.submittedAt);
  return periodEndsAt;
});

/**
 * Locks an Unlimited pass order inside the withdrawal recording transaction
 * before checking the ledger, then verifies the pass terms and commits its
 * cutoff, refund mark, promotion release, and renewal end.
 */
export const prepareUnlimitedPassWithdrawal = (
  contractId: string
): ContractWithdrawalRecorder =>
  Effect.fnUntraced(function* (commitment) {
    const passOrderId = yield* lockPassOrderForWithdrawal(contractId);
    return Effect.gen(function* () {
      if (!passOrderId) {
        return yield* new WithdrawalContractChangedError();
      }
      const periodEndsAt = yield* recordUnlimitedPassWithdrawal({
        orderId: passOrderId,
        accountId: commitment.accountId,
        submittedAt: commitment.submittedAt,
        paidAmount: commitment.paidAmount,
        refundAmount: commitment.refundAmount,
        refundBasis: commitment.refundBasis,
      });
      if (!periodEndsAt) {
        return yield* new WithdrawalContractChangedError();
      }
      return periodEndsAt;
    });
  });

/** Reads Unlimited passes for a withdrawal; cancelling one stays with the website. */
export class UnlimitedPassWithdrawalContracts extends Context.Service<
  UnlimitedPassWithdrawalContracts,
  WithdrawableContractReader
>()("@deskohub/workspace-backend/passes/UnlimitedPassWithdrawalContracts") {
  static Default = Layer.effect(
    this,
    Effect.gen(function* () {
      const { db } = yield* WorkspaceDatabase;
      const snapshots = yield* AccountingDocumentSnapshots;
      return {
        kind,
        find: Effect.fn("UnlimitedPassWithdrawals.find")(
          function* ({ contractId, accountId, locale }) {
            const id = decodePassWithdrawalOrderId(contractId);
            if (Option.isNone(id)) return Option.none();
            const [pass] = yield* readPaidPassForWithdrawal(
              db,
              id.value,
              accountId,
              "unlimited"
            );
            if (!pass) return Option.none();
            const paid = paidPassAmount(pass);
            if (!sameMoneyUnit(paid, currencyCZK(0))) return Option.none();
            const snapshot = yield* snapshots.findPassPurchase(pass.attemptId);
            if (
              snapshot?.orderId !== id.value ||
              snapshot.product.kind !== "unlimited"
            ) {
              return Option.none();
            }
            const business = snapshot.billing.purpose === "business";
            const earlyPerformanceConsent =
              yield* readPassEarlyPerformanceConsent(db, id.value);
            if (earlyPerformanceConsent === undefined) return Option.none();
            return Option.some<WithdrawableContract>({
              ref: { kind, id: id.value },
              label: getPassWithdrawalLabel(pass, locale),
              paidAmount: paid,
              assess: (now) => {
                if (pass.status !== "active") {
                  return { withdrawable: false, reason: "not_withdrawable" };
                }
                if (business) {
                  return { withdrawable: false, reason: "business_purpose" };
                }
                return assessUnlimitedPassWithdrawal({
                  pass,
                  paid,
                  now,
                  earlyPerformanceConsent,
                });
              },
              prepareWithdrawal: prepareUnlimitedPassWithdrawal(id.value),
            });
          },
          Effect.mapError(
            (cause) =>
              new WithdrawableContractUnavailableError({
                kind,
                message:
                  "The Unlimited pass could not be read for a withdrawal.",
                cause,
              })
          )
        ),
      };
    })
  );
}

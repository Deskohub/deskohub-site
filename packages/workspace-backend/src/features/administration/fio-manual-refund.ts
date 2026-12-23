import { reportChanged } from "@deskohub/workspace-domain/features/admin-cli/administration-action";
import { Clock, Data, Effect } from "effect";
import { FioPaymentSettlementRepository } from "../checkout/backend/repositories/fio-payment-settlement.repository";

/** The settlement isn't waiting for a refund, or doesn't exist. */
export class FioRefundUnavailable extends Data.TaggedError(
  "FioRefundUnavailable"
) {}

/**
 * Records that staff refunded a FIO settlement by hand. Recording an already
 * refunded settlement again answers with the first refund.
 */
export const recordFioManualRefund = Effect.fn(
  "administration.recordFioManualRefund"
)(function* (settlementId: string) {
  const settlements = yield* FioPaymentSettlementRepository;
  const now = Temporal.Instant.fromEpochMilliseconds(
    yield* Clock.currentTimeMillis
  );
  const row = yield* settlements.markManualRefunded(settlementId, now);
  if (!row?.refundedAt || !row.orderId)
    return yield* new FioRefundUnavailable();
  // The first refund keeps its own time.
  yield* reportChanged(row.refundedAt.equals(now));
  return { orderId: row.orderId, refundedAt: row.refundedAt.toString() };
});

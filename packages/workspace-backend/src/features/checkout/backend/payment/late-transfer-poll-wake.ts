import { Effect } from "effect";
import { WorkspaceDatabase } from "../../../../db/database.service";
import { FioPollWake } from "../fio/fio-poll-wake.service";
import { QrPaymentRepository } from "../repositories/qr-payment.repository";

const lateTransferReadSpacing = { hours: 1 } as const;

/**
 * Has the bank statement read for QR payments whose window closed. Polling
 * stops with the last payable QR payment, but a transfer can arrive days later.
 */
export const wakeLateTransferPolls = Effect.fn(
  "latePaymentReconciliation.wakeLateTransferPolls"
)(function* (now: Temporal.Instant) {
  const qrPayments = yield* QrPaymentRepository;
  const polls = yield* FioPollWake;
  const { transaction } = yield* WorkspaceDatabase;
  const accounts = yield* qrPayments.findAccountsAwaitingLateTransfers(
    now.subtract(lateTransferReadSpacing)
  );
  const [woken, failures] = yield* Effect.partition(accounts, (accountKey) =>
    transaction(polls.wake(accountKey, { lateTransfers: true })).pipe(
      Effect.tapError((cause) =>
        Effect.logError("Late QR transfer read could not be queued", { cause })
      )
    )
  );
  return { count: woken.length, failed: failures.length };
});

import { workspaceReservationIdSchema } from "@deskohub/workspace-domain/features/reservation/persistence-contracts";
import { withdrawalIdSchema } from "@deskohub/workspace-domain/features/withdrawal/withdrawal-identifiers";
import { instantFromIsoStringSchema } from "@deskohub/workspace-domain/shared/utils/temporal";
import { Duration, Effect, Layer, Match, Schema } from "effect";
import { QueuePublisher } from "../../../../shared/backend/queue/queue-publisher";
import { defineQueueTopic } from "../../../../shared/backend/queue/queue-topic";
import type { SettlementClaim } from "../../../withdrawal/backend/withdrawal.repository";
import {
  PaidFulfillmentQueueError,
  type PaidFulfillmentRequest,
  PaidFulfillmentQueueService as QueueService,
} from "./paid-fulfillment-queue.service";

/** A paid order to fulfill. Its form on the queue, `{ orderId }`, is fixed. */
const paidOrderMessage = Schema.Struct({
  _tag: Schema.tagDefaultOmit("PaidOrder"),
  orderId: workspaceReservationIdSchema,
});

/**
 * A recorded withdrawal to settle, and the claim the message passes on. A
 * worker from before this message drops it, and the scheduled settlement
 * takes over once the claim has lapsed.
 */
const recordedWithdrawalMessage = Schema.Struct({
  _tag: Schema.tagDefaultOmit("RecordedWithdrawal"),
  withdrawal: Schema.Struct({
    id: withdrawalIdSchema.check(Schema.isUUID()),
    claimedAt: instantFromIsoStringSchema,
  }),
});

const paidFulfillmentMessage = Schema.Union([
  paidOrderMessage,
  recordedWithdrawalMessage,
]);

export type PaidFulfillmentMessage = typeof paidFulfillmentMessage.Type;

/** Runs the one of `cases` that a decoded message is. */
export const matchPaidFulfillmentMessage =
  Match.typeTags<PaidFulfillmentMessage>();

/**
 * For a host whose requests queue no withdrawals, so none should arrive. The
 * scheduled settlement takes over once the message's claim has lapsed.
 */
export const leaveWithdrawalToSchedule = ({
  withdrawal,
}: {
  readonly withdrawal: SettlementClaim;
}) =>
  Effect.logWarning("Queued withdrawal left for the scheduled settlement").pipe(
    Effect.annotateLogs({ withdrawalId: withdrawal.id })
  );

/** A withdrawal to settle under the claim its request took. */
type WithdrawalSettlementRequest = { readonly withdrawal: SettlementClaim };

/**
 * One message per order: the key is the order's fulfillment idempotency. A
 * replacement's key names the invoice it replaces, so the order's earlier
 * message, still retained, doesn't absorb it, and each replacement runs once.
 * A withdrawal's key names its claim, so only a new claim queues it again.
 */
export const paidFulfillmentTopic = defineQueueTopic({
  topic: "workspace-paid-fulfillment",
  label: "Paid fulfillment",
  message: Schema.toStandardSchemaV1(paidFulfillmentMessage),
  publish: (input: PaidFulfillmentRequest | WithdrawalSettlementRequest) => {
    if ("withdrawal" in input) {
      const { id } = input.withdrawal;
      // Exact to the microsecond, as the ledger stores the claim.
      const claimedAt = input.withdrawal.claimedAt.toString();
      return {
        message: { withdrawal: { id, claimedAt } },
        key: `withdrawal-settlement:${id}:${claimedAt}`,
      };
    }
    return {
      message: { orderId: input.orderId },
      key: input.replacesInvoiceId
        ? `paid-fulfillment:${input.orderId}:replacing:${input.replacesInvoiceId}`
        : `paid-fulfillment:${input.orderId}`,
    };
  },
  retention: Duration.hours(24),
});

export class PaidFulfillmentQueueService extends QueueService {
  static Default = Layer.effect(
    this,
    Effect.gen(function* () {
      const publisher = yield* QueuePublisher;
      return {
        enqueue: Effect.fn("paidFulfillmentQueue.enqueue")(function* (input) {
          yield* paidFulfillmentTopic.publish(input).pipe(
            Effect.provideService(QueuePublisher, publisher),
            Effect.mapError(
              (cause) =>
                new PaidFulfillmentQueueError({
                  message: "Paid fulfillment could not be enqueued.",
                  cause,
                })
            )
          );
        }),
      };
    })
  );
}

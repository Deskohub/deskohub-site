import { Duration, Effect, Option } from "effect";
import { requestQueuePublisher } from "../../../shared/backend/queue/collected-queue-publisher";
import { QueuePublisher } from "../../../shared/backend/queue/queue-publisher";
import { CacheInvalidation } from "../../../shared/cache-invalidation";
import { reservationInvalidationTags } from "../../../shared/frontend-invalidation-queue";
import {
  readUntilWithinRequest,
  waitWithinRequest,
} from "../../../shared/request-time";
import { paidFulfillmentTopic } from "../../checkout/backend/fulfillment/paid-fulfillment-queue-publication";
import {
  type ContractWithdrawal,
  WithdrawalRepository,
} from "./withdrawal.repository";

/** Kept for giving the claim back when the queue used up the request's time. */
const leastReturnWait = Duration.seconds(1);

/**
 * Hands a withdrawal this request recorded to the worker, and waits for the
 * worker as long as the request has time. The request only reads meanwhile,
 * so the worker stays the one that settles.
 *
 * The request first takes over the recording's claim and passes it on in the
 * message. That keeps the website, which asks for the same settlement after
 * the answer, from starting a second one while the message waits. When the
 * queue takes no message, the recording's claim is put back, and the website
 * or the scheduled settlement settles.
 */
export const handOverRecordedWithdrawal = Effect.fn(
  "withdrawals.handOverRecorded"
)(function* ({
  id,
  contract,
  submittedAt,
}: Pick<ContractWithdrawal, "id" | "contract" | "submittedAt">) {
  const repository = yield* WithdrawalRepository;
  const publisher = requestQueuePublisher(yield* QueuePublisher);
  const claimedAt = Option.flatten(
    yield* waitWithinRequest(
      repository.takeOverClaim({ id, claimedAt: submittedAt })
    )
  ).pipe(
    Option.flatMap(({ settlementClaimedAt }) =>
      Option.fromNullishOr(settlementClaimedAt)
    )
  );
  if (Option.isNone(claimedAt)) {
    return yield* Effect.logInfo(
      "Recorded withdrawal left for the scheduled settlement"
    );
  }
  const claim = { id, claimedAt: claimedAt.value };
  yield* paidFulfillmentTopic.publish({ withdrawal: claim }).pipe(
    Effect.provide(publisher),
    // The queue may still take a message it was slow with. The worker then
    // finds that the message's claim is gone, and does nothing.
    Effect.tapError(() =>
      waitWithinRequest(repository.returnClaim({ ...claim, submittedAt }), {
        atLeast: leastReturnWait,
      })
    )
  );
  const ended = yield* readUntilWithinRequest(
    repository.findByContract(contract),
    Option.match({
      onNone: () => true,
      // A run that left a step for later has given its claim back.
      onSome: ({ settledAt, settlementClaimedAt }) =>
        settledAt !== null || settlementClaimedAt === null,
    })
  );
  if (Option.isNone(ended)) {
    return yield* Effect.logInfo(
      "Recorded withdrawal left for its queued settlement"
    );
  }
  // The worker expires what it changed through a queue of its own. The page
  // this answer leads to must already show the cancelled booking.
  const cache = yield* Effect.serviceOption(CacheInvalidation);
  if (Option.isSome(cache)) {
    yield* cache.value.invalidate(reservationInvalidationTags);
  }
});

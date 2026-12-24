import { randomUUID } from "node:crypto";
import { Context, Effect, Layer } from "effect";
import type { WorkspaceTransaction } from "../../../../db/database.service";
import type { DatabaseQueryError } from "../../../../db/sql-constraint";
import type { QueueMessageSendError } from "../../../../shared/backend/queue/queue-publisher";
import { FioAccountPollRepository } from "./fio-account-poll.repository";

export const fioPollDeliveryExpiry = (now: Temporal.Instant) =>
  new Date(now.add({ minutes: 20 }).epochMilliseconds);

interface IFioPollWake {
  /**
   * Queues a read of the account unless one is already due. With
   * `lateTransfers`, the read runs once more while no QR payment is payable,
   * to find transfers that arrived after their window.
   */
  readonly wake: (
    accountKey: string,
    options?: { readonly lateTransfers: true }
  ) => Effect.Effect<
    void,
    DatabaseQueryError | QueueMessageSendError,
    WorkspaceTransaction
  >;
}

export class FioPollWake extends Context.Service<FioPollWake, IFioPollWake>()(
  "FioPollWake"
) {
  static withPublication = (
    publish: (job: {
      accountKey: string;
      deliveryId: string;
      lateTransfers?: true;
    }) => Effect.Effect<unknown, QueueMessageSendError>
  ) =>
    Layer.effect(
      this,
      Effect.gen(function* () {
        const polls = yield* FioAccountPollRepository;

        return {
          wake: Effect.fn("FioPollWake.wake")(function* (
            accountKey,
            options
          ) {
            yield* polls.initialize(accountKey);
            const poll = yield* polls.lock(accountKey);
            if (!poll)
              return yield* Effect.die(
                "Fio poll wake did not establish an account row"
              );
            const now = yield* polls.currentTime(accountKey);
            if (
              poll.deliveryId &&
              poll.deliveryExpiresAt &&
              poll.deliveryExpiresAt.getTime() > now.epochMilliseconds
            )
              return;

            // Publish under the same lock the consumer takes before checking demand.
            // A rolled-back delivery cannot match any later wake's freshly minted ID.
            const deliveryId = randomUUID();
            yield* polls.update(accountKey, {
              deliveryId,
              deliveryExpiresAt: fioPollDeliveryExpiry(now),
            });
            yield* publish({ accountKey, deliveryId, ...options });
          }),
        };
      })
    );
}

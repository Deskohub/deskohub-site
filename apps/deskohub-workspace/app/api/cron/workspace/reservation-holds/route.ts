import { Effect, Layer } from "effect";
import { ReservationHoldCleanupService } from "@/features/checkout/backend/holds";
import { reservationInvalidationTags } from "@/shared/backend/queue/frontend-invalidation-client";
import { VercelQueuePublisher } from "@/shared/backend/queue/vercel-queue-publisher";
import { defineWorkspaceCron } from "@/shared/backend/service-route";

const cronBatchLimit = 25;

export const GET = defineWorkspaceCron({
  replayInvalidationTags: reservationInvalidationTags,
  operation: "reservationHoldCleanupCron",
  failureMessage: "Reservation hold cleanup failed",
  input: () => ({ now: Temporal.Now.instant(), limit: cronBatchLimit }),
  run: (input) =>
    Effect.flatMap(ReservationHoldCleanupService, (cleanup) =>
      cleanup.sweepExpiredHolds(input)
    ).pipe(
      Effect.provide(
        ReservationHoldCleanupService.Live.pipe(
          Layer.provide(VercelQueuePublisher)
        )
      )
    ),
});

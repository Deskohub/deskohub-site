import { Effect } from "effect";
import { runPassPurchaseReconciliation } from "@/features/passes/backend/pass-purchase-reconciliation";
import { reservationInvalidationTags } from "@/shared/backend/queue/frontend-invalidation-client";
import { VercelQueuePublisher } from "@/shared/backend/queue/vercel-queue-publisher";
import { defineWorkspaceCron } from "@/shared/backend/service-route";

export const maxDuration = 300;

export const GET = defineWorkspaceCron({
  replayInvalidationTags: reservationInvalidationTags,
  operation: "passPurchaseReconciliationCron",
  failureMessage: "Pass purchase reconciliation failed",
  input: () => ({ now: Temporal.Now.instant(), limit: 15 }),
  run: (input) =>
    runPassPurchaseReconciliation(input).pipe(
      Effect.provide(VercelQueuePublisher)
    ),
});

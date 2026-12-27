import { WorkspaceDatabase } from "@deskohub/workspace-backend/db/database.service";
import { AuthCleanupService } from "@deskohub/workspace-backend/features/account/backend/auth/auth-cleanup.service";
import { MarketingConsentLedger } from "@deskohub/workspace-backend/features/legal/backend/marketing-consent-ledger";
import { Effect, Layer } from "effect";
import { schedulerCronRoute } from "./worker-routes";

const CleanupLive = Layer.mergeAll(
  AuthCleanupService.Default,
  MarketingConsentLedger.Default
).pipe(Layer.provide(WorkspaceDatabase.Default));

/**
 * The daily customer data sweep, invoked by the `workspace-auth-cleanup`
 * Cloud Scheduler job: expired auth-schema rows and replaced marketing
 * consents past their retention. Both sweeps run before either failure is
 * reported. The cleanup layer is provided per run; its database pool is the
 * process-wide shared Workspace pool.
 */
export const authCleanupRoute = (
  cleanup: Layer.Layer<
    AuthCleanupService | MarketingConsentLedger
  > = CleanupLive
) =>
  schedulerCronRoute({
    path: "/api/cron/workspace/auth-cleanup",
    failureMessage: "Customer account cleanup failed",
    input: () => ({ now: new Date() }),
    run: (input) =>
      Effect.gen(function* () {
        const auth = yield* AuthCleanupService;
        const consents = yield* MarketingConsentLedger;
        const replacedMarketingConsents = yield* Effect.exit(
          consents.deleteExpiredReplaced
        );
        const authRows = yield* auth.deleteExpiredRows(input);
        return {
          ...authRows,
          replacedMarketingConsents: yield* replacedMarketingConsents,
        };
      }).pipe(Effect.provide(cleanup)),
  });

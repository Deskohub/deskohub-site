import { AuthCleanupService } from "@deskohub/workspace-backend/features/account/backend/auth/auth-cleanup.service";
import { Effect, type Layer } from "effect";
import { schedulerCronRoute } from "./worker-routes";

/**
 * The daily auth-schema sweep, invoked by the `workspace-auth-cleanup`
 * Cloud Scheduler job. The cleanup layer is provided per run; its database
 * pool is the process-wide shared Workspace pool.
 */
export const authCleanupRoute = (
  cleanup: Layer.Layer<AuthCleanupService> = AuthCleanupService.Live
) =>
  schedulerCronRoute({
    path: "/api/cron/workspace/auth-cleanup",
    failureMessage: "Customer account cleanup failed",
    input: () => ({ now: new Date() }),
    run: (input) =>
      Effect.flatMap(AuthCleanupService, (service) =>
        service.deleteExpiredRows(input)
      ).pipe(Effect.provide(cleanup)),
  });

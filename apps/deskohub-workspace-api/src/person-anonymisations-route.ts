import { PersonAnonymisationWorker } from "@deskohub/workspace-backend/features/account/backend/person-anonymisation-worker";
import { WorkerPersonAnonymisationLive } from "@deskohub/workspace-backend/workers/person-anonymisation-live";
import { Effect, type Layer } from "effect";
import { schedulerCronRoute } from "./worker-routes";

const personAnonymisationBatchLimit = 25;

/**
 * Deletes the PostHog persons of deleted accounts and of accounts that opted
 * out of analytics, invoked by the `workspace-person-anonymisations` Cloud
 * Scheduler job. Whatever a run can't finish stays recorded for a later one.
 * The worker layer, and with it the PostHog and database config, is built per
 * run.
 */
export const personAnonymisationsRoute = (
  worker: Layer.Layer<
    PersonAnonymisationWorker,
    unknown
  > = WorkerPersonAnonymisationLive
) =>
  schedulerCronRoute({
    path: "/api/cron/workspace/person-anonymisations",
    failureMessage: "PostHog person anonymisation failed",
    input: () => ({ limit: personAnonymisationBatchLimit }),
    run: (input) =>
      Effect.flatMap(PersonAnonymisationWorker, (service) =>
        service.run(input)
      ).pipe(Effect.provide(worker)),
  });

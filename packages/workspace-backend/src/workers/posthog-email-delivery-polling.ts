import type { EffectDrizzleQueryError } from "drizzle-orm/effect-core";
import { Context, Effect, Layer, Option } from "effect";
import { WorkspaceDatabase } from "../db/database.service";
import { HostFeatureFlagSources } from "../features/feature-flags/backend/host-feature-flag-sources";
import { dispatchDeliveryReport } from "../shared/backend/email/delivery-reports";
import { postHogDeliveryReport } from "../shared/backend/email/posthog-delivery-report";
import { PostHogEmailDeliveryRepository } from "../shared/backend/email/posthog-email-deliveries.repository";
import {
  type PostHogEmailDeliveryPollSummary,
  type PostHogEmailDeliveryPollTrigger,
  pollPostHogEmailDeliveries,
} from "../shared/backend/email/posthog-email-delivery-poll";
import { PostHogEmailStatusReader } from "../shared/backend/email/posthog-email-status-reader";
import { deploymentStageConfig } from "../shared/deployment/deployment-stage.config";
import { standaloneDeliveryReportHandlers } from "./email-delivery-report-handlers";

/**
 * Reads PostHog's status of pending PostHog email deliveries and reports
 * final statuses to the delivery-report handlers.
 */
export class WorkerPostHogEmailDeliveryPolling extends Context.Service<
  WorkerPostHogEmailDeliveryPolling,
  {
    readonly poll: (
      trigger: PostHogEmailDeliveryPollTrigger
    ) => Effect.Effect<
      PostHogEmailDeliveryPollSummary,
      EffectDrizzleQueryError
    >;
  }
>()("@deskohub/workspace/WorkerPostHogEmailDeliveryPolling") {
  /**
   * Polls with PostHog's status reader and the worker's database, reporting
   * as this deployment's stage. Every config, PostHog's included, is read
   * when the layer is built, so build it per run.
   */
  static Live = Layer.unwrap(
    Effect.map(PostHogEmailStatusReader, ({ read }) => {
      if (Option.isNone(read)) {
        return Layer.succeed(this, {
          poll: () => Effect.succeed({ outcome: "not-configured" }),
        });
      }
      return Layer.effect(
        this,
        Effect.gen(function* () {
          const deploymentEnvironment = yield* deploymentStageConfig;
          const repository = yield* PostHogEmailDeliveryRepository;
          const flagSources = yield* HostFeatureFlagSources;
          return {
            poll: (trigger: PostHogEmailDeliveryPollTrigger) =>
              pollPostHogEmailDeliveries({
                trigger,
                read,
                report: (delivery) =>
                  dispatchDeliveryReport(
                    postHogDeliveryReport({
                      ...delivery,
                      deploymentEnvironment,
                    }),
                    standaloneDeliveryReportHandlers
                  ).pipe(
                    Effect.provideService(HostFeatureFlagSources, flagSources)
                  ),
              }).pipe(
                Effect.provideService(
                  PostHogEmailDeliveryRepository,
                  repository
                )
              ),
          };
        })
      ).pipe(
        Layer.provide(PostHogEmailDeliveryRepository.Default),
        Layer.provide(WorkspaceDatabase.Default)
      );
    })
  ).pipe(Layer.provide(PostHogEmailStatusReader.Live));
}

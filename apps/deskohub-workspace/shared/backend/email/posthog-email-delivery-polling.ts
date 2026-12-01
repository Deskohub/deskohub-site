import "server-only";

import type { EffectDrizzleQueryError } from "drizzle-orm/effect-core";
import { Context, Effect, Layer } from "effect";
import { WorkspaceDatabase } from "@/db/database.service";
import { env } from "@/env";
import {
  DeliveryReportHandlersLive,
  deliveryReportHandlers,
} from "./delivery-report-handlers";
import {
  type DeliveryReportHandler,
  dispatchDeliveryReport,
} from "./delivery-reports";
import { postHogDeliveryReport } from "./posthog-delivery-report";
import { PostHogEmailDeliveryRepository } from "./posthog-email-deliveries.repository";
import {
  type PostHogEmailDeliveryPollSummary,
  type PostHogEmailDeliveryPollTrigger,
  pollPostHogEmailDeliveries,
} from "./posthog-email-delivery-poll";

export type {
  PostHogEmailDeliveryPollSummary,
  PostHogEmailDeliveryPollTrigger,
} from "./posthog-email-delivery-poll";

import { PostHogEmailStatusReader } from "./posthog-email-status-reader";

/**
 * Reads PostHog's status of pending PostHog email deliveries and reports
 * final statuses to the delivery-report handlers.
 */
export class PostHogEmailDeliveryPolling extends Context.Service<
  PostHogEmailDeliveryPolling,
  {
    readonly poll: (
      trigger: PostHogEmailDeliveryPollTrigger
    ) => Effect.Effect<
      PostHogEmailDeliveryPollSummary,
      EffectDrizzleQueryError
    >;
  }
>()("@deskohub/workspace/PostHogEmailDeliveryPolling") {
  /**
   * Polls with the deployment's PostHog status reader and delivery
   * repository, reporting final statuses to `handlers` as reports of
   * `deploymentEnvironment`.
   */
  static reportingTo = <R>(
    handlers: readonly DeliveryReportHandler<R>[],
    deploymentEnvironment: string
  ) =>
    Layer.effect(
      this,
      Effect.Do.pipe(
        Effect.bind("reader", () => Effect.service(PostHogEmailStatusReader)),
        Effect.bind("repository", () =>
          Effect.service(PostHogEmailDeliveryRepository)
        ),
        Effect.bind("handlerContext", () => Effect.context<R>()),
        Effect.map(({ reader, repository, handlerContext }) => ({
          poll: (trigger: PostHogEmailDeliveryPollTrigger) =>
            pollPostHogEmailDeliveries({
              trigger,
              read: reader.read,
              report: (delivery) =>
                dispatchDeliveryReport(
                  postHogDeliveryReport({ ...delivery, deploymentEnvironment }),
                  handlers
                ).pipe(Effect.provideContext(handlerContext)),
            }).pipe(
              Effect.provideService(PostHogEmailDeliveryRepository, repository)
            ),
        }))
      )
    );

  /** Reads the deployment environment when built, like the Resend webhook. */
  static Live: Layer.Layer<PostHogEmailDeliveryPolling> = Layer.unwrap(
    Effect.sync(() => this.reportingTo(deliveryReportHandlers, env.VERCEL_ENV))
  ).pipe(
    Layer.provide(
      Layer.mergeAll(
        PostHogEmailDeliveryRepository.Default.pipe(
          Layer.provide(WorkspaceDatabase.Default)
        ),
        DeliveryReportHandlersLive,
        PostHogEmailStatusReader.Live
      )
    ),
    Layer.orDie
  );
}

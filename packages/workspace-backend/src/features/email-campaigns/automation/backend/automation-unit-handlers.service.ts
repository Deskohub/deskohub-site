import type { AutomationWorkUnitKind } from "@deskohub/workspace-domain/features/email-campaigns/automation/automation-work-units";
import { Context, Effect, Layer } from "effect";
import { WorkspaceDatabase } from "../../../../db/database.service";
import { WorkspaceDotyposLayer } from "../../../../shared/backend/config/dotypos.config";
import { PassReminderReads } from "../../../passes/backend/pass-reminder-reads.service";
import { ReservationActivitySweep } from "../../../reservation/backend/reservation-activity-sweep.service";
import { CampaignBatchDelivery } from "../../backend/campaign-batch-delivery.service";
import { CampaignCandidateRepository } from "../../backend/campaign-candidate.repository";
import { CampaignEmailConfig } from "../../backend/campaign-email.config";
import { CampaignRecipientService } from "../../backend/campaign-recipient.service";
import { AutomationConditionEvaluation } from "./automation-condition-evaluation.service";
import { AutomationEvaluationFacts } from "./automation-evaluation-facts.service";
import { makePreviewUnitHandler } from "./automation-preview-unit";
import { AutomationRunSettlement } from "./automation-run-settlement.service";
import type { RegisteredAutomationUnitHandler } from "./automation-unit-handler";
import { makeConditionHandler } from "./condition";
import { makeDeliverHandler } from "./deliver";
import { makeFireChunkHandler } from "./fire-chunk";
import { makeIntakeHandler } from "./intake";
import { makePassReminderIntakeHandler } from "./pass-reminder-intake";
import { CoworkPassesReleaseGateForReminders } from "./pass-reminder-release";
import { makeSweepPageHandler } from "./sweep-page";

interface IAutomationUnitHandlers {
  readonly byKind: ReadonlyMap<
    AutomationWorkUnitKind,
    RegisteredAutomationUnitHandler
  >;
  /**
   * The kinds this deployment claims, promotes and reaps. A unit of any
   * other kind waits for a deployment that supports it (§9.1).
   */
  readonly supportedKinds: ReadonlyArray<AutomationWorkUnitKind>;
}

/** The unit kinds this deployment runs. */
export class AutomationUnitHandlers extends Context.Service<
  AutomationUnitHandlers,
  IAutomationUnitHandlers
>()("@deskohub-workspace/email-campaigns/AutomationUnitHandlers") {
  static layer = <R>(
    handlers: Effect.Effect<
      ReadonlyArray<RegisteredAutomationUnitHandler>,
      never,
      R
    >
  ) =>
    Layer.effect(
      this,
      Effect.map(handlers, (registered) => ({
        byKind: new Map(registered.map((handler) => [handler.kind, handler])),
        supportedKinds: registered.map((handler) => handler.kind),
      }))
    );

  /**
   * Sweep pages, dry-run previews, intake, schedule fire chunks, conditions
   * and deliveries, with one provider list for all of them.
   */
  static Live = this.layer(
    Effect.all([
      makeSweepPageHandler,
      makePreviewUnitHandler,
      makeIntakeHandler,
      makePassReminderIntakeHandler,
      makeFireChunkHandler,
      makeConditionHandler,
      makeDeliverHandler,
    ])
  ).pipe(
    Layer.provide(
      Layer.mergeAll(
        ReservationActivitySweep.Default,
        WorkspaceDatabase.Default,
        WorkspaceDotyposLayer,
        CampaignRecipientService.Live,
        AutomationEvaluationFacts.Live,
        AutomationConditionEvaluation.Live,
        CampaignCandidateRepository.Live,
        CampaignEmailConfig.Default,
        CampaignBatchDelivery.Live,
        AutomationRunSettlement.Default
      )
    ),
    Layer.provide(
      Layer.mergeAll(
        CoworkPassesReleaseGateForReminders,
        PassReminderReads.Default.pipe(
          Layer.provide(
            Layer.merge(WorkspaceDatabase.Default, WorkspaceDotyposLayer)
          )
        )
      )
    )
  );
}

import { Context, Effect, Layer } from "effect";
import { WorkspaceDatabase } from "../../../../db/database.service";
import type { DatabaseQueryError } from "../../../../db/sql-constraint";
import { CustomerEventReconciler } from "../../../../shared/backend/customer-events/customer-event-reconciler";
import { ReservationActivitySweep } from "../../../reservation/backend/reservation-activity-sweep.service";
import type { ReservationVisits } from "../../../reservation/backend/reservation-visits.service";
import { planAutomationUnits } from "./automation-unit-planning";
import { dueVisitCapture } from "./automation-visit-demand";
import { plannedSweepPage } from "./sweep-page";

/** What planner step 3 did, for the plan summary. */
type AutomationSweepPlan = {
  readonly sweepPagesPlanned: number;
  /** Failed sweep pages whose backoff passed, planned again. */
  readonly sweepPagesReplanned: number;
  readonly eventsReconciled: number;
};

interface IAutomationSweepPlanning {
  /**
   * Planner step 3: plans a sweep page for each source with none open
   * (`planAutomationUnits`), replanning a failed page after its backoff,
   * and reconciles captured events. Runs its own short idempotent
   * transactions, so overlapping planners are harmless.
   */
  readonly plan: (
    at: Temporal.Instant,
    visits?: ReservationVisits["Service"]
  ) => Effect.Effect<AutomationSweepPlan, DatabaseQueryError>;
}

export class AutomationSweepPlanning extends Context.Service<
  AutomationSweepPlanning,
  IAutomationSweepPlanning
>()("@deskohub-workspace/email-campaigns/AutomationSweepPlanning") {
  static Default = Layer.effect(
    this,
    Effect.gen(function* () {
      const { db, transaction } = yield* WorkspaceDatabase;
      const sweep = yield* ReservationActivitySweep;
      const reconciler = yield* CustomerEventReconciler;

      return {
        plan: Effect.fn("AutomationSweepPlanning.plan")(function* (
          at: Temporal.Instant,
          visits?: ReservationVisits["Service"]
        ) {
          const capture = visits
            ? yield* dueVisitCapture(db, visits, at)
            : "history";
          const pages = yield* transaction(
            sweep
              .duePages(at, capture)
              .pipe(
                Effect.flatMap((pages) =>
                  planAutomationUnits(pages.map(plannedSweepPage), at)
                )
              )
          );
          const { booked, cancelled, accountCreated } =
            yield* reconciler.reconcile;
          return {
            sweepPagesPlanned: pages.planned,
            sweepPagesReplanned: pages.replanned.length,
            eventsReconciled: booked + cancelled + accountCreated,
          };
        }),
      } satisfies IAutomationSweepPlanning;
    })
  );

  static Live = this.Default.pipe(
    Layer.provide(
      Layer.mergeAll(
        WorkspaceDatabase.Default,
        ReservationActivitySweep.Default,
        CustomerEventReconciler.Live
      )
    )
  );
}

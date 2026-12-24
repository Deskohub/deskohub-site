import {
  type DotyposCustomerId,
  DotyposCustomerIdSchema,
  type DotyposService,
} from "@deskohub/dotypos";
import {
  type AutomationConditionFilter,
  type AutomationFlowType as AutomationFlow,
  type AutomationStepType as AutomationStep,
  automationOneOffCampaignGapMaxDays,
} from "@deskohub/workspace-admin-api";
import {
  type AudienceFilter,
  type AudienceFilterOutcome,
  audienceReservationStatusesOf,
} from "@deskohub/workspace-domain/features/email-campaigns/audience-filter";
import {
  type AutomationPreviewId,
  type AutomationStepId,
  type AutomationWorkUnitId,
  automationPreviewIdSchema,
} from "@deskohub/workspace-domain/features/email-campaigns/automation/automation-identifiers";
import type { AutomationTriggerKind } from "@deskohub/workspace-domain/features/email-campaigns/automation/automation-states";
import { automationTickAtOrAfter } from "@deskohub/workspace-domain/features/email-campaigns/automation/automation-ticks";
import {
  automationTriggerKind,
  isPassReminderTrigger,
} from "@deskohub/workspace-domain/features/email-campaigns/automation/automation-triggers";
import type { AutomationConditionAudienceMissing } from "@deskohub/workspace-domain/features/email-campaigns/automation/errors";
import type { CampaignId } from "@deskohub/workspace-domain/features/email-campaigns/campaign-identifiers";
import type { CampaignRecipientResolutionError } from "@deskohub/workspace-domain/features/email-campaigns/errors";
import type { WorkspaceReservationId } from "@deskohub/workspace-domain/features/reservation/persistence-contracts";
import { currentInstant } from "@deskohub/workspace-domain/shared/utils/temporal";
import type { CampaignPurpose } from "@deskohub/workspace-email-body/features/email-campaigns/body/campaign-content";
import { and, eq, inArray, ne } from "drizzle-orm";
import { Data, Effect, Match, Option, Schema } from "effect";
import {
  WorkspaceDatabase,
  WorkspaceTransaction,
} from "../../../../db/database.service";
import { toStoredInstant } from "../../../../db/instant";
import {
  emailCampaignAutomationPreviews as previews,
  emailCampaignAutomationRuns as runs,
  workspaceReservations,
} from "../../../../db/schema";
import type { DatabaseQueryError } from "../../../../db/sql-constraint";
import { customersHoldingCoveringPass } from "../../../passes/backend/customer-pass-coverage";
import {
  type ReservationVisit,
  ReservationVisits,
} from "../../../reservation/backend/reservation-visits.service";
import {
  type AudienceEvaluationContext,
  type AudienceFactSource,
  AudienceScope,
} from "../../backend/audience-evaluation-context";
import { CampaignCandidateRepository } from "../../backend/campaign-candidate.repository";
import { byRecipientPreference } from "../../backend/campaign-mailbox";
import { consentingCampaignCustomers } from "../../backend/campaign-reachability";
import { CampaignRecipientService } from "../../backend/campaign-recipient.service";
import {
  countsSimulatedSendsIn,
  type ReplayedEvent,
  replayCustomerEvents,
  replayedFilter,
  type SendGuardSkipReason,
  type SendPolicyFacts,
  type SendStep,
  sendStepOf,
  simulatedRunOutcome,
  simulateRun,
  simulateSharedSends,
} from "../automation-dry-run-simulation";
import {
  readsTriggeringVisit,
  triggeringVisitVerdict,
  type WorkspaceCancellations,
  withdrawnByCancellation,
  withdrawnByWorkspaceCancellation,
} from "../automation-trigger-verification";
import { AutomationConditionEvaluation } from "./automation-condition-evaluation.service";
import { customersAlreadySentOnce } from "./automation-customer-claims";
import {
  AutomationEvaluationFacts,
  type AutomationEvaluationPlan,
} from "./automation-evaluation-facts.service";
import { loadAddressKeysOf } from "./automation-fire-addresses";
import {
  type AutomationPreviewOutcomeRow,
  type AutomationPreviewRow,
  closePreview,
  correctPreviewRows,
  previewUnitKey,
  type ReplayEvent,
  recordPreviewUnit,
  replayEventScope,
  selectReplayEvents,
  selectSharedAddressRows,
} from "./automation-previews";
import {
  isOfTriggerStay,
  isPaidAsTriggerRequires,
  loadPaidReservations,
  loadStayTiers,
  loadStayVisits,
  mayBeOfTriggerStay,
  type StayVisit,
  triggerPayment,
  triggerStay,
} from "./automation-trigger-qualification";
import {
  type AutomationUnitDefect,
  AutomationUnitFetchFailure,
  type AutomationUnitHandler,
  automationUnitDeadlineMissLimit,
  type ClaimedAutomationUnit,
  type PlannedAutomationUnit,
  registerAutomationUnitHandler,
} from "./automation-unit-handler";
import { loadAutomationWorkingCopy } from "./automation-working-copy";

const previewUnitSubjectSchema = Schema.Struct({
  previewId: automationPreviewIdSchema,
  customerIds: Schema.Array(DotyposCustomerIdSchema),
});
type PreviewUnitSubject = typeof previewUnitSubjectSchema.Type;

/** The `preview` unit that evaluates one packed chunk of a dry run's customers. */
export const plannedPreviewUnit = (input: {
  readonly previewId: AutomationPreviewId;
  readonly campaignId: CampaignId;
  /** The chunk's position in the dry run, from 0. */
  readonly index: number;
  readonly customers: readonly DotyposCustomerId[];
  readonly requestCost: number;
}): PlannedAutomationUnit => ({
  kind: "preview",
  key: previewUnitKey(input.previewId, input.index),
  campaignId: input.campaignId,
  subject: Schema.encodeSync(previewUnitSubjectSchema)({
    previewId: input.previewId,
    customerIds: input.customers,
  }),
  requestCost: input.requestCost,
});

/** What a preview unit's fetch found and computed. */
type PreviewUnitFetch = Data.TaggedEnum<{
  /** The dry run is gone or no longer running; the unit writes nothing. */
  Closed: Record<never, never>;
  /** The working copy no longer has the dry run's draft hash. */
  Changed: Record<never, never>;
  Evaluated: { readonly rows: readonly AutomationPreviewOutcomeRow[] };
}>;
const PreviewUnitFetch = Data.taggedEnum<PreviewUnitFetch>();

/** The dry run a unit found: closed, changed, or ready to evaluate. */
type LoadedPreviewJob =
  | Exclude<PreviewUnitFetch, { readonly _tag: "Evaluated" }>
  | { readonly _tag: "Ready"; readonly job: PreviewJob };

/** The working copy a running dry run evaluates, as the unit read it. */
type PreviewJob = {
  readonly preview: AutomationPreviewRow;
  readonly flow: AutomationFlow;
  readonly audienceFilter: AudienceFilter;
  readonly purpose: CampaignPurpose;
  /** Replay only: the unit's customers' share of the replayed events. */
  readonly events: readonly ReplayEvent[];
};

/** A condition referencing a saved audience that's gone ends the run unavailable. */
class PreviewConditionUnavailable extends Data.TaggedError(
  "PreviewConditionUnavailable"
)<{
  readonly stepId: AutomationStepId;
  readonly at: Temporal.Instant;
}> {}

/**
 * The `preview` unit (design §8): evaluates one chunk of a dry run's
 * customers against the working copy and records the computed outcomes.
 * Facts are fetched once per invocation and never stored (D35). The dry
 * run doesn't depend on the campaign's status, so the commit takes no
 * lifecycle lock; a changed working copy supersedes the dry run instead.
 */
export const makePreviewUnitHandler = Effect.gen(function* () {
  const { db, transaction } = yield* WorkspaceDatabase;
  const facts = yield* AutomationEvaluationFacts;
  const recipients = yield* CampaignRecipientService;
  const conditions = yield* AutomationConditionEvaluation;
  const candidates = yield* CampaignCandidateRepository;
  const context = yield* Effect.context<WorkspaceDatabase | DotyposService>();

  const databaseFailure = (cause: DatabaseQueryError) =>
    new AutomationUnitFetchFailure({ code: "database", cause });
  const evaluationFailure = (cause: CampaignRecipientResolutionError) =>
    new AutomationUnitFetchFailure({ code: "evaluation", cause });

  /** Reads the running dry run, its working copy and its events in one snapshot. */
  const loadJob = (subject: PreviewUnitSubject) =>
    transaction(
      selectPreview(subject.previewId).pipe(
        Effect.flatMap(
          Option.match({
            onNone: () =>
              Effect.succeed<LoadedPreviewJob>(PreviewUnitFetch.Closed()),
            onSome: (preview) =>
              preview.status !== "running"
                ? Effect.succeed<LoadedPreviewJob>(PreviewUnitFetch.Closed())
                : loadCurrentJob(preview, subject.customerIds),
          })
        )
      )
    ).pipe(Effect.mapError(databaseFailure));

  const loadCurrentJob = (
    preview: AutomationPreviewRow,
    customers: readonly DotyposCustomerId[]
  ) =>
    workingCopyOf(preview).pipe(
      Effect.flatMap(
        Option.match({
          onNone: () => Effect.succeed(PreviewUnitFetch.Changed()),
          onSome: (copy) =>
            Option.match(replayEventScope(copy.flow.trigger, preview), {
              onNone: (): Effect.Effect<
                readonly ReplayEvent[],
                DatabaseQueryError
              > => Effect.succeed([]),
              onSome: (scope) => selectReplayEvents(scope, customers),
            }).pipe(
              Effect.map(
                (events): LoadedPreviewJob => ({
                  _tag: "Ready",
                  job: { ...copy, preview, events },
                })
              )
            ),
        })
      )
    );

  const withVisits = <A, E>(
    read: (visits: ReservationVisits["Service"]) => Effect.Effect<A, E>
  ) =>
    Effect.flatMap(ReservationVisits, read).pipe(
      Effect.provide(ReservationVisits.Default),
      Effect.provideContext(context)
    );

  /**
   * Plans and fetches the unit's facts for the entry audience and every
   * condition step, with each referenced saved audience as it is now (D32).
   * A saved audience edited since the dry run was planned may need more
   * requests than the unit's cost; the fetch proceeds, bounded by the
   * deadline.
   */
  const fetchFacts = (input: {
    readonly job: PreviewJob;
    readonly customers: readonly DotyposCustomerId[];
    readonly context: AudienceEvaluationContext;
    readonly reachability: boolean;
  }) =>
    Effect.Do.pipe(
      Effect.bind("plan", () =>
        facts.plan({
          filters: {
            entryAudience: input.job.audienceFilter,
            reachability: input.reachability,
            ...Option.match(conditionFilterOf(input.job.flow), {
              onNone: () => ({}),
              onSome: (condition) => ({ condition }),
            }),
          },
          context: input.context,
        })
      ),
      Effect.bind("source", ({ plan }) =>
        facts.fetch({ reads: plan.reads, customers: input.customers })
      )
    );

  const evaluateCondition = (input: {
    readonly condition: AutomationConditionFilter;
    readonly plan: AutomationEvaluationPlan;
    readonly customers: readonly DotyposCustomerId[];
    readonly context: AudienceEvaluationContext;
    readonly source: AudienceFactSource;
  }) =>
    conditions
      .evaluate({
        condition: input.condition,
        plan: input.plan,
        customers: input.customers,
        context: input.context,
        facts: input.source,
      })
      .pipe(
        Effect.catchTag(
          "CampaignRecipientResolutionError",
          (cause): Effect.Effect<never, AutomationUnitFetchFailure> =>
            Effect.fail(evaluationFailure(cause))
        )
      );

  /** The audience among `customers`, resolved as the engine resolves it. */
  const resolveAudience = (input: {
    readonly job: PreviewJob;
    readonly filter: AudienceFilter;
    readonly customers: readonly DotyposCustomerId[];
    readonly context: AudienceEvaluationContext;
    readonly source: AudienceFactSource;
  }) =>
    recipients
      .resolve({
        purpose: input.job.purpose,
        filter: input.filter,
        scope: AudienceScope.Customers({ ids: input.customers }),
        context: input.context,
        facts: input.source,
      })
      .pipe(Effect.mapError(evaluationFailure));

  /** Every customer the audience admits, reachable or not. */
  const audienceMembers = (input: Parameters<typeof resolveAudience>[0]) =>
    resolveAudience(input).pipe(
      Effect.map(
        ({ recipients: reachable, exclusions, duplicates }) =>
          new Set<DotyposCustomerId>([
            ...[...reachable, ...exclusions].map(
              ({ dotyposCustomerId }) => dotyposCustomerId
            ),
            ...duplicates.flatMap(
              ({ duplicateCustomerIds }) => duplicateCustomerIds
            ),
          ])
      )
    );

  /**
   * The reachable customers the audience admits with their addresses, the
   * customer a one-off campaign would mail before the others sharing theirs.
   */
  const reachableMembers = (input: Parameters<typeof resolveAudience>[0]) =>
    resolveAudience(input).pipe(
      Effect.map(
        ({ recipients: reachable, duplicates }) =>
          new Map<DotyposCustomerId, string>([
            ...reachable.map(
              ({ dotyposCustomerId, email }) =>
                [dotyposCustomerId, email] as const
            ),
            ...duplicates.flatMap(({ duplicateCustomerIds, email }) =>
              duplicateCustomerIds.map((id) => [id, email] as const)
            ),
          ])
      )
    );

  /**
   * A schedule's entrants at its next fire `F` (design §8.1): the pool
   * chunk evaluated like a fire chunk, with the same reachability
   * exclusions, then simulated from `F` with conditions on facts as they are
   * now. Every member's row carries their keyed address, so the last unit
   * judges the customers sharing one together (`judgeSharedAddresses`).
   */
  const evaluateUpcomingFire = (
    job: PreviewJob,
    customers: readonly DotyposCustomerId[]
  ) => {
    const fireAt = job.preview.asOf;
    const kind = automationTriggerKind(job.flow.trigger);
    const passReminder = isPassReminderTrigger(job.flow.trigger);
    const contextAt = (now: Temporal.Instant): AudienceEvaluationContext => ({
      now,
      campaignId: Option.some(job.preview.campaignId),
      trigger: Option.some({
        kind,
        at: fireAt,
        reservationId: Option.none(),
      }),
    });
    const row = (
      customerId: DotyposCustomerId,
      outcome: Omit<AutomationPreviewOutcomeRow, "dotyposCustomerId">
    ): AutomationPreviewOutcomeRow => ({
      dotyposCustomerId: customerId,
      ...outcome,
    });
    const entryRow = (
      outcome: "not-in-audience" | "already-active" | "unavailable"
    ) => ({
      triggerAt: fireAt,
      customerEventId: null,
      outcome,
      stepId: null,
      sendAt: null,
      skipReason: null,
      projected: false,
    });

    return Effect.Do.pipe(
      Effect.bind("planned", () =>
        currentInstant.pipe(
          Effect.flatMap((now) =>
            fetchFacts({
              job,
              customers,
              context: contextAt(now),
              reachability: true,
            })
          )
        )
      ),
      Effect.bind("now", () => currentInstant),
      Effect.bind("members", ({ planned, now }) =>
        reachableMembers({
          job,
          filter: job.audienceFilter,
          customers,
          context: contextAt(now),
          source: planned.source,
        })
      ),
      Effect.bind("active", ({ members }) =>
        // Pass reminders forecast customers, while open runs belong to passes.
        passReminder
          ? Effect.succeed(new Set<DotyposCustomerId>())
          : openRunCustomers(job.preview.campaignId, [...members.keys()])
      ),
      Effect.let("entrants", ({ members, active }) =>
        customers.filter((id) => members.has(id) && !active.has(id))
      ),
      Effect.bind("decisions", ({ planned, now, entrants }) =>
        Effect.forEach(conditionStepsOf(job.flow), (step) =>
          evaluateCondition({
            condition: step.filter,
            plan: planned.plan,
            customers: entrants,
            context: contextAt(now),
            source: planned.source,
          }).pipe(Effect.map((decided) => [step.id, decided] as const))
        ).pipe(Effect.map((entries) => new Map(entries)))
      ),
      Effect.bind("sendPolicyFacts", ({ now, entrants }) =>
        sendPolicyFactsOf({
          job,
          customers: entrants,
          now,
          since: oneOffCampaignEmailsSince(now),
        }).pipe(Effect.mapError(databaseFailure))
      ),
      // Pass reminders go to each pass, whatever address its holder has.
      Effect.bind("addressKeysOf", ({ members }) =>
        passReminder || members.size === 0
          ? Effect.succeedNone
          : Effect.asSome(loadAddressKeysOf)
      ),
      Effect.flatMap(
        ({
          now,
          members,
          active,
          decisions,
          sendPolicyFacts,
          addressKeysOf,
        }) => {
          const ordered = [
            ...members.keys(),
            ...customers.filter((id) => !members.has(id)),
          ];
          return Effect.forEach(ordered, (customerId) => {
            const email = members.get(customerId);
            if (email === undefined) {
              return Effect.succeed(
                row(customerId, entryRow("not-in-audience"))
              );
            }
            const address = Option.match(addressKeysOf, {
              onNone: () => ({}),
              onSome: (keysOf) => ({
                addressKey: keysOf([job.preview.id], email)[0],
              }),
            });
            if (active.has(customerId)) {
              return Effect.succeed(
                row(customerId, { ...entryRow("already-active"), ...address })
              );
            }
            return simulateRun({
              steps: job.flow.steps,
              triggerAt: fireAt,
              evaluateCondition: (step) =>
                Effect.succeed<AudienceFilterOutcome>(
                  decisions.get(step.id)?.get(customerId)?.outcome ?? "unknown"
                ),
              sendPolicyFacts: sendPolicyFacts.get(customerId),
            }).pipe(
              Effect.map((end) =>
                row(customerId, {
                  triggerAt: fireAt,
                  customerEventId: null,
                  ...simulatedRunOutcome(end, now),
                  ...address,
                })
              )
            );
          });
        }
      ),
      Effect.catchTag("AutomationConditionAudienceMissing", () =>
        Effect.succeed(
          customers.map((customerId) =>
            row(customerId, entryRow("unavailable"))
          )
        )
      )
    );
  };

  /**
   * The job with only the events that qualify for the trigger's payment
   * and stay (D1), as intake would take them in, and the stay visits it
   * read. Payment, then the stored tiers, come first, so events they rule
   * out read no visits. With `stayFrom: "tiers"` the stay is judged only as
   * far as the stored tiers tell, reading no visits. The 1,000 events stay fixed across units, so
   * payment is judged per unit, as it is now, like the stay.
   */
  const qualifiedJob = (job: PreviewJob, stayFrom: "visits" | "tiers") => {
    const stay = triggerStay(job.flow.trigger);
    const stayReservations = (events: readonly ReplayEvent[]) =>
      Option.isSome(stay) ? reservationIdsOf(events) : [];
    const stayOf = <Value>(
      byReservation: ReadonlyMap<WorkspaceReservationId, Value>,
      { workspaceReservationId }: ReplayEvent
    ) =>
      Option.fromUndefinedOr(
        workspaceReservationId === null
          ? undefined
          : byReservation.get(workspaceReservationId)
      );
    return Effect.Do.pipe(
      Effect.bind("paid", () =>
        loadPaidReservations(
          triggerPayment(job.flow.trigger),
          reservationIdsOf(job.events)
        ).pipe(Effect.provideContext(context))
      ),
      Effect.let("paidEvents", ({ paid }) =>
        job.events.filter(({ workspaceReservationId }) =>
          isPaidAsTriggerRequires(paid, workspaceReservationId)
        )
      ),
      Effect.bind("tiers", ({ paidEvents }) =>
        loadStayTiers(stayReservations(paidEvents)).pipe(
          Effect.provideContext(context)
        )
      ),
      // The stored tiers rule out what they can before any visit is read.
      Effect.let("tierEvents", ({ paidEvents, tiers }) =>
        paidEvents.filter((event) =>
          mayBeOfTriggerStay(stay, Option.getOrUndefined(stayOf(tiers, event)))
        )
      ),
      Effect.bind("stayVisits", ({ tierEvents }) =>
        loadStayVisits(
          stayFrom === "visits" ? stayReservations(tierEvents) : []
        ).pipe(Effect.provideContext(context))
      ),
      Effect.map(({ tierEvents, stayVisits }) => ({
        stayVisits,
        job: {
          ...job,
          events:
            stayFrom === "visits"
              ? tierEvents.filter((event) =>
                  isOfTriggerStay(stay, stayOf(stayVisits, event))
                )
              : tierEvents,
        },
      }))
    );
  };

  /**
   * An event trigger's 30-day replay for the unit's customers (design
   * §8.2): each customer's qualifying events in time order with
   * per-customer overlays only, so units are independent. Customers
   * without a qualifying event fetch no facts and show no rows.
   */
  const evaluateReplay = (
    job: PreviewJob,
    customers: readonly DotyposCustomerId[]
  ) =>
    qualifiedJob(job, "visits").pipe(
      Effect.flatMap((qualified) => {
        const withEvents = new Set(
          qualified.job.events.map(({ dotyposCustomerId }) => dotyposCustomerId)
        );
        const replayed = customers.filter((id) => withEvents.has(id));
        return replayed.length === 0
          ? Effect.succeed<readonly AutomationPreviewOutcomeRow[]>([])
          : replayQualified({ ...qualified, customers: replayed });
      })
    );

  /**
   * `evaluateReplay` over the qualifying events. A stay trigger re-checks
   * the stay visits, so its stay and re-check see one version of a visit.
   */
  const replayQualified = ({
    job,
    customers,
    stayVisits,
  }: {
    readonly job: PreviewJob;
    readonly customers: readonly DotyposCustomerId[];
    readonly stayVisits: ReadonlyMap<WorkspaceReservationId, StayVisit>;
  }) => {
    const kind = automationTriggerKind(job.flow.trigger);
    const stay = triggerStay(job.flow.trigger);
    const reservationIds = reservationIdsOf(job.events);
    const replayedCustomers = new Set(
      job.events.map((event) => event.dotyposCustomerId)
    );
    const contextOf = (
      event: ReplayEvent,
      now: Temporal.Instant
    ): AudienceEvaluationContext => ({
      now,
      campaignId: Option.some(job.preview.campaignId),
      trigger: Option.some({
        kind,
        at: event.occurredAt,
        reservationId: Option.fromNullishOr(event.workspaceReservationId),
      }),
      replayed: true,
    });

    /** The other triggers' visits the re-check reads (D35). */
    const recheckedVisits = (): Effect.Effect<
      ReadonlyMap<WorkspaceReservationId, Option.Option<ReservationVisit>>,
      AutomationUnitFetchFailure
    > =>
      readsTriggeringVisit(kind) && reservationIds.length > 0
        ? withVisits((visits) => visits.ofReservations(reservationIds)).pipe(
            Effect.mapError(AutomationUnitFetchFailure.fromReservationVisits)
          )
        : Effect.succeed(
            new Map<WorkspaceReservationId, Option.Option<ReservationVisit>>()
          );

    return Effect.Do.pipe(
      Effect.bind("planned", () =>
        currentInstant.pipe(
          Effect.flatMap((now) =>
            fetchFacts({
              job,
              customers,
              context: {
                now,
                campaignId: Option.some(job.preview.campaignId),
                trigger: Option.some({
                  kind,
                  at: now,
                  reservationId: Option.none(),
                }),
              },
              reachability: false,
            })
          )
        )
      ),
      Effect.bind("visits", () =>
        Option.isSome(stay)
          ? Effect.succeed(
              new Map(
                reservationIds.map((id) => [
                  id,
                  Option.map(
                    Option.fromUndefinedOr(stayVisits.get(id)),
                    ({ visit }) => visit
                  ),
                ])
              )
            )
          : recheckedVisits()
      ),
      Effect.bind("cancellations", () =>
        workspaceCancellations(reservationIds)
      ),
      Effect.bind("undatedChanges", ({ planned }) =>
        undatedStatusChanges(planned.plan, customers)
      ),
      Effect.bind("now", () => currentInstant),
      Effect.bind("sendPolicyFacts", ({ now }) =>
        sendPolicyFactsOf({
          job,
          customers: customers.filter((customerId) =>
            replayedCustomers.has(customerId)
          ),
          now,
          since: oneOffCampaignEmailsSince(
            job.events
              .map(({ occurredAt }) => occurredAt)
              .reduce(
                (earliest, at) =>
                  Temporal.Instant.compare(at, earliest) < 0 ? at : earliest,
                now
              )
          ),
        }).pipe(Effect.mapError(databaseFailure))
      ),
      Effect.flatMap(
        ({
          planned,
          visits,
          cancellations,
          undatedChanges,
          now,
          sendPolicyFacts,
        }) => {
          const replay = (
            event: ReplayEvent,
            simulatedSends: readonly Temporal.Instant[]
          ): Effect.Effect<
            ReplayedEvent,
            AutomationUnitFetchFailure | AutomationConditionAudienceMissing
          > => {
            const rechecked = recheck({ kind, event, visits, cancellations });
            if (Option.isSome(rechecked))
              return Effect.succeed(rechecked.value);
            const entryContext = contextOf(event, event.occurredAt);
            return audienceMembers({
              job,
              filter: replayedFilter(job.audienceFilter, {
                context: entryContext,
                purpose: job.purpose,
                simulatedSends,
              }),
              customers: [event.dotyposCustomerId],
              context: entryContext,
              source: planned.source,
            }).pipe(
              Effect.flatMap((members) =>
                members.has(event.dotyposCustomerId)
                  ? simulateEntered(event, simulatedSends)
                  : Effect.succeed<ReplayedEvent>({ _tag: "NotInAudience" })
              )
            );
          };

          const simulateEntered = (
            event: ReplayEvent,
            simulatedSends: readonly Temporal.Instant[]
          ) =>
            simulateRun({
              steps: job.flow.steps,
              triggerAt: event.occurredAt,
              sendPolicyFacts: sendPolicyFacts.get(event.dotyposCustomerId),
              simulatedSends,
              evaluateCondition: (step, at) => {
                // Conditions use facts as of the step, or now once it's past.
                const evaluatedAt =
                  Temporal.Instant.compare(at, now) > 0 ? now : at;
                const conditionContext = contextOf(event, evaluatedAt);
                return evaluateCondition({
                  condition: replayedFilter(step.filter, {
                    context: conditionContext,
                    purpose: job.purpose,
                    simulatedSends,
                  }),
                  plan: planned.plan,
                  customers: [event.dotyposCustomerId],
                  context: conditionContext,
                  source: planned.source,
                }).pipe(
                  Effect.map(
                    (decided): AudienceFilterOutcome =>
                      decided.get(event.dotyposCustomerId)?.outcome ?? "unknown"
                  ),
                  Effect.catchTag("AutomationConditionAudienceMissing", () =>
                    Effect.fail(
                      new PreviewConditionUnavailable({ stepId: step.id, at })
                    )
                  )
                );
              },
            }).pipe(
              Effect.map((end) =>
                preSubmit({ kind, event, end, cancellations })
              ),
              Effect.catchTag("PreviewConditionUnavailable", ({ stepId, at }) =>
                Effect.succeed<ReplayedEvent>({
                  _tag: "Entered",
                  end: { outcome: "unavailable", stepId, at },
                })
              )
            );

          const byCustomer = Map.groupBy(
            job.events,
            ({ dotyposCustomerId }) => dotyposCustomerId
          );
          const sendsContext = {
            context: {
              now,
              campaignId: Option.some(job.preview.campaignId),
              trigger: Option.none(),
            },
            purpose: job.purpose,
          };
          const countsSimulatedSends = [
            job.audienceFilter,
            ...conditionStepsOf(job.flow).map(({ filter }) => filter),
          ].some((filter) => countsSimulatedSendsIn(filter, sendsContext));
          return Effect.forEach(customers, (customerId) =>
            replayCustomerEvents({
              events: byCustomer.get(customerId) ?? [],
              occurredAt: ({ occurredAt }) => occurredAt,
              now,
              steps: job.flow.steps,
              approximation: {
                undatedChangeAt: Option.fromUndefinedOr(
                  undatedChanges.get(customerId)
                ),
                countsSimulatedSends,
              },
              sendPolicyFacts: sendPolicyFacts.get(customerId),
              replay,
            }).pipe(
              Effect.map((replayed) =>
                replayed.map(
                  ({
                    event,
                    outcome,
                    reservationStatusesApproximate,
                  }): AutomationPreviewOutcomeRow => ({
                    ...outcome,
                    dotyposCustomerId: event.dotyposCustomerId,
                    customerEventId: event.id,
                    reservationStatusesApproximate,
                  })
                )
              )
            )
          ).pipe(Effect.map((rows) => rows.flat()));
        }
      ),
      Effect.catchTag("AutomationConditionAudienceMissing", () =>
        Effect.succeed(unavailableRows(job, customers))
      )
    );
  };

  /**
   * Per customer, their latest reservation status change the stored
   * timestamps can't date, for the statuses the plan reads: replayed
   * evaluations before it read those statuses approximately (design §8.2).
   */
  const undatedStatusChanges = (
    plan: AutomationEvaluationPlan,
    customers: readonly DotyposCustomerId[]
  ) => {
    const statuses = audienceReservationStatusesOf(plan.factFilter);
    return statuses.size === 0
      ? Effect.succeed(new Map<DotyposCustomerId, Temporal.Instant>())
      : candidates
          .undatedStatusChanges({ statuses, customers })
          .pipe(Effect.mapError(databaseFailure));
  };

  /** Live runs of the campaign: a customer in one is `already-active` at a fire (D4). */
  const openRunCustomers = (
    campaignId: CampaignId,
    customers: readonly DotyposCustomerId[]
  ): Effect.Effect<
    ReadonlySet<DotyposCustomerId>,
    AutomationUnitFetchFailure
  > =>
    customers.length === 0
      ? Effect.succeed(new Set<DotyposCustomerId>())
      : db
          .selectDistinct({ customerId: runs.dotyposCustomerId })
          .from(runs)
          .where(
            and(
              eq(runs.campaignId, campaignId),
              inArray(runs.dotyposCustomerId, [...customers]),
              ne(runs.status, "ended")
            )
          )
          .pipe(
            Effect.map(
              (rows): ReadonlySet<DotyposCustomerId> =>
                new Set(rows.map(({ customerId }) => customerId))
            ),
            Effect.mapError(databaseFailure)
          );

  /**
   * One-off emails before this can't hold a send simulated at or after
   * `earliestSend`: the longest gap is 90 Prague days, and a day beyond
   * covers a daylight saving change.
   */
  const oneOffCampaignEmailsSince = (earliestSend: Temporal.Instant) =>
    earliestSend.subtract({
      hours: 24 * (automationOneOffCampaignGapMaxDays + 1),
    });

  /**
   * Each customer's facts for the Send step's delivery policies, read only
   * for the policies it carries: the campaign's earlier emails (claims and
   * runs that reached their send) and the one-off campaign emails, and for
   * `skipPassHolders` the pre-submit check as it is now, active marketing
   * consent first, then pass coverage for the customers who still consent.
   */
  const sendPolicyFactsOf = (input: {
    readonly job: Pick<PreviewJob, "preview" | "flow">;
    readonly customers: readonly DotyposCustomerId[];
    readonly now: Temporal.Instant;
    /** The earliest one-off email any simulated send could still be held by. */
    readonly since: Temporal.Instant;
  }): Effect.Effect<
    ReadonlyMap<DotyposCustomerId, SendPolicyFacts>,
    DatabaseQueryError
  > => {
    const send = sendStepOf(input.job.flow.steps);
    const carries = (policy: (step: SendStep) => boolean) =>
      input.customers.length > 0 && Option.exists(send, policy);
    return Effect.all({
      alreadySent: carries((step) => step.oncePerCustomer === true)
        ? customersAlreadySentOnce(
            db,
            input.job.preview.campaignId,
            input.customers
          )
        : Effect.succeed(new Set<DotyposCustomerId>()),
      oneOffEmails: carries((step) => step.oneOffCampaignGap !== undefined)
        ? candidates.oneOffCampaignEmails({
            customers: input.customers,
            now: input.now,
            since: input.since,
          })
        : Effect.succeed(
            new Map<DotyposCustomerId, readonly Temporal.Instant[]>()
          ),
      guardSkips: carries((step) => step.skipPassHolders === true)
        ? guardSkipsOf(input)
        : Effect.succeed(new Map<DotyposCustomerId, SendGuardSkipReason>()),
    }).pipe(
      Effect.map(
        ({ alreadySent, oneOffEmails, guardSkips }) =>
          new Map(
            input.customers.map(
              (customerId): [DotyposCustomerId, SendPolicyFacts] => {
                return [
                  customerId,
                  {
                    alreadySentOnce: alreadySent.has(customerId),
                    oneOffCampaignEmails: oneOffEmails.get(customerId) ?? [],
                    guardSkip: Option.fromUndefinedOr(
                      guardSkips.get(customerId)
                    ),
                  },
                ];
              }
            )
          )
      )
    );
  };

  /**
   * Judges the sends to addresses several customers share, once the whole
   * audience is in, as delivery does for a fire that has entered: by what
   * is on record for all of them, one email each.
   */
  const judgeSharedAddresses = Effect.fnUntraced(function* (
    job: Omit<PreviewJob, "audienceFilter" | "events">,
    now: Temporal.Instant
  ) {
    const send = sendStepOf(job.flow.steps);
    const rows = yield* selectSharedAddressRows(job.preview.id);
    if (rows.length === 0 || Option.isNone(send)) return;
    const customers = rows.map(({ dotyposCustomerId }) => dotyposCustomerId);
    const facts = yield* sendPolicyFactsOf({
      job,
      customers,
      now,
      since: oneOffCampaignEmailsSince(now),
    });
    const consenting = yield* consentingCampaignCustomers({
      db,
      purpose: send.value.skipPassHolders === true ? "marketing" : job.purpose,
      customerIds: customers,
    });
    const reservedAt = new Map(
      (yield* candidates.listCandidates({
        purpose: job.purpose,
        ids: customers,
      })).map(({ dotyposCustomerId, latestReservationAt }) => [
        dotyposCustomerId,
        latestReservationAt,
      ])
    );
    const corrected = [
      ...Map.groupBy(rows, ({ addressKey }) => addressKey).values(),
    ].flatMap((sharers) => [
      ...simulateSharedSends({
        step: send.value,
        sends: sharers
          .flatMap(({ dotyposCustomerId, outcome, sendAt }) =>
            outcome === "would-send" && sendAt !== null
              ? [
                  {
                    dotyposCustomerId,
                    sendAt,
                    latestReservationAt:
                      reservedAt.get(dotyposCustomerId) ?? null,
                  },
                ]
              : []
          )
          .toSorted(byRecipientPreference),
        sharers: sharers.flatMap(
          ({ dotyposCustomerId }) => facts.get(dotyposCustomerId) ?? []
        ),
        consentWithdrawn: sharers.some(
          ({ dotyposCustomerId }) => !consenting.has(dotyposCustomerId)
        ),
      }),
    ]);
    yield* correctPreviewRows({
      previewId: job.preview.id,
      corrected: new Map(
        corrected.map(([customerId, end]) => [
          customerId,
          simulatedRunOutcome(end, now),
        ])
      ),
    });
  });

  /** Why the pre-submit check of `skipPassHolders` would skip each customer now. */
  const guardSkipsOf = (input: {
    readonly customers: readonly DotyposCustomerId[];
    readonly now: Temporal.Instant;
  }) =>
    // Active marketing consent whatever the campaign's purpose, as the
    // engine's pre-submit check reads it.
    consentingCampaignCustomers({
      db,
      purpose: "marketing",
      customerIds: input.customers,
    }).pipe(
      Effect.flatMap((consenting) =>
        customersHoldingCoveringPass(
          input.customers.filter((customerId) => consenting.has(customerId)),
          input.now
        ).pipe(
          Effect.map(
            (holders) =>
              new Map(
                input.customers.flatMap(
                  (customerId): [DotyposCustomerId, SendGuardSkipReason][] => {
                    if (!consenting.has(customerId))
                      return [[customerId, "consent-withdrawn"]];
                    return holders.has(customerId)
                      ? [[customerId, "pass-holder"]]
                      : [];
                  }
                )
              )
          )
        )
      ),
      Effect.provideContext(context)
    );

  /**
   * When Workspace cancelled each reservation, for the re-check of
   * cancellation events and the pre-submit check.
   */
  const workspaceCancellations = (
    reservationIds: readonly WorkspaceReservationId[]
  ): Effect.Effect<WorkspaceCancellations, AutomationUnitFetchFailure> =>
    reservationIds.length === 0
      ? Effect.succeed(new Map<WorkspaceReservationId, Temporal.Instant>())
      : db
          .select({
            id: workspaceReservations.id,
            cancelledAt: workspaceReservations.reservationCancelledAt,
          })
          .from(workspaceReservations)
          .where(inArray(workspaceReservations.id, [...reservationIds]))
          .pipe(
            Effect.map(
              (rows): WorkspaceCancellations =>
                new Map(
                  rows.flatMap(({ id, cancelledAt }) =>
                    cancelledAt === null ? [] : [[id, cancelledAt] as const]
                  )
                )
            ),
            Effect.mapError(databaseFailure)
          );

  const evaluators = {
    schedule: evaluateUpcomingFire,
    replay: evaluateReplay,
  } as const;

  /** A solo unit that kept missing its deadline reports its customers unavailable. */
  const evaluateUnit = (
    job: PreviewJob,
    unit: ClaimedAutomationUnit<PreviewUnitSubject>
  ): Effect.Effect<
    readonly AutomationPreviewOutcomeRow[],
    AutomationUnitFetchFailure | AutomationUnitDefect
  > =>
    unit.deadlineMisses >= automationUnitDeadlineMissLimit
      ? // The unit can't read visits in time: payment and the stored tiers
        // still exclude what they can; a Reserved Desk visit stays unavailable.
        qualifiedJob(job, "tiers").pipe(
          Effect.map((qualified) =>
            unavailableRows(qualified.job, unit.subject.customerIds)
          )
        )
      : evaluators[job.preview.kind](job, unit.subject.customerIds);

  const handler: AutomationUnitHandler<PreviewUnitSubject, PreviewUnitFetch> = {
    kind: "preview",
    subject: previewUnitSubjectSchema,
    fetch: (unit) =>
      loadJob(unit.subject).pipe(
        Effect.flatMap(
          (
            loaded
          ): Effect.Effect<
            PreviewUnitFetch,
            AutomationUnitFetchFailure | AutomationUnitDefect
          > =>
            Match.value(loaded).pipe(
              Match.tagsExhaustive({
                Closed: (closed) => Effect.succeed(closed),
                Changed: (changed) => Effect.succeed(changed),
                Ready: ({ job }) =>
                  evaluateUnit(job, unit).pipe(
                    Effect.map((rows) => PreviewUnitFetch.Evaluated({ rows }))
                  ),
              })
            )
        )
      ),
    commit: (unit, fetched, at) =>
      lockPreview(unit.subject.previewId).pipe(
        Effect.flatMap(
          Option.match({
            onNone: () => Effect.void,
            onSome: (preview) =>
              PreviewUnitFetch.$match(fetched, {
                Closed: () => Effect.void,
                Changed: () => supersede({ preview, unitId: unit.id, at }),
                Evaluated: ({ rows }) =>
                  workingCopyOf(preview).pipe(
                    Effect.flatMap(
                      Option.match({
                        onNone: () =>
                          supersede({ preview, unitId: unit.id, at }),
                        onSome: (copy) =>
                          recordPreviewUnit({
                            previewId: preview.id,
                            rows,
                            at,
                          }).pipe(
                            Effect.flatMap((completed) =>
                              judgeSharedAddresses(
                                { ...copy, preview },
                                at
                              ).pipe(Effect.when(Effect.succeed(completed)))
                            )
                          ),
                      })
                    )
                  ),
              }),
          })
        ),
        Effect.as([])
      ),
  };

  return registerAutomationUnitHandler(handler);
});

const selectPreview = (previewId: AutomationPreviewId) =>
  Effect.flatMap(WorkspaceTransaction, ({ db }) =>
    db
      .select()
      .from(previews)
      .where(eq(previews.id, previewId))
      .pipe(Effect.map(([preview]) => Option.fromUndefinedOr(preview)))
  );

/** The running dry run, locked against a concurrent supersede (§8). */
const lockPreview = (previewId: AutomationPreviewId) =>
  Effect.flatMap(WorkspaceTransaction, ({ db }) =>
    db
      .select()
      .from(previews)
      .where(and(eq(previews.id, previewId), eq(previews.status, "running")))
      .for("update")
      .pipe(Effect.map(([preview]) => Option.fromUndefinedOr(preview)))
  );

const supersede = (input: {
  readonly preview: AutomationPreviewRow;
  readonly unitId: AutomationWorkUnitId;
  readonly at: Temporal.Instant;
}) =>
  closePreview({
    previewId: input.preview.id,
    status: "superseded",
    at: input.at,
    committingUnit: input.unitId,
  }).pipe(Effect.asVoid);

/**
 * The working copy the dry run evaluates, or none once it has changed: a
 * different draft hash, or a campaign whose flow or audience no longer
 * loads.
 */
const workingCopyOf = (
  preview: AutomationPreviewRow
): Effect.Effect<
  Option.Option<Omit<PreviewJob, "preview" | "events">>,
  DatabaseQueryError,
  WorkspaceTransaction
> =>
  loadAutomationWorkingCopy(preview.campaignId).pipe(
    Effect.map((copy) =>
      Option.filter(
        Option.all({
          flow: copy.flow,
          audience: copy.audience,
          draftHash: copy.draftHash,
        }),
        ({ draftHash }) => draftHash === preview.draftHash
      ).pipe(
        Option.map(({ flow, audience }) => ({
          flow,
          audienceFilter: audience.filter,
          purpose: copy.campaign.purpose,
        }))
      )
    ),
    Effect.catchTags({
      CampaignNotFound: () => Effect.succeed(Option.none()),
      CampaignDeliveryMismatch: () => Effect.succeed(Option.none()),
      AutomationFlowInvalid: () => Effect.succeed(Option.none()),
    })
  );

type ConditionStep = Extract<AutomationStep, { readonly _tag: "Condition" }>;

const conditionStepsOf = (flow: AutomationFlow): readonly ConditionStep[] =>
  flow.steps.filter((step): step is ConditionStep => step._tag === "Condition");

/** Every condition step's filter, so one fact plan serves them all. */
export const conditionFilterOf = (
  flow: AutomationFlow
): Option.Option<AutomationConditionFilter> => {
  const steps = conditionStepsOf(flow);
  return steps.length === 0
    ? Option.none()
    : Option.some({
        _tag: "Group",
        operator: "and",
        filters: steps.map(({ filter }) => filter),
      });
};

/**
 * Intake's live re-check of the triggering visit (§5.6), as of the event
 * and at stored precision: a withdrawn trigger withdraws the event, and a
 * moved one is superseded and hidden, because the sweep records the moved
 * visit as a later event. A cancellation a restore undid is withdrawn
 * before it enters, as intake and the pre-submit check withdraw it; a
 * later cancellation of the reservation replays as an event of its own. A
 * reservation Workspace cancelled is otherwise left to the pre-submit
 * check, which knows when. None when the event stands.
 */
const recheck = (input: {
  readonly kind: AutomationTriggerKind;
  readonly event: ReplayEvent;
  readonly visits: ReadonlyMap<
    WorkspaceReservationId,
    Option.Option<ReservationVisit>
  >;
  readonly cancellations: WorkspaceCancellations;
}): Option.Option<ReplayedEvent> => {
  const reservationId = input.event.workspaceReservationId;
  if (reservationId === null) return Option.none();
  if (
    !withdrawnByCancellation(input.kind) &&
    withdrawnByWorkspaceCancellation(
      { kind: input.kind, at: input.event.occurredAt, reservationId },
      input.cancellations
    )
  ) {
    return Option.some({
      _tag: "Withdrawn",
      stepId: Option.none(),
      at: Option.none(),
    });
  }
  if (input.cancellations.has(reservationId)) return Option.none();
  const verdict = triggeringVisitVerdict({
    kind: input.kind,
    visit: Option.flatten(
      Option.fromUndefinedOr(input.visits.get(reservationId))
    ).pipe(
      Option.map((visit) => ({
        ...visit,
        startsAt: toStoredInstant(visit.startsAt),
        endsAt: toStoredInstant(visit.endsAt),
      }))
    ),
    asOf: toStoredInstant(input.event.occurredAt),
  });
  return Match.value(verdict).pipe(
    Match.when("current", () => Option.none<ReplayedEvent>()),
    Match.when("withdrawn", () =>
      Option.some<ReplayedEvent>({
        _tag: "Withdrawn",
        stepId: Option.none(),
        at: Option.none(),
      })
    ),
    Match.when("moved", () => Option.some<ReplayedEvent>({ _tag: "Hidden" })),
    Match.exhaustive
  );
};

/** The events' Workspace reservations, each once. */
const reservationIdsOf = (
  events: readonly ReplayEvent[]
): readonly WorkspaceReservationId[] => [
  ...new Set(
    events.flatMap(({ workspaceReservationId }) =>
      workspaceReservationId === null ? [] : [workspaceReservationId]
    )
  ),
];

/**
 * The deliver unit's pre-submit check (§5.9): a reservation Workspace
 * cancelled before the send instant withdraws the run then (D28); one
 * cancelled after it was already sent. Runs a cancellation triggered are
 * not withdrawn here: the re-check already withdrew those a restore undid.
 */
const preSubmit = (input: {
  readonly kind: AutomationTriggerKind;
  readonly event: ReplayEvent;
  readonly end: Extract<ReplayedEvent, { _tag: "Entered" }>["end"];
  readonly cancellations: WorkspaceCancellations;
}): ReplayedEvent => {
  const cancelledAt = Option.fromNullishOr(
    input.event.workspaceReservationId === null ||
      !withdrawnByCancellation(input.kind)
      ? undefined
      : input.cancellations.get(input.event.workspaceReservationId)
  ).pipe(Option.filter((at) => Temporal.Instant.compare(at, input.end.at) < 0));
  return Option.match(cancelledAt, {
    onNone: () => ({ _tag: "Entered", end: input.end }),
    onSome: (at) => ({
      _tag: "Withdrawn",
      stepId: Option.some(input.end.stepId),
      // On the engine tick that takes the cancellation in.
      at: Option.some(
        automationTickAtOrAfter(
          Temporal.Instant.compare(at, input.event.occurredAt) > 0
            ? at
            : input.event.occurredAt
        )
      ),
    }),
  });
};

/** Rows for customers whose facts can't be read: a schedule's at `F`, a replay's per event. */
const unavailableRows = (
  job: PreviewJob,
  customers: readonly DotyposCustomerId[]
): readonly AutomationPreviewOutcomeRow[] => {
  const unavailable = {
    outcome: "unavailable",
    stepId: null,
    sendAt: null,
    skipReason: null,
    projected: false,
  } as const;
  return job.preview.kind === "schedule"
    ? customers.map((dotyposCustomerId) => ({
        ...unavailable,
        dotyposCustomerId,
        triggerAt: job.preview.asOf,
        customerEventId: null,
      }))
    : job.events.map((event) => ({
        ...unavailable,
        dotyposCustomerId: event.dotyposCustomerId,
        triggerAt: event.occurredAt,
        customerEventId: event.id,
      }));
};

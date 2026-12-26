import {
  type DotyposCustomerId,
  DotyposCustomerIdSchema,
} from "@deskohub/dotypos";
import type { AutomationFlowType as AutomationFlow } from "@deskohub/workspace-admin-api";
import type { AutomationVersionId } from "@deskohub/workspace-domain/features/email-campaigns/automation/automation-identifiers";
import type { CampaignPurpose } from "@deskohub/workspace-domain/features/email-campaigns/campaign-content";
import type { CampaignId } from "@deskohub/workspace-domain/features/email-campaigns/campaign-identifiers";
import { currentInstant } from "@deskohub/workspace-domain/shared/utils/temporal";
import { and, eq, sql } from "drizzle-orm";
import { Effect, Option, Result, Schema } from "effect";
import {
  WorkspaceDatabase,
  WorkspaceTransaction,
} from "../../../../db/database.service";
import { emailCampaignAutomationScheduleFires as fires } from "../../../../db/schema";
import {
  AudienceFactSource,
  AudienceScope,
  audienceEvaluationAt,
} from "../../backend/audience-evaluation-context";
import {
  CampaignEligibilityStage,
  campaignEligibility,
  consentingCampaignCustomers,
} from "../../backend/campaign-reachability";
import { CampaignRecipientService } from "../../backend/campaign-recipient.service";
import { AutomationEvaluationFacts } from "./automation-evaluation-facts.service";
import {
  type FireAddress,
  fireAddressesOf,
  recordFireAddresses,
} from "./automation-fire-addresses";
import { lockAutomationForEngine } from "./automation-lifecycle-lock";
import {
  type AutomationTriggerOccurrence,
  enterAutomationRuns,
  loadAutomationEntryVersions,
} from "./automation-run-entry";
import { AutomationRunTrigger } from "./automation-run-trigger";
import {
  enterScheduleFire,
  fireChunkSubjectSchema,
  lockScheduleFireEntry,
  planNextFire,
  scheduleDedupKey,
} from "./automation-schedule-fires";
import { planEnteredFireSends } from "./automation-send-planning.service";
import {
  AutomationUnitDefect,
  AutomationUnitFetchFailure,
  type AutomationUnitHandler,
  AutomationUnitRecheckFailed,
  automationUnitDeadlineMissLimit,
  type ClaimedAutomationUnit,
  registerAutomationUnitHandler,
} from "./automation-unit-handler";
import { loadAutomationVersionActivations } from "./automation-version-activations";

/** What a chunk's fetch found: its entrants, or why it enters nobody. */
type FireChunkEvaluation =
  | {
      readonly _tag: "Evaluated";
      readonly versionId: AutomationVersionId;
      readonly flow: AutomationFlow;
      readonly entrants: readonly DotyposCustomerId[];
      /** The entrants' addresses, and those of who withdrew consent since. */
      readonly addresses: readonly FireAddress[];
    }
  /** The fire's version flow no longer decodes: the fire fails (§1.2.8). */
  | { readonly _tag: "Undecodable" }
  /** The fire isn't entering any more; the commit's recheck drops the unit. */
  | { readonly _tag: "Stale" };

/** The fire chunk's subject, with its customers decoded as Dotypos ids. */
const fireChunkUnitSubjectSchema = Schema.Struct({
  ...fireChunkSubjectSchema.fields,
  customerIds: Schema.Array(DotyposCustomerIdSchema),
});
type FireChunkSubject = typeof fireChunkUnitSubjectSchema.Type;

const campaignOf = (unit: ClaimedAutomationUnit<FireChunkSubject>) =>
  unit.campaignId === null
    ? Effect.fail(new AutomationUnitDefect({ code: "campaign-missing" }))
    : Effect.succeed(unit.campaignId);

/**
 * The §5.4 fire recheck under the fire-entry and lifecycle locks: the
 * automation is active, the fire falls at or after `accepting_since`, and
 * it is still `entering`. Returns the fire's version and every activation.
 */
const recheckFire = Effect.fn("automationSchedules.recheckFire")(function* (
  campaignId: CampaignId,
  fireAt: Temporal.Instant
) {
  const { db } = yield* WorkspaceTransaction;
  yield* lockScheduleFireEntry(campaignId);
  const state = yield* lockAutomationForEngine(campaignId);
  if (
    state.status !== "active" ||
    state.acceptingSince === null ||
    Temporal.Instant.compare(fireAt, state.acceptingSince) < 0
  ) {
    return Option.none();
  }
  const [fire] = yield* db
    .select({ versionId: fires.versionId })
    .from(fires)
    .where(
      and(
        eq(fires.campaignId, campaignId),
        eq(fires.fireAt, fireAt),
        eq(fires.status, "entering")
      )
    )
    .for("update");
  if (fire === undefined) return Option.none();
  const versions = yield* loadAutomationVersionActivations(campaignId);
  return Option.some({ versionId: fire.versionId, versions });
});

/** The `fire-chunk` unit: evaluates one chunk of a schedule fire's pool and enters its customers (§5.7). */
export const makeFireChunkHandler = Effect.gen(function* () {
  const { db, transaction } = yield* WorkspaceDatabase;
  const facts = yield* AutomationEvaluationFacts;
  const recipients = yield* CampaignRecipientService;

  /**
   * Counts the chunk done. The commit completing the fire's last chunk
   * marks it `entered`, plans the sends that waited for it, advances
   * `next_fire_at` and plans the next due fire.
   */
  const completeChunk = (input: {
    readonly campaignId: CampaignId;
    readonly fireAt: Temporal.Instant;
    readonly entered: number;
    readonly versions: Parameters<typeof enterScheduleFire>[0]["versions"];
    readonly at: Temporal.Instant;
  }) =>
    db
      .update(fires)
      .set({
        chunksDone: sql`${fires.chunksDone} + 1`,
        enteredCount: sql`${fires.enteredCount} + ${input.entered}`,
      })
      .where(
        and(
          eq(fires.campaignId, input.campaignId),
          eq(fires.fireAt, input.fireAt),
          eq(fires.status, "entering")
        )
      )
      .returning({ done: fires.chunksDone, total: fires.chunksTotal })
      .pipe(
        Effect.flatMap(([fire]) =>
          fire === undefined || fire.done < fire.total
            ? Effect.void
            : enterScheduleFire({ ...input, status: "entered" }).pipe(
                Effect.andThen(planEnteredFireSends(input)),
                Effect.andThen(planNextFire(input.campaignId, input.at)),
                Effect.provideService(AutomationEvaluationFacts, facts),
                Effect.asVoid
              )
        )
      );

  /**
   * The emails of the chunk's customers who withdrew marketing consent after
   * the fire took its pool. They don't enter, but close their address.
   */
  const withdrawnEmails = Effect.fnUntraced(function* (input: {
    readonly purpose: CampaignPurpose;
    readonly customers: readonly DotyposCustomerId[];
    readonly facts: AudienceFactSource;
  }) {
    const consenting = yield* consentingCampaignCustomers({
      db,
      purpose: input.purpose,
      customerIds: input.customers,
    }).pipe(Effect.mapError(databaseFailure));
    const profiles = AudienceFactSource.$match(input.facts, {
      Live: () => Option.none(),
      Fetched: ({ profiles }) => profiles,
    });
    return input.customers.flatMap((id) =>
      consenting.has(id)
        ? []
        : Result.match(
            campaignEligibility({
              profile: Option.flatMap(profiles, (fetched) =>
                Option.fromUndefinedOr(fetched.get(id))
              ),
              stage: CampaignEligibilityStage.Resolution(),
            }),
            {
              onFailure: () => [],
              onSuccess: (email) => [[id, email] as const],
            }
          )
    );
  });

  const handler: AutomationUnitHandler<FireChunkSubject, FireChunkEvaluation> =
    {
      kind: "fire-chunk",
      subject: fireChunkUnitSubjectSchema,
      // Fire chunks never expire (D34); only a solo chunk that keeps missing
      // its deadline counts as unavailable, so it can't block the fire.
      expire: Effect.fn("fireChunk.expire")(function* (
        unit: ClaimedAutomationUnit<FireChunkSubject>,
        at: Temporal.Instant
      ) {
        const { fireAt, customerIds } = unit.subject;
        if (
          customerIds.length !== 1 ||
          unit.deadlineMisses < automationUnitDeadlineMissLimit
        ) {
          return "remaining" as const;
        }
        const campaignId = yield* campaignOf(unit);
        const fire = yield* recheckFire(campaignId, fireAt);
        if (Option.isNone(fire)) return "settled" as const;
        yield* enterAutomationRuns({
          campaignId,
          versionId: fire.value.versionId,
          rejected: customerIds.map((customerId) => ({
            ...occurrenceOf(fireAt, customerId),
            disposition: "failed" as const,
          })),
          at,
        }).pipe(Effect.catchTag("AutomationUnitRecheckFailed", Effect.die));
        yield* completeChunk({
          campaignId,
          fireAt,
          entered: 0,
          versions: fire.value.versions,
          at,
        });
        return "settled" as const;
      }),
      fetch: Effect.fn("fireChunk.fetch")(function* (
        unit: ClaimedAutomationUnit<FireChunkSubject>
      ) {
        const campaignId = yield* campaignOf(unit);
        const { fireAt } = unit.subject;
        const customers = unit.subject.customerIds;
        const [fire] = yield* db
          .select({ versionId: fires.versionId })
          .from(fires)
          .where(
            and(
              eq(fires.campaignId, campaignId),
              eq(fires.fireAt, fireAt),
              eq(fires.status, "entering")
            )
          )
          .pipe(Effect.mapError(databaseFailure));
        if (fire === undefined) return { _tag: "Stale" } as const;
        const version = (yield* transaction(
          loadAutomationEntryVersions([fire.versionId])
        ).pipe(Effect.mapError(databaseFailure))).get(fire.versionId);
        if (version === undefined || Option.isNone(version.flow)) {
          return { _tag: "Undecodable" } as const;
        }

        // Profiles always: reachability.
        const { reads } = yield* facts
          .plan({
            filters: {
              entryAudience: version.audienceFilter,
              reachability: true,
            },
            context: audienceEvaluationAt(fireAt),
          })
          .pipe(Effect.orDie);
        const fetched = yield* facts.fetch({ reads, customers });
        const now = yield* currentInstant;
        const resolution = yield* recipients
          .resolve({
            purpose: version.purpose,
            filter: version.audienceFilter,
            scope: AudienceScope.Customers({ ids: customers }),
            context: {
              now,
              campaignId: Option.some(campaignId),
              trigger: Option.some({
                kind: "schedule" as const,
                at: fireAt,
                reservationId: Option.none(),
              }),
            },
            facts: fetched,
          })
          .pipe(Effect.mapError(databaseFailure));
        // Customers sharing an address all enter: the fire judges them
        // together at delivery, whichever chunks they came in.
        const emails = new Map([
          ...resolution.recipients.map(
            ({ dotyposCustomerId, email }) =>
              [dotyposCustomerId, email] as const
          ),
          ...resolution.duplicates.flatMap(({ duplicateCustomerIds, email }) =>
            duplicateCustomerIds.map((id) => [id, email] as const)
          ),
        ]);
        return {
          _tag: "Evaluated",
          versionId: version.id,
          flow: version.flow.value,
          entrants: [...emails.keys()],
          addresses: yield* fireAddressesOf({
            campaignId,
            fireAt,
            emails: new Map([
              ...emails,
              ...(yield* withdrawnEmails({
                purpose: version.purpose,
                customers,
                facts: fetched,
              })),
            ]),
          }),
        } as const;
      }),
      commit: Effect.fn("fireChunk.commit")(function* (
        unit: ClaimedAutomationUnit<FireChunkSubject>,
        evaluation: FireChunkEvaluation,
        at: Temporal.Instant
      ) {
        const campaignId = yield* campaignOf(unit);
        const { fireAt } = unit.subject;
        const fire = yield* recheckFire(campaignId, fireAt);
        if (Option.isNone(fire) || evaluation._tag === "Stale") {
          return yield* new AutomationUnitRecheckFailed({
            code: "fire-not-entering",
          });
        }
        const { versions } = fire.value;
        if (evaluation._tag === "Undecodable") {
          // The next fire proceeds; the fire's other chunks drop at their
          // recheck.
          yield* enterScheduleFire({
            campaignId,
            fireAt,
            status: "failed",
            versions,
            at,
          });
          yield* planNextFire(campaignId, at).pipe(
            Effect.provideService(AutomationEvaluationFacts, facts)
          );
          return [];
        }
        yield* recordFireAddresses(campaignId, evaluation.addresses);
        const entry = yield* enterAutomationRuns({
          campaignId,
          versionId: evaluation.versionId,
          admitted: {
            flow: evaluation.flow,
            occurrences: evaluation.entrants.map((customerId) =>
              occurrenceOf(fireAt, customerId)
            ),
            facts,
          },
          rejected: [],
          at,
        });
        yield* completeChunk({
          campaignId,
          fireAt,
          entered: entry.started + entry.alreadyActive,
          versions,
          at,
        });
        return [];
      }),
    };

  return registerAutomationUnitHandler(handler);
});

const databaseFailure = (cause: unknown) =>
  new AutomationUnitFetchFailure({ code: "database", cause });

const occurrenceOf = (
  fireAt: Temporal.Instant,
  customerId: DotyposCustomerId
): AutomationTriggerOccurrence => ({
  dotyposCustomerId: customerId,
  dedupKey: scheduleDedupKey(fireAt, customerId),
  trigger: AutomationRunTrigger.Customer({ kind: "schedule", at: fireAt }),
  eventId: null,
});

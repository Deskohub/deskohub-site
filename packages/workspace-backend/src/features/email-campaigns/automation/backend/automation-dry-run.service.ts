import {
  type DotyposCustomerId,
  DotyposCustomerIdSchema,
  type DotyposCustomerLifecycle,
  DotyposService,
  dotyposIdReadRequests,
} from "@deskohub/dotypos";
import type {
  AutomationDryRunCustomerType as AutomationDryRunCustomer,
  AutomationFlowType as AutomationFlow,
  AutomationPreviewRefType as AutomationPreviewRef,
  AutomationPreviewStatusType as AutomationPreviewStatus,
  AutomationDryRunType as DryRunReport,
} from "@deskohub/workspace-admin-api";
import {
  type AdministrationVerdict,
  reportVerdict,
} from "@deskohub/workspace-domain/features/admin-cli/administration-action";
import type { AudienceFilter } from "@deskohub/workspace-domain/features/email-campaigns/audience-filter";
import { automationPageCursor } from "@deskohub/workspace-domain/features/email-campaigns/automation/automation-page-cursor";
import { automationTickAtOrAfter } from "@deskohub/workspace-domain/features/email-campaigns/automation/automation-ticks";
import {
  automationTriggerKind,
  automationTriggerSummary,
  isPassReminderTrigger,
} from "@deskohub/workspace-domain/features/email-campaigns/automation/automation-triggers";
import { nextPassReminderPreviewOccurrence } from "@deskohub/workspace-domain/features/email-campaigns/automation/backend/automation-pass-reminder-preview";
import {
  AutomationArchived,
  AutomationCalendarNeverOccurs,
  type AutomationConditionAudienceMissing,
  AutomationFlowInvalid,
  type AutomationPageCursorInvalid,
  AutomationPreviewNotFound,
} from "@deskohub/workspace-domain/features/email-campaigns/automation/errors";
import type { CampaignId } from "@deskohub/workspace-domain/features/email-campaigns/campaign-identifiers";
import {
  CampaignAudienceMissing,
  type CampaignDeliveryMismatch,
  type CampaignNotFound,
} from "@deskohub/workspace-domain/features/email-campaigns/errors";
import {
  nextStart,
  nextStartWithinHorizon,
} from "@deskohub/workspace-domain/shared/utils/calendar-expression";
import {
  currentInstant,
  instantStringSchema,
} from "@deskohub/workspace-domain/shared/utils/temporal";
import type { CampaignPurpose } from "@deskohub/workspace-email-body/features/email-campaigns/body/campaign-content";
import {
  campaignLocaleEntries,
  campaignLocales,
} from "@deskohub/workspace-email-body/features/email-campaigns/recipient-locale";
import { and, asc, desc, eq, gt, inArray, or } from "drizzle-orm";
import { Array as Arr, Context, Effect, Layer, Option, Schema } from "effect";
import {
  WorkspaceDatabase,
  type WorkspaceTransaction,
} from "../../../../db/database.service";
import {
  emailCampaignAutomationPreviewRows as previewRows,
  emailCampaignAutomationPreviews as previews,
} from "../../../../db/schema";
import type { DatabaseQueryError } from "../../../../db/sql-constraint";
import {
  type ListDuePassReminders,
  PassReminderReads,
  passReminderPageSize,
} from "../../../passes/backend/pass-reminder-reads.service";
import { AdvisoryAvailabilityInventory } from "../../../reservation/backend/availability-inventory";
import type { AudienceEvaluationContext } from "../../backend/audience-evaluation-context";
import { CampaignCandidateRepository } from "../../backend/campaign-candidate.repository";
import {
  sampleCampaignEmailContent,
  validatePublishedEmailForAutomationTrigger,
} from "../../backend/campaign-published-email";
import { renderCampaignEmailPreview } from "../../campaign-email";
import {
  type CustomerContactReader,
  type HostDotyposSetupFailure,
  hostCustomerContacts,
  hostDotypos,
} from "../../campaign-operation-providers";
import type { AutomationDraftHash } from "../automation-draft-hash";
import { readAutomationCustomerContacts } from "./automation-customer-contacts";
import { AutomationEvaluationFacts } from "./automation-evaluation-facts.service";
import { lockAutomationForLifecycle } from "./automation-lifecycle-lock";
import {
  conditionFilterOf,
  plannedPreviewUnit,
} from "./automation-preview-unit";
import {
  type AutomationPreviewRow,
  closePreview,
  countReplayEvents,
  failStalledPreview,
  previewCounts,
  replayEventLimit,
  replayEventScope,
  selectReplayEvents,
} from "./automation-previews";
import { readsTriggerVisit } from "./automation-trigger-qualification";
import { planAutomationUnits } from "./automation-unit-planning";
import {
  type AutomationWorkingCopy,
  loadAutomationWorkingCopy,
} from "./automation-working-copy";
import { ensurePassReminderPurpose } from "./pass-reminder-write-policy";

/** How many next fires a schedule's dry run shows (§8.1). */
const previewedFires = 5;

/** Rows per page, and so the most customers one response hydrates. */
const maxPageRows = 200;

type AutomationDryRunStartError =
  | CampaignNotFound
  | CampaignDeliveryMismatch
  | AutomationFlowInvalid
  | CampaignAudienceMissing
  | AutomationArchived
  | AutomationCalendarNeverOccurs
  | AutomationConditionAudienceMissing
  | DatabaseQueryError
  | HostDotyposSetupFailure;

type AutomationDryRunReadError =
  | AutomationPreviewNotFound
  | AutomationPageCursorInvalid
  | DatabaseQueryError;

/**
 * A dry run's customer with its lifecycle when Dotypos returned it, so the
 * Admin UI can show a deleted or expired customer's placeholder. Null when
 * Dotypos didn't return the customer or couldn't be read. The
 * administration API contract doesn't declare it, so the API leaves it out.
 */
export type AutomationDryRunCustomerWithLifecycle = AutomationDryRunCustomer & {
  readonly lifecycle: DotyposCustomerLifecycle | null;
};

/** A dry run whose page's customers carry their lifecycle. */
export type AutomationDryRunWithLifecycle = Omit<DryRunReport, "customers"> & {
  readonly customers: readonly AutomationDryRunCustomerWithLifecycle[];
};

/** An email's preview line as the dry run reports it: absent when blank. */
const previewLine = (preheader: string) =>
  preheader.trim() === "" ? {} : { preheader };

interface IAutomationDryRun {
  /**
   * Starts a dry run of the campaign's working copy (D6, D20), or returns
   * its running job. A completed schedule or replay also remains reusable.
   * Starting a new preview supersedes the campaign's older running preview.
   * Units evaluate its customers asynchronously, and an empty job completes
   * at once.
   */
  readonly start: (
    campaignId: CampaignId
  ) => Effect.Effect<AutomationPreviewStatus, AutomationDryRunStartError>;
  /**
   * A dry run's progress, counts and one page of rows, with what's
   * computed per response: a schedule's next fires and frequency, the
   * working copy's email in each covered locale, and the page's customers'
   * names and emails read live from Dotypos and never stored (D35). A dry
   * run that made no progress for an hour reads, and stays, failed.
   */
  readonly get: (
    input: AutomationPreviewRef
  ) => Effect.Effect<AutomationDryRunWithLifecycle, AutomationDryRunReadError>;
}

/** The keyset position after a page's last row. */
const rowCursor = automationPageCursor(
  Schema.Struct({
    triggerAt: instantStringSchema,
    customerId: DotyposCustomerIdSchema,
  })
);

export class AutomationDryRun extends Context.Service<
  AutomationDryRun,
  IAutomationDryRun
>()("@deskohub-workspace/email-campaigns/AutomationDryRun") {
  static Default = Layer.effect(
    this,
    Effect.gen(function* () {
      const { db, transaction } = yield* WorkspaceDatabase;
      const facts = yield* AutomationEvaluationFacts;
      const candidates = yield* CampaignCandidateRepository;
      const dotypos = yield* DotyposService;
      const passes = yield* PassReminderReads;

      /** The draft a dry run evaluates: refused while it can't be activated as is. */
      const draftOf = (copy: AutomationWorkingCopy) =>
        Effect.Do.pipe(
          Effect.tap(() =>
            copy.campaign.status === "archived"
              ? Effect.fail(
                  new AutomationArchived({ campaignId: copy.campaign.id })
                )
              : Effect.void
          ),
          Effect.bind("flow", () =>
            Option.match(copy.flow, {
              onNone: () =>
                Effect.fail(
                  new AutomationFlowInvalid({
                    message: "Save a flow before you dry-run the automation.",
                  })
                ),
              onSome: Effect.succeed,
            })
          ),
          Effect.tap(({ flow }) =>
            ensurePassReminderPurpose(flow.trigger, copy.campaign.purpose)
          ),
          Effect.tap(({ flow }) => {
            if (copy.campaign.emailId === null) return Effect.void;
            if (Option.isNone(copy.publishedEmail)) {
              return Effect.fail(
                new AutomationFlowInvalid({
                  message:
                    "The linked library email is archived or has no published version. Select another published email.",
                })
              );
            }
            return validatePublishedEmailForAutomationTrigger(
              copy.publishedEmail.value.document,
              flow.trigger
            );
          }),
          Effect.bind("audience", () =>
            Option.match(copy.audience, {
              onNone: () =>
                Effect.fail(
                  new CampaignAudienceMissing({
                    campaignId: copy.campaign.id,
                  })
                ),
              onSome: Effect.succeed,
            })
          ),
          // Both exist, so the hash does too.
          Effect.let("draftHash", () => Option.getOrThrow(copy.draftHash)),
          Effect.map(({ flow, audience, draftHash }) => ({
            copy,
            flow,
            audienceFilter: audience.filter,
            draftHash,
          }))
        );

      /**
       * The latest reusable dry run of this draft, after failing a running
       * one that stalled. Starting a pass preview after completion refreshes
       * the selected customers for the requested occurrence.
       */
      const reusablePreview = (input: {
        readonly campaignId: CampaignId;
        readonly draftHash: AutomationDraftHash;
        readonly now: Temporal.Instant;
        readonly occurrence:
          | ReturnType<typeof nextPassReminderPreviewOccurrence>
          | undefined;
      }) =>
        db
          .select()
          .from(previews)
          .where(
            and(
              eq(previews.campaignId, input.campaignId),
              inArray(previews.status, ["running", "completed"])
            )
          )
          .orderBy(desc(previews.createdAt))
          .pipe(
            Effect.flatMap((rows) =>
              Effect.forEach(rows, (row) => failStalledPreview(row, input.now))
            ),
            Effect.map((rows) =>
              Arr.findFirst(
                rows,
                (row) =>
                  row.draftHash === input.draftHash &&
                  (input.occurrence === undefined
                    ? row.status === "running" || row.status === "completed"
                    : row.status === "running" &&
                      row.asOf.equals(input.occurrence.fireAt))
              )
            )
          );

      /** The campaign's running dry run of another draft gives way (§8). */
      const supersedeRunning = (input: {
        readonly campaignId: CampaignId;
        readonly now: Temporal.Instant;
      }) =>
        db
          .select({ id: previews.id })
          .from(previews)
          .where(
            and(
              eq(previews.campaignId, input.campaignId),
              eq(previews.status, "running")
            )
          )
          .pipe(
            Effect.flatMap((running) =>
              Effect.forEach(
                running,
                ({ id }) =>
                  closePreview({
                    previewId: id,
                    status: "superseded",
                    at: input.now,
                  }),
                { discard: true }
              )
            )
          );

      /**
       * A schedule's next fire `F`, and its pool chunked like the fire's:
       * the one-off pool rules (consent included), in id order (§5.7).
       */
      const planScheduleFire = (
        input: AutomationPlanInput & {
          readonly calendar: Extract<
            AutomationFlow["trigger"],
            { readonly _tag: "Schedule" }
          >["calendar"];
        }
      ) =>
        Effect.Do.pipe(
          Effect.bind("fireAt", () =>
            nextStart(input.calendar, input.now).pipe(
              Effect.map(automationTickAtOrAfter),
              Effect.mapError(
                (cause) =>
                  new AutomationCalendarNeverOccurs({
                    location: { _tag: "Trigger" },
                    cause,
                  })
              )
            )
          ),
          Effect.bind("pool", () =>
            candidates
              .listCandidates({ purpose: input.copy.campaign.purpose })
              .pipe(
                Effect.map((rows) =>
                  rows
                    .map(({ dotyposCustomerId }) => dotyposCustomerId)
                    .toSorted()
                )
              )
          ),
          Effect.flatMap(({ fireAt, pool }) =>
            planUpcomingFire({ ...input, fireAt, pool })
          )
        );

      const passReminderPool = Effect.fn("AutomationDryRun.passReminderPool")(
        function* (
          input: Omit<ListDuePassReminders, "afterPassId" | "preview"> & {
            readonly purpose: CampaignPurpose;
          }
        ) {
          const customers = new Set<DotyposCustomerId>();
          let afterPassId: ListDuePassReminders["afterPassId"];
          for (;;) {
            const page = yield* passes.listDue({
              kind: input.kind,
              dueDate: input.dueDate,
              now: input.now,
              ...(afterPassId && { afterPassId }),
              preview: true,
            });
            if (page.length === 0) break;
            const eligible = yield* candidates.listCandidates({
              purpose: input.purpose,
              ids: [
                ...new Set(
                  page.map(({ dotyposCustomerId }) => dotyposCustomerId)
                ),
              ],
            });
            for (const { dotyposCustomerId } of eligible) {
              customers.add(dotyposCustomerId);
            }
            if (page.length < passReminderPageSize) break;
            afterPassId = page.at(-1)?.passId;
          }
          return [...customers].toSorted();
        }
      );

      const planUpcomingFire = (
        input: AutomationPlanInput & {
          readonly fireAt: Temporal.Instant;
          readonly pool: readonly DotyposCustomerId[];
        }
      ) =>
        Effect.Do.pipe(
          Effect.bind("plan", () =>
            facts.plan({
              filters: {
                entryAudience: input.audienceFilter,
                reachability: true,
                ...conditionFilters(input.flow),
              },
              context: {
                now: input.now,
                campaignId: Option.some(input.campaignId),
                trigger: Option.some({
                  kind: automationTriggerKind(input.flow.trigger),
                  at: input.fireAt,
                  reservationId: Option.none(),
                }),
              },
            })
          ),
          Effect.bind("chunks", ({ plan }) =>
            facts.pack({ reads: plan.reads, customers: input.pool })
          ),
          Effect.map(({ chunks }) => ({
            kind: "schedule" as const,
            asOf: input.fireAt,
            eventsTotal: null,
            chunks,
          }))
        );

      const planPassReminder = (
        input: AutomationPlanInput,
        occurrence: ReturnType<typeof nextPassReminderPreviewOccurrence>
      ) =>
        passReminderPool({
          kind: occurrence.kind,
          dueDate: occurrence.dueDate,
          now: input.now,
          purpose: input.copy.campaign.purpose,
        }).pipe(
          Effect.flatMap((pool) =>
            planUpcomingFire({ ...input, fireAt: occurrence.fireAt, pool })
          )
        );

      /**
       * An event trigger's replay: the latest 1,000 events of the last 30
       * days, their distinct customers chunked in id order, each chunk
       * also paying for the live re-check of its events' visits (§8.2).
       */
      const planReplay = (input: {
        readonly campaignId: CampaignId;
        readonly flow: AutomationFlow;
        readonly audienceFilter: AutomationPlanInput["audienceFilter"];
        readonly now: Temporal.Instant;
      }) => {
        const kind = automationTriggerKind(input.flow.trigger);
        const context: AudienceEvaluationContext = {
          now: input.now,
          campaignId: Option.some(input.campaignId),
          trigger: Option.some({
            kind,
            at: input.now,
            reservationId: Option.none(),
          }),
        };
        return Option.match(
          replayEventScope(input.flow.trigger, {
            asOf: input.now,
            createdAt: input.now,
          }),
          {
            onNone: () =>
              Effect.die(new Error("A schedule trigger has no replay")),
            onSome: (scope) =>
              Effect.Do.pipe(
                Effect.bind("eventsTotal", () => countReplayEvents(scope)),
                Effect.bind("events", () => selectReplayEvents(scope)),
                Effect.bind("plan", () =>
                  facts.plan({
                    filters: {
                      entryAudience: input.audienceFilter,
                      reachability: false,
                      ...conditionFilters(input.flow),
                    },
                    context,
                  })
                ),
                Effect.bind("chunks", ({ plan, events }) =>
                  facts.pack({
                    reads: plan.reads,
                    customers: [
                      ...new Set(
                        events.map(({ dotyposCustomerId }) => dotyposCustomerId)
                      ),
                    ].toSorted(),
                  })
                ),
                Effect.map(({ eventsTotal, events, chunks }) => ({
                  kind: "replay" as const,
                  asOf: input.now,
                  eventsTotal,
                  chunks: chunks.map((chunk) => ({
                    ...chunk,
                    requestCost:
                      chunk.requestCost +
                      (readsTriggerVisit(input.flow.trigger)
                        ? recheckCost(events, chunk.customers)
                        : 0),
                  })),
                }))
              ),
          }
        );
      };

      const createPreview = (
        input: AutomationPlanInput,
        occurrence:
          | ReturnType<typeof nextPassReminderPreviewOccurrence>
          | undefined
      ) =>
        Effect.Do.pipe(
          Effect.bind(
            "planned",
            (): Effect.Effect<
              PlannedPreview,
              AutomationDryRunStartError,
              WorkspaceTransaction
            > => {
              if (occurrence !== undefined) {
                return planPassReminder(input, occurrence);
              }
              const { trigger } = input.flow;
              return trigger._tag === "Schedule"
                ? planScheduleFire({ ...input, calendar: trigger.calendar })
                : planReplay(input);
            }
          ),
          Effect.tap(() =>
            supersedeRunning({
              campaignId: input.campaignId,
              now: input.now,
            })
          ),
          Effect.bind("preview", ({ planned }) =>
            db
              .insert(previews)
              .values({
                campaignId: input.campaignId,
                draftHash: input.draftHash,
                kind: planned.kind,
                status: planned.chunks.length === 0 ? "completed" : "running",
                asOf: planned.asOf,
                unitsTotal: planned.chunks.length,
                eventsTotal: planned.eventsTotal,
                createdAt: input.now,
                completedAt: planned.chunks.length === 0 ? input.now : null,
              })
              .returning()
              .pipe(
                Effect.flatMap(([row]) =>
                  row === undefined
                    ? Effect.die("Dry run insert returned no row.")
                    : Effect.succeed(row)
                )
              )
          ),
          Effect.tap(({ planned, preview }) =>
            planAutomationUnits(
              planned.chunks.map((chunk, index) =>
                plannedPreviewUnit({
                  previewId: preview.id,
                  campaignId: input.campaignId,
                  index,
                  customers: chunk.customers,
                  requestCost: chunk.requestCost,
                })
              ),
              input.now
            )
          ),
          Effect.map(({ preview }) => preview)
        );

      const start: IAutomationDryRun["start"] = Effect.fn(
        "AutomationDryRun.start"
      )((campaignId) =>
        transaction(
          Effect.Do.pipe(
            // Serialises concurrent starts, and with activation and archive.
            Effect.tap(() => lockAutomationForLifecycle(campaignId)),
            Effect.bind("now", () => currentInstant),
            Effect.bind("copy", () => loadAutomationWorkingCopy(campaignId)),
            Effect.bind("draft", ({ copy }) => draftOf(copy)),
            Effect.let(
              "occurrence",
              ({
                now,
                draft: {
                  flow: { trigger },
                },
              }) =>
                isPassReminderTrigger(trigger)
                  ? nextPassReminderPreviewOccurrence(trigger, now)
                  : undefined
            ),
            Effect.bind("reusable", ({ draft, now, occurrence }) =>
              reusablePreview({
                campaignId,
                draftHash: draft.draftHash,
                now,
                occurrence,
              })
            ),
            Effect.flatMap(({ draft, now, reusable, occurrence }) =>
              Option.match(reusable, {
                onSome: (preview) =>
                  Effect.as(reportDryRun(preview, "unchanged"), preview),
                onNone: () =>
                  createPreview(
                    {
                      campaignId,
                      copy: draft.copy,
                      flow: draft.flow,
                      audienceFilter: draft.audienceFilter,
                      draftHash: draft.draftHash,
                      now,
                    },
                    occurrence
                  ).pipe(
                    Effect.tap((preview) => reportDryRun(preview, "changed"))
                  ),
              })
            ),
            Effect.map(previewStatus)
          )
        )
      );

      const get = yield* makeDryRunReader((customers) =>
        readAutomationCustomerContacts(customers).pipe(
          Effect.provideService(DotyposService, dotypos)
        )
      );

      return { start, get } satisfies IAutomationDryRun;
    })
  );

  /**
   * Starting a dry run connects to the host's Dotypos, which its units read
   * customers from, so a host without it refuses to start one. Reading a dry
   * run connects only to name its customers.
   */
  static Live = Layer.effect(
    this,
    Effect.gen(function* () {
      const database = Layer.succeed(
        WorkspaceDatabase,
        yield* WorkspaceDatabase
      );
      const inventory = Layer.succeed(
        AdvisoryAvailabilityInventory,
        yield* AdvisoryAvailabilityInventory
      );
      const dotypos = yield* hostDotypos;
      const starting = AutomationDryRun.Default.pipe(
        Layer.provide(
          Layer.mergeAll(
            AutomationEvaluationFacts.Default,
            CampaignCandidateRepository.Default,
            PassReminderReads.Default
          )
        ),
        Layer.provide(Layer.mergeAll(database, dotypos, inventory))
      );
      return {
        start: (campaignId) =>
          AutomationDryRun.use((dryRuns) => dryRuns.start(campaignId)).pipe(
            Effect.provide(starting)
          ),
        get: yield* makeDryRunReader(yield* hostCustomerContacts),
      } satisfies IAutomationDryRun;
    })
  ).pipe(Layer.provide(WorkspaceDatabase.Default));
}

/** Reads dry runs from the database, naming customers with `readContacts`. */
const makeDryRunReader = Effect.fnUntraced(function* (
  readContacts: CustomerContactReader
) {
  const { db, transaction } = yield* WorkspaceDatabase;

  /** Names, emails and lifecycles of the page's customers, read live and never stored. */
  const hydrate = (
    customers: readonly DotyposCustomerId[]
  ): Effect.Effect<readonly AutomationDryRunCustomerWithLifecycle[]> =>
    readContacts(customers).pipe(
      Effect.map((contacts) =>
        customers.map((customerId) => {
          const contact = Option.getOrUndefined(contacts)?.get(customerId);
          return {
            customerId,
            name: contact?.name ?? null,
            email: contact?.email ?? null,
            lifecycle: contact?.lifecycle ?? null,
          };
        })
      )
    );

  /** Renders the working copy's email (published library email or inline content). */
  const renderEmails = (
    copy: Option.Option<AutomationWorkingCopy>,
    preview: AutomationPreviewRow
  ): Effect.Effect<
    AutomationDryRunWithLifecycle["emails"],
    | Effect.Error<ReturnType<typeof renderCampaignEmailPreview>>
    | Effect.Error<ReturnType<typeof sampleCampaignEmailContent>>
  > =>
    Option.match(copy, {
      onNone: () => Effect.succeed([]),
      onSome: ({ campaign, publishedEmail }) => {
        if (Option.isSome(publishedEmail)) {
          const { document } = publishedEmail.value;
          const locales = campaignLocales.filter((locale) =>
            Object.hasOwn(document.translations, locale)
          );
          return Effect.forEach(locales, (locale) =>
            sampleCampaignEmailContent(document, locale, {
              now: preview.asOf,
            }).pipe(
              Effect.flatMap((content) =>
                renderCampaignEmailPreview({
                  templateKey: document.templateKey,
                  purpose: document.purpose,
                  locale,
                  content,
                }).pipe(
                  Effect.map((email) => ({
                    locale,
                    ...email,
                    ...previewLine(content.preheader),
                  }))
                )
              )
            )
          );
        }
        const localizedContent = campaignLocaleEntries(
          campaign.content,
          campaignLocales
        );
        return Effect.forEach(localizedContent, ([locale, content]) =>
          renderCampaignEmailPreview({
            templateKey: campaign.templateKey,
            purpose: campaign.purpose,
            locale,
            content,
          }).pipe(
            Effect.map((email) => ({
              locale,
              ...email,
              ...previewLine(content.preheader),
            }))
          )
        );
      },
    });

  const get: IAutomationDryRun["get"] = Effect.fn("AutomationDryRun.get")(
    function* (input) {
      const now = yield* currentInstant;
      const limit = input.limit ?? maxPageRows;
      const position = yield* Effect.transposeOption(
        Option.map(Option.fromUndefinedOr(input.cursor), rowCursor.decode)
      );
      const { preview, rows, copy } = yield* transaction(
        Effect.Do.pipe(
          Effect.bind("stored", () =>
            db
              .select()
              .from(previews)
              .where(eq(previews.id, input.previewId))
              .pipe(
                Effect.flatMap(([row]) =>
                  row === undefined
                    ? Effect.fail(
                        new AutomationPreviewNotFound({
                          previewId: input.previewId,
                        })
                      )
                    : Effect.succeed(row)
                )
              )
          ),
          Effect.bind("preview", ({ stored }) =>
            failStalledPreview(stored, now)
          ),
          Effect.bind("rows", ({ preview }) =>
            db
              .select()
              .from(previewRows)
              .where(
                and(
                  eq(previewRows.previewId, preview.id),
                  Option.match(position, {
                    onNone: () => undefined,
                    onSome: ({ triggerAt, customerId }) => {
                      const after = Temporal.Instant.from(triggerAt);
                      return or(
                        gt(previewRows.triggerAt, after),
                        and(
                          eq(previewRows.triggerAt, after),
                          gt(previewRows.dotyposCustomerId, customerId)
                        )
                      );
                    },
                  })
                )
              )
              .orderBy(
                asc(previewRows.triggerAt),
                asc(previewRows.dotyposCustomerId)
              )
              .limit(limit + 1)
          ),
          Effect.bind("copy", ({ preview }) =>
            loadAutomationWorkingCopy(preview.campaignId).pipe(
              Effect.map((copy) =>
                Option.filter(Option.some(copy), ({ draftHash }) =>
                  Option.contains(draftHash, preview.draftHash)
                )
              ),
              Effect.catchTags({
                CampaignNotFound: () => Effect.succeed(Option.none()),
                CampaignDeliveryMismatch: () => Effect.succeed(Option.none()),
                AutomationFlowInvalid: () => Effect.succeed(Option.none()),
              })
            )
          )
        )
      );
      const page = rows.slice(0, limit);
      const last = page.at(-1);
      const schedule = Option.flatMap(copy, ({ flow }) =>
        Option.filter(flow, ({ trigger }) => trigger._tag === "Schedule")
      );
      const passReminder = Option.exists(copy, ({ flow }) =>
        Option.exists(flow, ({ trigger }) => isPassReminderTrigger(trigger))
      );
      const emails = yield* renderEmails(copy, preview).pipe(
        Effect.tapError((error) =>
          Effect.logError("Dry run email failed to render", error)
        ),
        Effect.orElseSucceed(() => [])
      );
      const customers = yield* hydrate([
        ...new Set(page.map(({ dotyposCustomerId }) => dotyposCustomerId)),
      ]);
      const dryRun: AutomationDryRunWithLifecycle = {
        ...previewStatus(preview),
        nextFires: Option.match(schedule, {
          onNone: () => (passReminder ? [preview.asOf.toString()] : []),
          onSome: ({ trigger }) =>
            trigger._tag === "Schedule"
              ? nextFires(trigger.calendar, now).map(String)
              : [],
        }),
        frequency: Option.match(schedule, {
          onNone: () => null,
          onSome: ({ trigger }) => automationTriggerSummary(trigger).frequency,
        }),
        counts: previewCounts(preview.counts),
        eventsTotal: preview.eventsTotal,
        truncated:
          preview.eventsTotal !== null &&
          preview.eventsTotal > replayEventLimit,
        rows: page.map((row) => ({
          triggerAt: row.triggerAt.toString(),
          customerId: row.dotyposCustomerId,
          customerEventId: row.customerEventId,
          outcome: row.outcome,
          stepId: row.stepId,
          sendAt: row.sendAt?.toString() ?? null,
          skipReason: row.skipReason,
          projected: row.projected,
          reservationStatusesApproximate: row.reservationStatusesApproximate,
        })),
        nextCursor:
          rows.length > limit && last !== undefined
            ? rowCursor.encode({
                triggerAt: instantStringSchema.make(
                  last.triggerAt.toString({ smallestUnit: "microsecond" })
                ),
                customerId: last.dotyposCustomerId,
              })
            : null,
        customers,
        profileFactsAreCurrent: true,
        emails,
      };
      return dryRun;
    }
  );

  return get;
});

/** What a new dry run evaluates, before its row exists. */
type PlannedPreview = {
  readonly kind: "schedule" | "replay";
  readonly asOf: Temporal.Instant;
  readonly eventsTotal: number | null;
  readonly chunks: readonly {
    readonly customers: readonly DotyposCustomerId[];
    readonly requestCost: number;
  }[];
};

type AutomationPlanInput = {
  readonly campaignId: CampaignId;
  readonly copy: AutomationWorkingCopy;
  readonly flow: AutomationFlow;
  readonly audienceFilter: AudienceFilter;
  readonly draftHash: AutomationDraftHash;
  readonly now: Temporal.Instant;
};

/** The condition steps' filters for a fact plan, when the flow has any. */
const conditionFilters = (flow: AutomationFlow) =>
  Option.match(conditionFilterOf(flow), {
    onNone: () => ({}),
    onSome: (condition) => ({ condition }),
  });

/** One Dotypos request per 100 of the chunk's replayed reservations. */
const recheckCost = (
  events: readonly {
    readonly dotyposCustomerId: DotyposCustomerId;
    readonly workspaceReservationId: string | null;
  }[],
  customers: readonly DotyposCustomerId[]
) => {
  const chunk = new Set(customers);
  const reservations = new Set(
    events.flatMap(({ dotyposCustomerId, workspaceReservationId }) =>
      chunk.has(dotyposCustomerId) && workspaceReservationId !== null
        ? [workspaceReservationId]
        : []
    )
  );
  return dotyposIdReadRequests(reservations.size);
};

/**
 * `f₁ = nextStart(C, now)`, `fᵢ₊₁ = nextStart(C, fᵢ)`, within the horizon
 * (§8.1), each on the engine tick it fires on. Saved schedules fire only on
 * ticks, so rounding changes none of theirs.
 */
const nextFires = (
  calendar: Extract<
    AutomationFlow["trigger"],
    { readonly _tag: "Schedule" }
  >["calendar"],
  now: Temporal.Instant
): readonly Temporal.Instant[] => {
  const fires: Temporal.Instant[] = [];
  let after = now;
  while (fires.length < previewedFires) {
    const next = nextStartWithinHorizon(calendar, after);
    if (Option.isNone(next)) break;
    fires.push(automationTickAtOrAfter(next.value));
    after = next.value;
  }
  return fires;
};

/** Reports a dry run that is still running as `pending`, else as `finished`. */
const reportDryRun = (
  { status }: AutomationPreviewRow,
  finished: AdministrationVerdict
) => reportVerdict(status === "running" ? "pending" : finished);

const previewStatus = (
  preview: AutomationPreviewRow
): AutomationPreviewStatus => ({
  previewId: preview.id,
  campaignId: preview.campaignId,
  draftHash: preview.draftHash,
  kind: preview.kind,
  status: preview.status,
  asOf: preview.asOf.toString(),
  unitsDone: preview.unitsDone,
  unitsTotal: preview.unitsTotal,
  errorCode: preview.errorCode,
  createdAt: preview.createdAt.toString(),
  completedAt: preview.completedAt?.toString() ?? null,
});

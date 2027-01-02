import "server-only";

import type {
  AutomationEngineHealth,
  AutomationFlow,
  AutomationRunStats,
  AutomationVersionSummary,
} from "@deskohub/workspace-admin-api";
import { Array as Arr, Clock, Effect, Option, Result, Schema } from "effect";
import { AdministrationRecordNotFound } from "@/features/administrators/server/administration-request.server";
import { automationRunIdSchema } from "../../../automation/automation-identifiers";
import type {
  AutomationRunDetailWithLifecycle,
  AutomationRunPageWithLifecycle,
} from "../../../automation/backend/automation-run-log.service";
import type { CampaignId } from "../../../campaign-identifiers";
import { loadAudienceValueLookups } from "../../audiences/audience-value-lookups.server";
import {
  type CampaignPageError,
  type CampaignPageInvoker,
  isInstalledCampaignDomainError,
  isInstalledOperationNotFound,
  runCampaignPage,
} from "../../installed-campaigns.server";
import type { AutomatedCampaign } from "../automated-campaign.server";
import type { ConditionWording } from "./automation-condition-failures";
import type { AutomationRunFilters } from "./automation-run-filters";

/** A port failure the run log words by its code. */
export interface AutomationRunLogFailure {
  readonly code: string;
}

type Loaded<A> = Result.Result<A, AutomationRunLogFailure>;

/** Each published version's flow, to name the steps runs are at. */
export type AutomationFlowsByVersion = ReadonlyMap<number, AutomationFlow>;

export interface AutomationRunLog {
  /** The counts and the versions they can be narrowed to. */
  readonly summary: Loaded<{
    readonly stats: AutomationRunStats;
    readonly versions: readonly AutomationVersionSummary[];
  }>;
  readonly runs: Loaded<AutomationRunPageWithLifecycle>;
  readonly health: Loaded<AutomationEngineHealth>;
  /** When the page read the engine's health, in epoch milliseconds. */
  readonly checkedAt: number;
  readonly flows: AutomationFlowsByVersion;
  /** The flow the counts and the step filter name steps by. */
  readonly flow: AutomationFlow | null;
}

/** The field `field` builds from a present value, or no field. */
const optionalField = <A, Field extends object>(
  value: Option.Option<A>,
  field: (present: A) => Field
) => Option.match(value, { onNone: () => ({}), onSome: field });

/**
 * Turns a domain port failure into a degraded section result while letting
 * auth, stale-session, and malformed transport failures propagate.
 */
const domainResult = <A, R>(effect: Effect.Effect<A, CampaignPageError, R>) =>
  effect.pipe(
    Effect.map((value): Loaded<A> => Result.succeed(value)),
    Effect.catchIf(isInstalledCampaignDomainError, (error) =>
      Effect.succeed<Loaded<A>>(Result.fail(error))
    )
  );

/** The flows of `versionNumbers`; a version that fails with a domain error names no steps. */
const loadFlows = <R>(
  invoke: CampaignPageInvoker<R>,
  campaignId: CampaignId,
  versionNumbers: Iterable<number>
) =>
  Effect.forEach(
    new Set(versionNumbers),
    (versionNumber) =>
      invoke("getAutomationVersion", {
        campaignId,
        versionNumber,
      }).pipe(
        Effect.map(({ flow }) => Option.some([versionNumber, flow] as const)),
        Effect.catchIf(isInstalledCampaignDomainError, () => Effect.succeedNone)
      ),
    { concurrency: "unbounded" }
  ).pipe(Effect.map((entries) => new Map(Arr.getSomes(entries))));

const latestVersionNumber = (
  versions: readonly AutomationVersionSummary[]
): number | undefined =>
  versions.length === 0
    ? undefined
    : Math.max(...versions.map(({ versionNumber }) => versionNumber));

const loadRunLog = <R>(
  invoke: CampaignPageInvoker<R>,
  { campaign, automation }: AutomatedCampaign,
  filters: AutomationRunFilters
) =>
  Effect.gen(function* () {
    const campaignId = campaign.id;
    const version = optionalField(filters.versionNumber, (versionNumber) => ({
      versionNumber,
    }));
    const [summary, runs, health, checkedAt] = yield* Effect.all(
      [
        domainResult(
          Effect.all(
            {
              stats: invoke("getAutomationRunStats", {
                campaignId,
                ...version,
              }),
              versions: invoke("listAutomationVersions", {
                campaignId,
              }),
            },
            { concurrency: "unbounded" }
          )
        ),
        domainResult(
          invoke("listAutomationRuns", {
            campaignId,
            ...version,
            ...optionalField(filters.state, (state) => ({ state })),
            ...optionalField(filters.outcome, (outcome) => ({ outcome })),
            ...optionalField(filters.skipReason, (skipReason) => ({
              skipReason,
            })),
            ...optionalField(filters.stepId, (stepId) => ({ stepId })),
            ...optionalField(filters.customerId, (customerId) => ({
              customerId,
            })),
            ...optionalField(filters.cursor, (cursor) => ({ cursor })),
          })
        ),
        domainResult(invoke("getAutomationEngineHealth", {})),
        Clock.currentTimeMillis,
      ],
      { concurrency: "unbounded" }
    );
    const flowVersion = Option.orElse(filters.versionNumber, () =>
      Option.fromNullishOr(
        automation.activeVersion?.versionNumber ??
          latestVersionNumber(Result.getOrUndefined(summary)?.versions ?? [])
      )
    );
    const flows = yield* loadFlows(invoke, campaignId, [
      ...Option.toArray(flowVersion),
      ...(Result.getOrUndefined(runs)?.runs.map(
        ({ versionNumber }) => versionNumber
      ) ?? []),
    ]);
    return {
      summary,
      runs,
      health,
      checkedAt,
      flows,
      flow: Option.match(flowVersion, {
        onNone: () => automation.flow,
        onSome: (versionNumber) => flows.get(versionNumber) ?? automation.flow,
      }),
    } satisfies AutomationRunLog;
  }).pipe(Effect.withSpan("AutomationRunLog.load"));

/** The run log of an automated campaign: counts, one page of runs, engine health. */
export const loadAutomationRunLog = (
  automated: AutomatedCampaign,
  filters: AutomationRunFilters
): Promise<AutomationRunLog> =>
  runCampaignPage("email-campaigns.admin.load-automation-run-log", (invoke) =>
    loadRunLog(invoke, automated, filters)
  );

export interface AutomationRunRecord {
  readonly run: AutomationRunDetailWithLifecycle;
  /** The flow of the run's own version, or `null` when it fails to load. */
  readonly flow: AutomationFlow | null;
  /** The names a failed condition's clauses are worded with. */
  readonly conditionWording: ConditionWording;
}

const loadRun = <R>(
  invoke: CampaignPageInvoker<R>,
  campaignId: CampaignId,
  routeRunId: string
) =>
  Effect.gen(function* () {
    const runId = yield* Option.match(
      Schema.decodeOption(automationRunIdSchema)(routeRunId),
      {
        onNone: () => Effect.fail(new AdministrationRecordNotFound()),
        onSome: Effect.succeed,
      }
    );
    const run = yield* invoke("getAutomationRun", { runId });
    if (run.campaignId !== campaignId) {
      return yield* new AdministrationRecordNotFound();
    }
    const conditionFailed = run.timeline.some(
      ({ kind }) => kind === "condition-failed"
    );
    const [flows, audiences] = yield* Effect.all(
      [
        loadFlows(invoke, campaignId, [run.versionNumber]),
        conditionFailed
          ? invoke("listCampaignAudiences", {}).pipe(
              Effect.map(
                (list) => new Map(list.map(({ id, title }) => [id, title]))
              ),
              Effect.catchIf(isInstalledCampaignDomainError, () =>
                Effect.succeed(new Map<string, string>())
              )
            )
          : Effect.succeed(new Map<string, string>()),
      ],
      { concurrency: "unbounded" }
    );
    return {
      run,
      flow: flows.get(run.versionNumber) ?? null,
      conditionFailed,
      audiences,
    };
  }).pipe(Effect.withSpan("AutomationRun.load"));

/**
 * One run of the campaign with its version's flow, or the not-found page for
 * a malformed id, a missing run, or a run of another campaign.
 */
export const loadAutomationRun = async (
  campaignId: CampaignId,
  routeRunId: string
): Promise<AutomationRunRecord> => {
  const { run, flow, conditionFailed, audiences } = await runCampaignPage(
    "email-campaigns.admin.load-automation-run",
    (invoke) =>
      loadRun(invoke, campaignId, routeRunId).pipe(
        Effect.catchIf(isInstalledOperationNotFound, () =>
          Effect.fail(new AdministrationRecordNotFound())
        )
      )
  );
  return {
    run,
    flow,
    conditionWording: {
      audiences,
      lookups: conditionFailed ? await loadAudienceValueLookups() : {},
    },
  };
};

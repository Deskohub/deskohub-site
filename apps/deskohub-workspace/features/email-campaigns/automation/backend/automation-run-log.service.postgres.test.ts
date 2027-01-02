import "@/shared/testing/workspace-test-env";

import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import {
  DotyposCloudIdSchema,
  type DotyposCustomer,
  type DotyposCustomerId,
  DotyposCustomerIdSchema,
  DotyposService,
  DotyposUnavailable,
  makeDotyposRuntimeConfigLayer,
} from "@deskohub/dotypos";
import { DotyposServiceMock } from "@deskohub/dotypos/backend/service.mock";
import { makeInMemoryDotypos } from "@deskohub/dotypos/testing";
import { testEmailAddress } from "@deskohub/test-email";
import {
  type AutomationRunListInputType as AutomationRunListInput,
  AutomationStepId,
} from "@deskohub/workspace-admin-api";
import { censorLoggerOptions } from "@deskohub/workspace-telemetry/censorship";
import { sql } from "drizzle-orm";
import {
  Effect,
  Exit,
  type Layer,
  Logger,
  References,
  Schema,
  Tracer,
} from "effect";
import { FetchHttpClient } from "effect/http";
import { WorkspaceDatabase } from "@/db/database.service";
import { emailCampaignAutomationRuns } from "@/db/schema";
import {
  deleteAutomatedCampaigns,
  deleteCampaigns,
  seedAutomatedCampaign,
  seedAutomationVersion,
  seedCampaignSend,
} from "@/features/email-campaigns/backend/email-campaigns.test-utils";
import {
  type CampaignId,
  campaignIdSchema,
} from "@/features/email-campaigns/campaign-identifiers";
import { requireValue } from "@/shared/testing/require-value.test-utils";
import { createWorkspacePostgresSuiteDatabase } from "@/shared/testing/workspace-postgres-test-database.test-utils";
import {
  type AutomationRunId,
  type AutomationVersionId,
  automationRunIdSchema,
} from "../automation-identifiers";
import type { AutomationRunOutcome } from "../automation-states";
import {
  AutomationRunLog,
  type AutomationRunSummaryWithLifecycle,
} from "./automation-run-log.service";

/**
 * The suite swaps a table constraint, so it runs on a database of its own.
 */
const testDatabase =
  await createWorkspacePostgresSuiteDatabase("automation_run_log");
afterAll(() => testDatabase?.close());

const suite = crypto.randomUUID().slice(0, 8);
const customerId = (name: string) =>
  DotyposCustomerIdSchema.make(`automation-run-log-${suite}-${name}`);
const stepId = (id: string) => AutomationStepId.make(id);

const startedAt = Temporal.Instant.from("2026-10-19T08:00:00Z");
const minutes = (count: number) => startedAt.add({ minutes: count });

/** How a seeded run stands: open at a step, or ended with an outcome. */
type SeededRunState =
  | { readonly status: "active"; readonly phase: "ready" | "waiting" }
  | {
      readonly status: "ended";
      readonly outcome: AutomationRunOutcome;
      readonly reason?: NonNullable<
        (typeof emailCampaignAutomationRuns.$inferInsert)["outcomeReason"]
      >;
    };

const kindCheck = "email_campaign_automation_run_events_kind_check";

const zeroSkipReasons = {
  "missing-from-dotypos": 0,
  "deleted-customer": 0,
  "missing-email": 0,
  "invalid-email": 0,
  "consent-withdrawn": 0,
  "outside-test-domain": 0,
  "pass-holder": 0,
  "already-sent-once": 0,
};

/** A synthetic Dotypos profile; `undefined` fields are left out. */
const profile = (
  id: DotyposCustomerId,
  fields: Pick<DotyposCustomer, "firstName" | "lastName" | "companyName"> & {
    readonly email?: string;
  }
) =>
  ({
    id,
    _cloudId: DotyposCloudIdSchema.make("automation-run-log-cloud"),
    points: "0",
    flags: "0",
    display: true,
    deleted: false,
    ...fields,
  }) satisfies DotyposCustomer;

describe.skipIf(!testDatabase)(
  "automation run log on disposable Postgres",
  () => {
    if (!testDatabase) return;
    const { db, pool, layer } = testDatabase;
    const automatedIds: CampaignId[] = [];
    const oneOffIds: CampaignId[] = [];
    let kindCheckDefinition = "";

    const noCustomers = DotyposServiceMock({
      getCustomersByIds: (ids) =>
        Effect.succeed([]).pipe(
          Effect.flatMap((records) =>
            makeInMemoryDotypos({
              customers: records,
            }).service.getCustomersByIds(ids)
          )
        ),
    });

    const run = <A, E>(
      operation: (log: AutomationRunLog["Service"]) => Effect.Effect<A, E>,
      dotypos: Layer.Layer<DotyposService> = noCustomers
    ) =>
      Effect.runPromise(
        Effect.flatMap(AutomationRunLog, operation).pipe(
          Effect.provide(AutomationRunLog.Default),
          Effect.provide(layer),
          Effect.provide(dotypos)
        )
      );

    const failure = <A, E>(
      operation: (log: AutomationRunLog["Service"]) => Effect.Effect<A, E>
    ) => run((log) => Effect.flip(operation(log)));

    const automation = async () => {
      const campaignId = await seedAutomatedCampaign(db, {
        purpose: "marketing",
      });
      automatedIds.push(campaignId);
      const versionIds = [
        await seedAutomationVersion(db, {
          campaignId,
          purpose: "marketing",
          versionNumber: 1,
        }),
        await seedAutomationVersion(db, {
          campaignId,
          purpose: "marketing",
          versionNumber: 2,
        }),
      ] as const;
      return { campaignId, versionIds };
    };

    const seedRun = async (input: {
      readonly campaignId: CampaignId;
      readonly versionId: AutomationVersionId;
      readonly customer: string;
      readonly step: string;
      readonly startedAt: Temporal.Instant;
      readonly state: SeededRunState;
    }) => {
      const { state } = input;
      const [row] = await Effect.runPromise(
        db
          .insert(emailCampaignAutomationRuns)
          .values({
            campaignId: input.campaignId,
            versionId: input.versionId,
            dotyposCustomerId: customerId(input.customer),
            triggerKind: "account-created",
            triggerAt: input.startedAt,
            status: state.status,
            stepId: stepId(input.step),
            stepEnteredAt: input.startedAt,
            startedAt: input.startedAt,
            ...(state.status === "active"
              ? { phase: state.phase, dueAt: input.startedAt.add({ hours: 1 }) }
              : {
                  outcome: state.outcome,
                  outcomeReason: state.reason ?? null,
                  endedAt: input.startedAt.add({ minutes: 30 }),
                }),
          })
          .returning({ id: emailCampaignAutomationRuns.id })
      );
      return requireValue(row).id;
    };

    let seeded: Awaited<ReturnType<typeof seedLog>>;

    /** Seven runs over two versions and two steps; r5 and r6 start together. */
    const seedLog = async () => {
      const { campaignId, versionIds } = await automation();
      const [v1, v2] = versionIds;
      const runs = [
        {
          versionId: v1,
          step: "s1",
          state: { status: "ended", outcome: "sent" },
        },
        {
          versionId: v1,
          step: "s2",
          state: {
            status: "ended",
            outcome: "skipped",
            reason: "consent-withdrawn",
          },
        },
        {
          versionId: v1,
          step: "s1",
          state: { status: "active", phase: "ready" },
        },
        {
          versionId: v2,
          step: "s1",
          state: { status: "ended", outcome: "condition-failed" },
        },
        {
          versionId: v2,
          step: "s2",
          state: { status: "active", phase: "waiting" },
        },
        {
          versionId: v2,
          step: "s2",
          state: {
            status: "ended",
            outcome: "failed",
            reason: "evaluation-unavailable",
          },
        },
        {
          versionId: v2,
          step: "s2",
          state: { status: "ended", outcome: "sent" },
        },
      ] as const;
      const ids: AutomationRunId[] = [];
      for (const [index, seededRun] of runs.entries()) {
        ids.push(
          await seedRun({
            campaignId,
            ...seededRun,
            customer: `r${index}`,
            startedAt: minutes(Math.min(index, 5)),
          })
        );
      }
      return { campaignId, ids };
    };

    /** Newest first: by start, then by id among runs that started together. */
    const newestFirst = (ids: readonly AutomationRunId[]) => {
      const [r0, r1, r2, r3, r4, r5, r6] = ids;
      const [tiedFirst, tiedSecond] = [requireValue(r5), requireValue(r6)]
        .sort()
        .reverse();
      return [
        requireValue(tiedFirst),
        requireValue(tiedSecond),
        requireValue(r4),
        requireValue(r3),
        requireValue(r2),
        requireValue(r1),
        requireValue(r0),
      ];
    };

    beforeAll(async () => {
      seeded = await seedLog();
      const { rows } = await pool.query<{ definition: unknown }>(
        "select pg_get_constraintdef(oid) as definition from pg_constraint where conname = $1",
        [kindCheck]
      );
      kindCheckDefinition = Schema.decodeUnknownSync(Schema.String)(
        requireValue(rows[0], "timeline event kind constraint").definition
      );
    });

    afterAll(async () => {
      await deleteAutomatedCampaigns(db, automatedIds);
      await deleteCampaigns(pool, oneOffIds);
      await pool.query(
        `alter table email_campaign_automation_run_events validate constraint ${kindCheck}`
      );
    });

    test("lists runs newest first, narrowed by each filter", async () => {
      const { campaignId, ids } = seeded;
      const [r0, r1, r2, r3, r4, r5, r6] = ids;
      const listed = (filters: Omit<AutomationRunListInput, "campaignId">) =>
        run((log) => log.listRuns({ campaignId, ...filters })).then((page) =>
          page.runs.map(({ runId }) => runId)
        );

      expect(await listed({})).toEqual(newestFirst(ids));
      expect(await listed({ state: "active" })).toEqual([
        requireValue(r4),
        requireValue(r2),
      ]);
      expect(await listed({ stepId: "s1" })).toEqual([
        requireValue(r3),
        requireValue(r2),
        requireValue(r0),
      ]);
      expect(await listed({ outcome: "sent" })).toEqual([
        requireValue(r6),
        requireValue(r0),
      ]);
      expect(await listed({ versionNumber: 1 })).toEqual([
        requireValue(r2),
        requireValue(r1),
        requireValue(r0),
      ]);
      expect(await listed({ customerId: customerId("r3") })).toEqual([
        requireValue(r3),
      ]);
      expect(
        await listed({ state: "ended", stepId: "s2", versionNumber: 2 })
      ).toEqual(newestFirst(ids).filter((id) => id === r5 || id === r6));
    });

    test("maps each run to the contract, with phase and due only while active", async () => {
      const { campaignId, ids } = seeded;
      const page = await run((log) => log.listRuns({ campaignId }));
      const byId = new Map(
        page.runs.map((summary) => [summary.runId, summary])
      );

      expect(byId.get(requireValue(ids[4]))).toEqual({
        runId: requireValue(ids[4]),
        campaignId,
        versionNumber: 2,
        customerId: customerId("r4"),
        customerName: null,
        customerEmail: null,
        customerProfileStatus: "not-found",
        customerLifecycle: null,
        triggerKind: "account-created",
        triggerAt: minutes(4).toString(),
        state: "active",
        phase: "waiting",
        stepId: stepId("s2"),
        dueAt: minutes(4).add({ hours: 1 }).toString(),
        outcome: null,
        outcomeReason: null,
        sendId: null,
        startedAt: minutes(4).toString(),
        endedAt: null,
      });
      expect(byId.get(requireValue(ids[1]))).toMatchObject({
        versionNumber: 1,
        state: "ended",
        phase: null,
        dueAt: null,
        outcome: "skipped",
        outcomeReason: "consent-withdrawn",
        endedAt: minutes(1).add({ minutes: 30 }).toString(),
      });
    });

    test("pages without gaps or duplicates while newer runs start", async () => {
      const { campaignId, versionIds } = await automation();
      const ids: AutomationRunId[] = [];
      for (const index of [0, 1, 2, 3, 4]) {
        ids.push(
          await seedRun({
            campaignId,
            versionId: versionIds[0],
            customer: `page-${index}`,
            step: "s1",
            startedAt: minutes(index < 3 ? 0 : index),
            state: { status: "ended", outcome: "sent" },
          })
        );
      }

      const first = await run((log) => log.listRuns({ campaignId, limit: 2 }));
      await seedRun({
        campaignId,
        versionId: versionIds[0],
        customer: "page-late",
        step: "s1",
        startedAt: minutes(60),
        state: { status: "ended", outcome: "sent" },
      });
      const pages = [first];
      let page = first;
      while (page.nextCursor !== null) {
        const cursor = page.nextCursor;
        page = await run((log) =>
          log.listRuns({ campaignId, limit: 2, cursor })
        );
        pages.push(page);
      }

      const tied = ids.slice(0, 3).sort().reverse();
      expect(pages.map((page) => page.runs.length)).toEqual([2, 2, 1]);
      expect(
        pages.flatMap((page) => page.runs.map(({ runId }) => runId))
      ).toEqual([requireValue(ids[4]), requireValue(ids[3]), ...tied]);
    });

    test("rejects a cursor it didn't issue", async () => {
      const { campaignId } = seeded;
      for (const cursor of [
        "not a cursor!",
        Buffer.from("{}").toString("base64url"),
        Buffer.from('{"startedAt":"yesterday","runId":"x"}').toString(
          "base64url"
        ),
      ]) {
        const error = await failure((log) =>
          log.listRuns({ campaignId, cursor })
        );
        expect(error._tag).toBe("AutomationPageCursorInvalid");
      }
    });

    test("refuses an unknown campaign, a one-off campaign and an unknown version", async () => {
      const { campaignId: oneOffId } = await seedCampaignSend(db, {
        purpose: "marketing",
        status: "sent",
        recipients: [],
      });
      oneOffIds.push(oneOffId);
      const unknownId = campaignIdSchema.make(crypto.randomUUID());

      for (const operation of ["listRuns", "getRunStats"] as const) {
        expect(
          (await failure((log) => log[operation]({ campaignId: unknownId })))
            ._tag
        ).toBe("CampaignNotFound");
        expect(
          (await failure((log) => log[operation]({ campaignId: oneOffId })))
            ._tag
        ).toBe("CampaignDeliveryMismatch");
        expect(
          (
            await failure((log) =>
              log[operation]({
                campaignId: seeded.campaignId,
                versionNumber: 9,
              })
            )
          )._tag
        ).toBe("AutomationVersionNotFound");
      }
      expect(
        (
          await failure((log) =>
            log.getRun({
              runId: automationRunIdSchema.make(crypto.randomUUID()),
            })
          )
        )._tag
      ).toBe("AutomationRunNotFound");
    });

    test("reads a timeline in sequence, unreadable entries as generic ones", async () => {
      const runId = requireValue(seeded.ids[4]);
      const at = (minute: number) => minutes(4).add({ minutes: minute });
      const dueAt = minutes(4).add({ hours: 1 }).toString();
      await Effect.runPromise(
        Effect.flatMap(WorkspaceDatabase, ({ transaction }) =>
          transaction(
            Effect.gen(function* () {
              // A newer build may record a kind this one doesn't know.
              yield* db.execute(
                sql.raw(
                  `alter table email_campaign_automation_run_events drop constraint ${kindCheck}`
                )
              );
              // Write the wire values directly so malformed details reach the reader.
              yield* db.execute(sql`
                insert into email_campaign_automation_run_events
                  (run_id, sequence, kind, step_id, at, detail)
                values
                  (${runId}, 4, 'rerouted', 's2', ${at(3).toString()}, '{"toStepId":"s3"}'::jsonb),
                  (${runId}, 2, 'condition-passed', 's1', ${at(1).toString()}, default),
                  (${runId}, 1, 'started', null, ${at(0).toString()}, default),
                  (${runId}, 3, 'waiting', 's2', ${at(2).toString()}, ${JSON.stringify({ dueAt })}::jsonb),
                  (${runId}, 5, 'waiting', 's2', ${at(4).toString()}, '{"dueAt":5}'::jsonb),
                  (${runId}, 6, 'woke', 's2', ${at(5).toString()}, '"oops"'::jsonb)
              `);
              yield* db.execute(
                sql.raw(
                  `alter table email_campaign_automation_run_events add constraint ${kindCheck} ${kindCheckDefinition} not valid`
                )
              );
            })
          )
        ).pipe(Effect.provide(layer))
      );

      const detail = await run((log) => log.getRun({ runId }));

      expect(detail).toMatchObject({ runId, state: "active", stepId: "s2" });
      expect(detail.timeline).toEqual([
        {
          sequence: 1,
          kind: "started",
          stepId: null,
          at: at(0).toString(),
          detail: {},
        },
        {
          sequence: 2,
          kind: "condition-passed",
          stepId: stepId("s1"),
          at: at(1).toString(),
          detail: {},
        },
        {
          sequence: 3,
          kind: "waiting",
          stepId: stepId("s2"),
          at: at(2).toString(),
          detail: { dueAt },
        },
        {
          sequence: 4,
          kind: "rerouted",
          stepId: stepId("s2"),
          at: at(3).toString(),
          detail: { toStepId: "s3" },
        },
        {
          sequence: 5,
          kind: "waiting",
          stepId: stepId("s2"),
          at: at(4).toString(),
          detail: { dueAt: 5 },
        },
        {
          sequence: 6,
          kind: "woke",
          stepId: stepId("s2"),
          at: at(5).toString(),
          detail: {},
        },
      ]);
    });

    test("counts runs by state, outcome and step, every key present", async () => {
      const { campaignId } = seeded;
      const zeroOutcomes = {
        sent: 0,
        unconfirmed: 0,
        "condition-failed": 0,
        skipped: 0,
        failed: 0,
        withdrawn: 0,
        archived: 0,
      };

      expect(await run((log) => log.getRunStats({ campaignId }))).toEqual({
        campaignId,
        versionNumber: null,
        byState: { active: 2, sending: 0, ended: 5 },
        byOutcome: {
          ...zeroOutcomes,
          sent: 2,
          "condition-failed": 1,
          skipped: 1,
          failed: 1,
        },
        bySteps: [
          {
            stepId: stepId("s1"),
            byState: { active: 1, sending: 0, ended: 2 },
            byOutcome: { ...zeroOutcomes, sent: 1, "condition-failed": 1 },
          },
          {
            stepId: stepId("s2"),
            byState: { active: 1, sending: 0, ended: 3 },
            byOutcome: { ...zeroOutcomes, sent: 1, skipped: 1, failed: 1 },
          },
        ],
        bySkipReason: { ...zeroSkipReasons, "consent-withdrawn": 1 },
      });
      expect(
        await run((log) => log.getRunStats({ campaignId, versionNumber: 1 }))
      ).toEqual({
        campaignId,
        versionNumber: 1,
        byState: { active: 1, sending: 0, ended: 2 },
        byOutcome: { ...zeroOutcomes, sent: 1, skipped: 1 },
        bySteps: [
          {
            stepId: stepId("s1"),
            byState: { active: 1, sending: 0, ended: 1 },
            byOutcome: { ...zeroOutcomes, sent: 1 },
          },
          {
            stepId: stepId("s2"),
            byState: { active: 0, sending: 0, ended: 1 },
            byOutcome: { ...zeroOutcomes, skipped: 1 },
          },
        ],
        bySkipReason: { ...zeroSkipReasons, "consent-withdrawn": 1 },
      });
    });

    test("reads each run's customer contact live, once per request, and stores none", async () => {
      const { campaignId, versionIds } = await automation();
      const anaEmail = testEmailAddress(`automation-run-log-${suite}-ana`);
      const anaLastName = `Contact${suite}`;
      const runIds = new Map<string, AutomationRunId>();
      for (const [index, customer] of [
        "ana",
        "bob",
        "bob",
        "ghost",
      ].entries()) {
        runIds.set(
          `${customer}-${index}`,
          await seedRun({
            campaignId,
            versionId: versionIds[0],
            customer,
            step: "s1",
            startedAt: minutes(index),
            state: { status: "ended", outcome: "sent" },
          })
        );
      }
      const reads: (readonly DotyposCustomerId[])[] = [];
      let anaFirstName = "Ana";
      const dotypos = DotyposServiceMock({
        getCustomersByIds: (ids) => {
          reads.push(ids);
          return makeInMemoryDotypos({
            customers: [
              profile(customerId("ana"), {
                firstName: anaFirstName,
                lastName: anaLastName,
                email: ` ${anaEmail} `,
              }),
              profile(customerId("bob"), { companyName: "Bob Test s.r.o." }),
            ],
          }).service.getCustomersByIds(ids);
        },
      });
      const contactsOf = (page: {
        readonly runs: readonly AutomationRunSummaryWithLifecycle[];
      }) =>
        page.runs.map(
          ({
            customerId,
            customerName,
            customerEmail,
            customerProfileStatus,
            customerLifecycle,
          }) => ({
            customerId,
            customerName,
            customerEmail,
            customerProfileStatus,
            customerLifecycle,
          })
        );
      const ana = {
        customerId: customerId("ana"),
        customerName: `Ana ${anaLastName}`,
        customerEmail: anaEmail,
        customerProfileStatus: "found",
        customerLifecycle: "active",
      };
      const bob = {
        customerId: customerId("bob"),
        customerName: "Bob Test s.r.o.",
        customerEmail: null,
        customerProfileStatus: "found",
        customerLifecycle: "active",
      };
      const ghost = {
        customerId: customerId("ghost"),
        customerName: null,
        customerEmail: null,
        customerProfileStatus: "not-found",
        customerLifecycle: null,
      };

      // One service instance: each operation reads Dotypos afresh.
      const [first, second, detail] = await run(
        (log) =>
          Effect.gen(function* () {
            const first = yield* log.listRuns({ campaignId });
            yield* Effect.sync(() => {
              anaFirstName = "Anna";
            });
            const second = yield* log.listRuns({ campaignId });
            const detail = yield* log.getRun({
              runId: requireValue(runIds.get("ana-0")),
            });
            return [first, second, detail] as const;
          }),
        dotypos
      );
      const renamed = { ...ana, customerName: `Anna ${anaLastName}` };
      const everyCustomer = [
        customerId("ana"),
        customerId("bob"),
        customerId("ghost"),
      ].sort();

      expect(contactsOf(first)).toEqual([ghost, bob, bob, ana]);
      expect(contactsOf(second)).toEqual([ghost, bob, bob, renamed]);
      expect(detail).toMatchObject(renamed);
      expect(reads.map((ids) => [...new Set(ids)].sort())).toEqual([
        everyCustomer,
        everyCustomer,
        [customerId("ana")],
      ]);

      const { rows: tables } = await pool.query<{ table_name: unknown }>(
        "select table_name from information_schema.tables where table_schema = 'public' and table_type = 'BASE TABLE'"
      );
      const readTableName = Schema.decodeUnknownSync(Schema.String);
      const readCount = Schema.decodeUnknownSync(Schema.Int);
      for (const row of tables) {
        const table_name = readTableName(row.table_name);
        const { rows: counts } = await pool.query<{ rows: unknown }>(
          `select count(*)::int as rows from "${table_name}" as t where t::text ilike $1 or t::text ilike $2`,
          [`%${anaEmail}%`, `%${anaLastName}%`]
        );
        const rows = readCount(
          requireValue(counts[0], "table match count").rows
        );
        expect({ table_name, rows }).toEqual({ table_name, rows: 0 });
      }
    });

    test("lists runs without contacts when Dotypos can't be read", async () => {
      const { campaignId } = seeded;
      const unavailable = DotyposServiceMock({
        getCustomersByIds: (ids) =>
          Effect.fail(
            new DotyposUnavailable({
              operation: "getCustomersByIds",
              reason: "server",
              httpStatus: 503,
            })
          ).pipe(
            Effect.flatMap((records) =>
              makeInMemoryDotypos({
                customers: records,
              }).service.getCustomersByIds(ids)
            )
          ),
      });

      const page = await run(
        (log) => log.listRuns({ campaignId }),
        unavailable
      );
      const detail = await run(
        (log) => log.getRun({ runId: requireValue(seeded.ids[0]) }),
        unavailable
      );

      expect(page.runs).toHaveLength(seeded.ids.length);
      for (const summary of [...page.runs, detail]) {
        expect(summary).toMatchObject({
          customerName: null,
          customerEmail: null,
          customerProfileStatus: "unavailable",
          customerLifecycle: null,
        });
      }
    });

    test("narrows runs by skip reason, intersected with the outcome, and counts each reason", async () => {
      const { campaignId, versionIds } = await automation();
      const ended = [
        { step: "s1", outcome: "skipped", reason: "missing-email" },
        { step: "s2", outcome: "skipped", reason: "missing-email" },
        { step: "s2", outcome: "skipped", reason: "consent-withdrawn" },
        // A reason only counts beside the skipped outcome.
        { step: "s2", outcome: "failed", reason: "missing-email" },
        { step: "s1", outcome: "sent" },
      ] as const;
      const ids: AutomationRunId[] = [];
      for (const [index, state] of ended.entries()) {
        ids.push(
          await seedRun({
            campaignId,
            versionId: versionIds[index % 2 === 0 ? 0 : 1],
            customer: `skip-${index}`,
            step: state.step,
            startedAt: minutes(index),
            state: { status: "ended", ...state },
          })
        );
      }
      const [s0, s1, s2] = ids;
      const listed = (filters: Omit<AutomationRunListInput, "campaignId">) =>
        run((log) => log.listRuns({ campaignId, ...filters })).then((page) =>
          page.runs.map(({ runId }) => runId)
        );

      expect(await listed({ skipReason: "missing-email" })).toEqual([
        requireValue(s1),
        requireValue(s0),
      ]);
      expect(
        await listed({ skipReason: "missing-email", outcome: "skipped" })
      ).toEqual([requireValue(s1), requireValue(s0)]);
      expect(
        await listed({ skipReason: "missing-email", outcome: "failed" })
      ).toEqual([]);
      expect(
        await listed({ skipReason: "consent-withdrawn", stepId: "s2" })
      ).toEqual([requireValue(s2)]);
      expect(
        await listed({ skipReason: "missing-email", versionNumber: 1 })
      ).toEqual([requireValue(s0)]);
      expect(await listed({ skipReason: "invalid-email" })).toEqual([]);

      const stats = await run((log) => log.getRunStats({ campaignId }));
      expect(stats.bySkipReason).toEqual({
        ...zeroSkipReasons,
        "missing-email": 2,
        "consent-withdrawn": 1,
      });
      expect(stats.byOutcome).toMatchObject({ skipped: 3, failed: 1, sent: 1 });
      expect(
        stats.bySteps.map(({ stepId, byOutcome }) => ({
          stepId,
          skipped: byOutcome.skipped,
        }))
      ).toEqual([
        { stepId: stepId("s1"), skipped: 1 },
        { stepId: stepId("s2"), skipped: 2 },
      ]);
      expect(
        (await run((log) => log.getRunStats({ campaignId, versionNumber: 2 })))
          .bySkipReason
      ).toEqual({ ...zeroSkipReasons, "missing-email": 1 });
    });

    describe("looks a customer up by what staff typed", () => {
      /** The lookup with the real Dotypos client, and all that leaves it. */
      const lookUp = async (typed: string) => {
        const requests: string[] = [];
        const telemetry: string[] = [];
        const spans: Tracer.NativeSpan[] = [];
        const refuse = async (input: RequestInfo | URL, init?: RequestInit) => {
          const request = new Request(input, init);
          requests.push(
            decodeURIComponent(request.url.replaceAll("+", " ")),
            await request.text()
          );
          return request.url.includes("/signin/token")
            ? Response.json({ accessToken: "synthetic" })
            : Response.json({}, { status: 400 });
        };
        const exit = await Effect.runPromiseExit(
          Effect.flatMap(AutomationRunLog, (log) =>
            log.listRuns({
              campaignId: seeded.campaignId,
              customerId: DotyposCustomerIdSchema.make(typed),
              limit: 1,
            })
          ).pipe(
            Effect.tapCause((cause) => Effect.logError("Lookup failed", cause)),
            Effect.provide(AutomationRunLog.Default),
            Effect.provide(layer),
            Effect.provide(DotyposService.Live),
            Effect.provide(dotyposConfig),
            Effect.provideService(
              FetchHttpClient.Fetch,
              Object.assign(refuse, { preconnect: globalThis.fetch.preconnect })
            ),
            Effect.withTracer(
              Tracer.make({
                span: (options) => {
                  const span = new Tracer.NativeSpan(options);
                  spans.push(span);
                  return span;
                },
              })
            ),
            Effect.provideService(References.MinimumLogLevel, "All"),
            Effect.provide(
              Logger.layer([
                Logger.make((options) => {
                  telemetry.push(
                    Logger.formatJson.log(censorLoggerOptions(options))
                  );
                }),
              ])
            )
          )
        );
        for (const span of spans) {
          telemetry.push(
            span.name,
            JSON.stringify([...span.attributes, ...span.events])
          );
        }
        return { exit, requests, telemetry };
      };

      const dotyposConfig = makeDotyposRuntimeConfigLayer({
        clientId: "synthetic",
        clientSecret: "synthetic",
        refreshToken: "synthetic",
        cloudId: "synthetic",
        branchId: "synthetic",
        employeeId: "synthetic",
        apiUrl: "https://dotypos.test/v2",
        apiTimeout: 1000,
        reservationTableIds: [],
      });

      const typedTexts = [
        ["a phone number", "+420 777 123 456"],
        ["a phone number in digits", "777123456"],
        ["an email address", testEmailAddress("run-log-lookup")],
        ["a name", "Synthetic Person"],
      ] as const;

      test.each(typedTexts)(
        "%s matches no run and leaves no trace",
        async (_kind, typed) => {
          const { exit, requests, telemetry } = await lookUp(typed);

          expect(exit).toMatchObject({ value: { runs: [], nextCursor: null } });
          expect(requests).toEqual([]);
          expect(telemetry.join("\n")).toContain("AutomationRunLog.listRuns");
          expect(telemetry.join("\n")).not.toContain(typed);
        }
      );

      test.each(typedTexts)(
        "%s leaves no trace when the lookup fails",
        async (_kind, typed) => {
          // Postgres refuses a NUL character in any text.
          const { exit, requests, telemetry } = await lookUp(`${typed}\u0000`);

          expect(Exit.isFailure(exit)).toBe(true);
          expect(requests).toEqual([]);
          expect(telemetry.join("\n")).not.toContain(typed);
        }
      );

      test("only a run's own customer ID goes to Dotypos, and its run shows without it", async () => {
        const typed = customerId("r3");
        const { exit, requests } = await lookUp(typed);

        expect(exit).toMatchObject({
          value: { runs: [{ customerId: typed }] },
        });
        expect(requests.join("\n")).toContain(typed);
      });
    });
  }
);

import "@/shared/testing/workspace-test-env";

import {
  afterAll,
  afterEach,
  beforeEach,
  describe,
  expect,
  test,
} from "bun:test";
import { inspect } from "node:util";
import { PostHogProjectId } from "@deskohub/analytics-posthog/identifiers";
import { getPostHogPersonDeletionWorstCase } from "@deskohub/analytics-posthog/persons";
import { analyticsPersonAnonymisations } from "@deskohub/workspace-backend/db/schema";
import { CustomerAccountRepository } from "@deskohub/workspace-backend/features/account/backend/customer-account.repository";
import { PersonAnonymisationRequests } from "@deskohub/workspace-backend/features/account/backend/person-anonymisation-requests.repository";
import {
  PersonAnonymisationWorker,
  personAnonymisationAttemptBudget,
} from "@deskohub/workspace-backend/features/account/backend/person-anonymisation-worker";
import { WorkspaceFeatureFlagSourcesLoader } from "@deskohub/workspace-backend/features/feature-flags/backend/workspace-feature-flag.service";
import type { AnalyticsConsentDecision } from "@deskohub/workspace-backend/features/legal/analytics-consent-decision";
import { AnalyticsConsentLedger } from "@deskohub/workspace-backend/features/legal/backend/analytics-consent-ledger";
import {
  getPostHogPersonDeletionAttemptTimeout,
  PostHogPersonPrivacyConfig,
} from "@deskohub/workspace-backend/shared/backend/config/posthog-person-privacy.config";
import { PreviewExternalProviders } from "@deskohub/workspace-backend/shared/preview-external-providers";
import { WorkerPersonAnonymisationLive } from "@deskohub/workspace-backend/workers/person-anonymisation-live";
import type { CustomerAccountId } from "@deskohub/workspace-domain/features/account/customer-account";
import {
  Cause,
  ConfigProvider,
  Duration,
  Effect,
  Exit,
  Layer,
  Logger,
  Option,
  Redacted,
} from "effect";
import { HttpClient, HttpClientResponse } from "effect/http";
import { stubFetch } from "@/shared/testing/fetch-stub.test-utils";
import { workspaceFixtures } from "@/shared/testing/workspace-fixtures.test-utils";
import {
  createWorkspacePostgresSuiteDatabase,
  requireTestDatabase,
} from "@/shared/testing/workspace-postgres-test-database.test-utils";

// The worker takes every due request, so it needs a database of its own.
const suiteDatabase = await createWorkspacePostgresSuiteDatabase(
  "person_anonymisation"
);
const database = () => requireTestDatabase(suiteDatabase);
const personKey = "synthetic-person-privacy-key";

/** The PostHog requests' distinct ids, in the order they arrived. */
const sentTo: string[] = [];
/** How PostHog answers the next requests; then it deletes every person. */
let answers: (() => Promise<Response> | Response)[] = [];

const found = (persons: 0 | 1) => () =>
  Response.json(
    {
      persons_found: persons,
      persons_deleted: persons,
      persons_queued_for_deletion: 0,
      events_queued_for_deletion: false,
      recordings_queued_for_deletion: false,
    },
    { status: 202 }
  );
const status = (code: number) => () => Response.json({}, { status: code });

const answer = async (body: string) => {
  const { distinct_ids, delete_events, delete_recordings } = JSON.parse(body);
  expect({ delete_events, delete_recordings }).toEqual({
    delete_events: false,
    delete_recordings: false,
  });
  sentTo.push(...distinct_ids);
  return await (answers.shift() ?? found(1))();
};

const postHog = HttpClient.make((outgoing) =>
  Effect.promise(() =>
    answer(
      outgoing.body._tag === "Uint8Array"
        ? new TextDecoder().decode(outgoing.body.body)
        : "{}"
    )
  ).pipe(Effect.map((reply) => HttpClientResponse.fromWeb(outgoing, reply)))
);

const ledgerLayer = () =>
  AnalyticsConsentLedger.Default.pipe(
    Layer.provide(database().layer),
    Layer.provide(
      Layer.succeed(WorkspaceFeatureFlagSourcesLoader, () =>
        Promise.resolve({
          globalValues: () => Promise.resolve(undefined),
          globalValue: () => Promise.resolve(false),
          constancy: () => Promise.resolve({ kind: "constant", value: false }),
          liveConstantValue: () => Effect.succeed(Option.some(false)),
          makeRequestFlags: () => ({
            evaluate: () => Effect.die("The flag is constant."),
            isEnabled: () => Effect.die("The flag is constant."),
          }),
        })
      )
    )
  );

/** Everything the runs logged, failures included. */
const logged: string[] = [];
const recordLogs = Logger.layer([
  Logger.make(({ message, cause }) => {
    logged.push(inspect([message, Cause.pretty(cause)], { depth: 10 }));
  }),
]);

const workerLayer = (keyConfigured: boolean) =>
  PersonAnonymisationWorker.Default.pipe(
    Layer.provide(
      Layer.mergeAll(
        PersonAnonymisationRequests.Default.pipe(
          Layer.provide(database().layer)
        ),
        ledgerLayer(),
        Layer.succeed(HttpClient.HttpClient, postHog),
        Layer.succeed(PostHogPersonPrivacyConfig, {
          persons: keyConfigured
            ? Option.some({
                apiKey: Redacted.make(personKey),
                host: new URL("https://posthog.invalid"),
                projectId: PostHogProjectId.make("1044"),
                attemptTimeout: Duration.seconds(5),
              })
            : Option.none(),
        })
      )
    )
  );

const runWorker = ({ limit = 25, keyConfigured = true } = {}) =>
  Effect.runPromiseExit(
    Effect.flatMap(PersonAnonymisationWorker, (worker) =>
      worker.run({ limit })
    ).pipe(
      Effect.tapCause((cause) => Effect.logError("run failed", cause)),
      Effect.provide(workerLayer(keyConfigured)),
      Effect.provide(recordLogs)
    )
  );
const ran = async (options?: Parameters<typeof runWorker>[0]) =>
  Exit.getSuccess(await runWorker(options)).pipe(Option.getOrThrow);

const newAccount = () =>
  Effect.runPromise(
    workspaceFixtures(database().db).account("person-anonymisation")
  ).then(({ accountId }) => accountId);

const deleteAccount = (accountId: CustomerAccountId) =>
  Effect.runPromiseExit(
    Effect.flatMap(CustomerAccountRepository, (accounts) =>
      accounts.tombstone(accountId, Temporal.Now.instant())
    ).pipe(
      Effect.provide(
        CustomerAccountRepository.Default.pipe(Layer.provide(database().layer))
      )
    )
  );

const decide = (
  accountId: CustomerAccountId,
  decision: AnalyticsConsentDecision,
  source: "banner" | "preference" = "preference"
) =>
  Effect.runPromiseExit(
    Effect.flatMap(AnalyticsConsentLedger, (ledger) =>
      ledger.record({ accountId, decision, locale: "en-US", source })
    ).pipe(Effect.provide(ledgerLayer()))
  );

const requestsWaiting = () =>
  Effect.runPromise(database().db.select().from(analyticsPersonAnonymisations));
const makeAllDue = () =>
  database().pool.query(
    "update analytics_person_anonymisations set next_attempt_at = now() - interval '1 second'"
  );
const personOf = (accountId: CustomerAccountId) =>
  `workspace-account:${accountId}`;

/** Makes `timing` on `table` fail while `during` runs. */
const whileFailing = async <A>(
  table: string,
  timing: "before delete" | "at commit",
  during: () => Promise<A>
) => {
  const { pool } = database();
  await pool.query(
    `create function refuse_write() returns trigger language plpgsql as
     $$ begin raise exception 'synthetic failure'; end $$`
  );
  await pool.query(
    timing === "at commit"
      ? `create constraint trigger refuse_write after insert or update on ${table}
         deferrable initially deferred for each row execute function refuse_write()`
      : `create trigger refuse_write before delete on ${table}
         for each row execute function refuse_write()`
  );
  try {
    return await during();
  } finally {
    await pool.query(`drop trigger refuse_write on ${table}`);
    await pool.query("drop function refuse_write()");
  }
};

beforeEach(async () => {
  sentTo.length = 0;
  answers = [];
  logged.length = 0;
  await suiteDatabase?.pool.query(
    "truncate table analytics_person_anonymisations"
  );
});

afterEach(() => {
  const output = logged.join("\n");
  expect(output).not.toContain("workspace-account:");
  expect(output).not.toContain(personKey);
  for (const person of sentTo) {
    expect(output).not.toContain(person.replace("workspace-account:", ""));
  }
});

afterAll(() => suiteDatabase?.close());

test("one attempt fits its budget when every production request times out", () => {
  expect(
    Duration.toMillis(
      getPostHogPersonDeletionWorstCase(
        getPostHogPersonDeletionAttemptTimeout("production")
      )
    )
  ).toBeLessThan(Duration.toMillis(personAnonymisationAttemptBudget));
});

describe.skipIf(!suiteDatabase)("recording the request", () => {
  test.each([
    ["an account deletion", deleteAccount],
    ["an opt-out", (id: CustomerAccountId) => decide(id, "withdraw")],
  ] as const)("commits with %s", async (_, act) => {
    const accountId = await newAccount();
    expect(Exit.isSuccess(await act(accountId))).toBe(true);

    expect(await requestsWaiting()).toMatchObject([
      { accountId, attemptCount: 0 },
    ]);
    expect(sentTo).toEqual([]);
  });

  test.each([
    ["an account deletion", "customer_accounts", deleteAccount],
    [
      "an opt-out",
      "account_analytics_consent_decisions",
      (id: CustomerAccountId) => decide(id, "withdraw"),
    ],
  ] as const)("rolls back with %s", async (_, table, act) => {
    const accountId = await newAccount();
    const outcome = await whileFailing(table, "at commit", () =>
      act(accountId)
    );

    expect(Exit.isFailure(outcome)).toBe(true);
    expect(await requestsWaiting()).toEqual([]);
  });

  test("leaves a grant and a dismissed banner alone", async () => {
    await decide(await newAccount(), "grant");
    await decide(await newAccount(), "withdraw", "banner");

    expect(await requestsWaiting()).toEqual([]);
  });

  test("keeps one request per account, due at once again", async () => {
    const accountId = await newAccount();
    await decide(accountId, "withdraw");
    const [first] = await requestsWaiting();
    answers = [status(500)];
    await ran();
    await deleteAccount(accountId);

    const requests = await requestsWaiting();
    expect(requests).toMatchObject([{ accountId, attemptCount: 0 }]);
    expect(requests[0]?.requestId).not.toBe(first?.requestId);
    expect(await ran()).toMatchObject({ deleted: 1, waiting: 0 });
  });
});

describe.skipIf(!suiteDatabase)("carrying out the request", () => {
  test("deletes each person once and forgets the accounts", async () => {
    const deleted = await newAccount();
    const withdrawn = await newAccount();
    await deleteAccount(deleted);
    await decide(withdrawn, "withdraw");

    expect(await ran()).toEqual({
      outcome: "ran",
      deleted: 2,
      absent: 0,
      kept: 0,
      failed: 0,
      waiting: 0,
    });
    expect(sentTo.toSorted()).toEqual(
      [personOf(deleted), personOf(withdrawn)].toSorted()
    );
    expect(await requestsWaiting()).toEqual([]);

    expect(await ran()).toMatchObject({ deleted: 0, waiting: 0 });
    expect(sentTo).toHaveLength(2);
  });

  test("settles a request whose person the website already deleted", async () => {
    await deleteAccount(await newAccount());
    answers = [found(0)];

    expect(await ran()).toMatchObject({ absent: 1, failed: 0, waiting: 0 });
  });

  test("deletes a deleted account's person whatever it last consented to", async () => {
    const accountId = await newAccount();
    await decide(accountId, "grant");
    await deleteAccount(accountId);

    expect(await ran()).toMatchObject({ deleted: 1 });
  });

  test("repeats a deletion PostHog failed, but not before its wait is over", async () => {
    const accountId = await newAccount();
    await deleteAccount(accountId);
    answers = [status(500)];

    expect(await ran()).toMatchObject({ deleted: 0, failed: 1, waiting: 1 });
    expect(await ran()).toMatchObject({ failed: 0, waiting: 1 });
    expect(sentTo).toHaveLength(1);

    await makeAllDue();
    expect(await ran()).toMatchObject({ deleted: 1, waiting: 0 });
    expect(sentTo).toEqual([personOf(accountId), personOf(accountId)]);
  });

  test("goes on to other accounts after one PostHog fails", async () => {
    await deleteAccount(await newAccount());
    await deleteAccount(await newAccount());
    answers = [status(500)];

    expect(await ran()).toMatchObject({ deleted: 1, failed: 1, waiting: 1 });
  });

  test("stops the run when PostHog refuses the key", async () => {
    await deleteAccount(await newAccount());
    await deleteAccount(await newAccount());
    answers = [status(403)];

    expect(await ran()).toMatchObject({
      failed: 1,
      waiting: 2,
      stoppedBy: "unauthorized",
    });
    expect(sentTo).toHaveLength(1);
  });

  test("repeats a deletion it could not settle, and names no account in the failure", async () => {
    const accountId = await newAccount();
    await deleteAccount(accountId);

    const outcome = await whileFailing(
      "analytics_person_anonymisations",
      "before delete",
      () => runWorker()
    );
    expect(Exit.isFailure(outcome)).toBe(true);
    expect(inspect(outcome, { depth: 10 })).not.toContain(accountId);
    expect(logged.join("\n")).toContain(
      "PersonAnonymisationRequestsUnavailable"
    );

    await makeAllDue();
    answers = [found(0)];
    expect(await ran()).toMatchObject({ absent: 1, waiting: 0 });
  });

  test("takes no more than its limit, and overlapping runs share the work", async () => {
    const accounts = [];
    for (let index = 0; index < 4; index += 1) {
      const accountId = await newAccount();
      await deleteAccount(accountId);
      accounts.push(personOf(accountId));
    }
    await Promise.all([ran({ limit: 1 }), ran({ limit: 1 })]);
    expect(sentTo).toHaveLength(2);

    await Promise.all([ran(), ran()]);
    expect(sentTo.toSorted()).toEqual(accounts.toSorted());
    expect(await requestsWaiting()).toEqual([]);
  });

  test("waits, unattempted, while no key is configured", async () => {
    await deleteAccount(await newAccount());

    expect(await ran({ keyConfigured: false })).toEqual({
      outcome: "not-configured",
      waiting: 1,
    });
    expect(await requestsWaiting()).toMatchObject([{ attemptCount: 0 }]);
    expect(await ran()).toMatchObject({ deleted: 1, waiting: 0 });
  });
});

describe.skipIf(!suiteDatabase)("an account that consents again", () => {
  test("keeps its person, and its request is settled", async () => {
    const accountId = await newAccount();
    await decide(accountId, "withdraw");
    await decide(accountId, "grant");

    expect(await ran()).toMatchObject({ kept: 1, deleted: 0, waiting: 0 });
    expect(sentTo).toEqual([]);
  });

  test("keeps the person it gained after a failed attempt", async () => {
    const accountId = await newAccount();
    await decide(accountId, "withdraw");
    answers = [status(500)];
    await ran();
    await decide(accountId, "grant");
    await makeAllDue();

    expect(await ran()).toMatchObject({ kept: 1, waiting: 0 });
    expect(sentTo).toHaveLength(1);
  });

  test("keeps the person it gained while PostHog limited the rate", async () => {
    const accountId = await newAccount();
    await decide(accountId, "withdraw");
    answers = [
      async () => {
        await decide(accountId, "grant");
        return status(429)();
      },
    ];

    expect(await ran()).toMatchObject({ kept: 1, deleted: 0, waiting: 0 });
    expect(sentTo).toHaveLength(1);
  });

  test("still loses the person when it withdraws once more during the deletion", async () => {
    const accountId = await newAccount();
    await decide(accountId, "withdraw");
    answers = [
      async () => {
        await decide(accountId, "grant");
        await decide(accountId, "withdraw");
        return found(1)();
      },
    ];

    // The later request outlives the earlier one's completion.
    expect(await ran()).toMatchObject({ deleted: 2, waiting: 0 });
    expect(sentTo).toEqual([personOf(accountId), personOf(accountId)]);
  });
});

describe.skipIf(!suiteDatabase)("the deployed worker", () => {
  const outgoing = stubFetch(async (input, init) => {
    const request = new Request(input, init);
    expect(new URL(request.url).host).toBe("posthog.invalid");
    return answer(await request.text());
  });
  afterAll(() => outgoing.mockRestore());

  /** The marker of an installed preview whose binding is unusable. */
  const installedPreview: Layer.Layer<never> = Reflect.apply(
    Layer.succeed,
    undefined,
    [PreviewExternalProviders, {}]
  );

  const runDeployed = (
    environment: Record<string, string>,
    host: Layer.Layer<never> = Layer.empty
  ) =>
    Effect.runPromise(
      Effect.flatMap(PersonAnonymisationWorker, (worker) =>
        worker.run({ limit: 25 })
      ).pipe(
        Effect.provide(WorkerPersonAnonymisationLive),
        Effect.provide(host),
        Effect.provide(
          ConfigProvider.layer(
            ConfigProvider.fromEnvRecord({
              DATABASE_URL: database().pool.options.connectionString ?? "",
              POSTHOG_API_HOST: "https://posthog.invalid",
              POSTHOG_PROJECT_ID: "1044",
              POSTHOG_PERSON_PRIVACY_API_KEY: personKey,
              ...environment,
            })
          )
        ),
        Effect.provide(recordLogs)
      )
    );

  test("deletes persons in production", async () => {
    const accountId = await newAccount();
    await deleteAccount(accountId);

    expect(
      await runDeployed({ WORKSPACE_DEPLOYMENT_STAGE: "production" })
    ).toMatchObject({ outcome: "ran", deleted: 1, waiting: 0 });
    expect(sentTo).toEqual([personOf(accountId)]);
  });

  test.each([
    ["a preview", { WORKSPACE_DEPLOYMENT_STAGE: "preview" }, Layer.empty],
    ["a development host", { VERCEL_ENV: "development" }, Layer.empty],
    ["a host that names no stage", {}, Layer.empty],
    [
      "an installed preview that claims to be production",
      { WORKSPACE_DEPLOYMENT_STAGE: "production" },
      installedPreview,
    ],
  ] as const)(
    "never reaches PostHog from %s, even with a key",
    async (_, environment, host) => {
      await deleteAccount(await newAccount());

      expect(await runDeployed(environment, host)).toEqual({
        outcome: "not-configured",
        waiting: 1,
      });
      expect(sentTo).toEqual([]);
    }
  );
});

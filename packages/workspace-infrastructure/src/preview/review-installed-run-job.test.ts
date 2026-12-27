import { expect, test } from "bun:test";
import * as Redacted from "effect/Redacted";

const { confirmedAfterInventory } = await import(
  new URL("./installed-preview.test-utils.mjs", import.meta.url).href
);
const { installedPublication } = await import(
  new URL("./installed-publication.test-utils.mjs", import.meta.url).href
);
const { publishedFlows } = await import(
  new URL("./plan-preview-e2e.test-utils.mjs", import.meta.url).href
);
const { connectionsFor } = await import(
  new URL("./verify-preview-migration.test-utils.mjs", import.meta.url).href
);
const { activeRun } = await import(
  new URL("./verify-preview-e2e-run.test-utils.mjs", import.meta.url).href
);
const {
  assertViewerOnlyRecordReads,
  expectCleanRefusal,
  expectCleanVerified,
  expectZeroIo,
  installedRunHost,
  omitKey,
} = await import(
  new URL("./review-installed-run-job.test-utils.mjs", import.meta.url).href
);

const timeout = 240_000;

test(
  "verifies the installed run before and after the Exercise job with read-only evidence and synchronous snapshots",
  async () => {
    const { publish, sandbox } = installedPublication();
    const published = await publish(1);
    const work = await activeRun(await publishedFlows(published));
    const host = installedRunHost(work);
    const sandboxWritesBefore = sandbox.writes.length;

    const initialJob = host.buildJob();
    expect(Object.hasOwn(initialJob.env, "PR_NUMBER")).toBe(false);
    expect(Object.hasOwn(initialJob.env, "HEAD_SHA")).toBe(false);

    // Before and after the Exercise test job both verify independently.
    for (const phase of ["before", "after"]) {
      host.resetCalls();
      const recordStart = published.record.calls.length;
      const result = await host.run();
      expectCleanVerified(result, work.expected());
      expect(
        confirmedAfterInventory(
          published.record,
          "cloudtasks.googleapis.com",
          recordStart
        ),
        phase
      ).toBe(true);
      assertViewerOnlyRecordReads(published.record, recordStart);
      expect(host.calls.sessions).toBeGreaterThan(0);
      expect(host.calls.closed).toBe(host.calls.sessions);
      expect(host.calls.pull).toBeGreaterThan(0);
      expect(host.calls.probes).toBe(1);
      expect(host.calls.schemaReads).toBeGreaterThan(0);
      expect(host.transport.writes).toBeEmpty();
    }

    // Mutating caller-owned job and driver containers immediately after invocation
    // must not affect the synchronous snapshot taken before the first await.
    host.resetCalls();
    const liveJob = host.buildJob();
    const liveDrivers = host.buildDrivers();
    const pending = host.call(liveJob, liveDrivers);
    liveJob.env.GITHUB_RUN_ID = "999999";
    liveJob.inputs.preview_history = "0".repeat(64);
    liveJob.migration.plan.after_digest = "0".repeat(64);
    liveJob.credentials.GH_TOKEN = "mutated-token";
    liveDrivers.request = async () => {
      throw new Error("mutated-driver-should-never-run");
    };
    expectCleanVerified(await pending, work.expected());
    expect(host.calls.closed).toBe(host.calls.sessions);
    expect(host.transport.writes).toBeEmpty();

    expect(sandbox.writes).toHaveLength(sandboxWritesBefore);
    expect(work.posts).toHaveLength(1);
    expect(work.journal.uploads()).toHaveLength(1);
    expect(work.starts.uploads()).toHaveLength(1);
  },
  timeout
);

test(
  "requires the current run attempt lease and issues a distinct proof for a later run attempt",
  async () => {
    const { publish, sandbox } = installedPublication();
    const published = await publish(1);
    const work = await activeRun(await publishedFlows(published));
    const host = installedRunHost(work);
    const sandboxWritesBefore = sandbox.writes.length;

    const first = await host.run();
    expectCleanVerified(first, work.expected());

    // Advancing the GitHub run attempt without moving the coordinator lease refuses.
    work.run.run_attempt += 1;
    work.verify.env.GITHUB_RUN_ATTEMPT = String(work.run.run_attempt);
    host.resetCalls();
    expectCleanRefusal(await host.run(), "run-unverified");
    expect(host.calls.probes).toBe(0);
    expect(host.calls.closed).toBe(host.calls.sessions);

    // Moving the coordinator lease to the new run attempt succeeds with a new proof.
    work.lease.run_attempt = work.verify.env.GITHUB_RUN_ATTEMPT;
    host.resetCalls();
    const retry = await host.run();
    expectCleanVerified(retry, work.expected());
    expect(retry.proof).not.toBe(first.proof);
    expect(host.calls.probes).toBe(1);
    expect(host.calls.closed).toBe(host.calls.sessions);

    // A lease owned by the dispatching controller or a sibling branch refuses.
    work.lease.run_id = String(work.controller.id);
    host.resetCalls();
    expectCleanRefusal(await host.run(), "run-unverified");
    expect(host.calls.probes).toBe(0);
    expect(host.calls.closed).toBe(host.calls.sessions);
    work.lease.run_id = String(work.run.id);

    work.lease.preview_branch = "pr/sibling";
    host.resetCalls();
    expectCleanRefusal(await host.run(), "run-unverified");
    expect(host.calls.probes).toBe(0);
    expect(host.calls.closed).toBe(host.calls.sessions);
    work.lease.preview_branch = work.pr.head.ref;

    expect(host.transport.writes).toBeEmpty();
    expect(sandbox.writes).toHaveLength(sandboxWritesBefore);
    expect(work.posts).toHaveLength(1);
    expect(work.starts.uploads()).toHaveLength(1);
  },
  timeout
);

test(
  "refuses on loss of PR or controller eligibility between before and after checks without writes",
  async () => {
    const { publish, sandbox } = installedPublication();
    const published = await publish(1);
    const work = await activeRun(await publishedFlows(published));
    const host = installedRunHost(work);
    const sandboxWritesBefore = sandbox.writes.length;

    expectCleanVerified(await host.run(), work.expected());

    const originalBody = work.pr.body;
    const originalSha = work.pr.head.sha;

    const eligibilityMutations: Array<[string, () => void, () => void]> = [
      [
        "closed PR",
        () => {
          work.pr.state = "closed";
        },
        () => {
          work.pr.state = "open";
        },
      ],
      [
        "draft PR",
        () => {
          work.pr.draft = true;
        },
        () => {
          work.pr.draft = false;
        },
      ],
      [
        "moved PR head",
        () => {
          work.pr.head.sha = "e".repeat(40);
        },
        () => {
          work.pr.head.sha = originalSha;
        },
      ],
      [
        "PR flow selection turned off",
        () => {
          work.pr.body = "## E2E flows\n- none\n";
        },
        () => {
          work.pr.body = originalBody;
        },
      ],
      [
        "shared head with another PR",
        () => {
          work.owners.push({ ...work.pr, number: 2 });
        },
        () => {
          work.owners.pop();
        },
      ],
      [
        "dispatching controller failed",
        () => {
          work.controller.conclusion = "failure";
        },
        () => {
          work.controller.conclusion = "success";
        },
      ],
    ];

    for (const [label, apply, restore] of eligibilityMutations) {
      apply();
      host.resetCalls();
      const result = await host.run();
      expectCleanRefusal(result, "run-unverified");
      expect(host.calls.probes, label).toBe(0);
      expect(host.calls.closed, label).toBe(host.calls.sessions);
      expect(host.transport.writes, label).toBeEmpty();
      restore();
    }

    // Restoring live eligibility succeeds again.
    host.resetCalls();
    expectCleanVerified(await host.run(), work.expected());
    expect(sandbox.writes).toHaveLength(sandboxWritesBefore);
  },
  timeout
);

test(
  "refuses on changed installed state, writer/schema/session mismatch, or sibling swap without downgrade",
  async () => {
    const { publish, sandbox } = installedPublication();
    const [firstPublished, secondPublished] = await Promise.all([
      publish(1),
      publish(2),
    ]);
    const [first, second] = await Promise.all([
      activeRun(await publishedFlows(firstPublished)),
      activeRun(await publishedFlows(secondPublished)),
    ]);

    const firstHost = installedRunHost(first);
    const secondHost = installedRunHost(second);
    const sandboxWritesBefore = sandbox.writes.length;

    expectCleanVerified(await firstHost.run(), first.expected());
    expectCleanVerified(await secondHost.run(), second.expected());
    expect(first.expected().proof).not.toBe(second.expected().proof);

    // 1. Regranted access policy etag invalidates the earlier dispatch observation.
    const secret = firstPublished.secret();
    const pinnedPolicyEtag = secret.accessPolicy.etag;
    secret.accessPolicy.etag = '"substituted"';
    firstHost.resetCalls();
    expectCleanRefusal(await firstHost.run(), "run-unverified");
    expect(firstHost.calls.probes).toBe(0);
    secret.accessPolicy.etag = pinnedPolicyEtag;

    // 2. Installed secret version metadata changing during the frontend probe refuses.
    const version = secret.versions.versions[0];
    const pinnedVersionEtag = version.etag;
    firstPublished.hooks.probe = () => {
      version.etag = '"changed-during-probe"';
    };
    firstHost.resetCalls();
    expectCleanRefusal(await firstHost.run(), "run-unverified");
    expect(firstHost.calls.probes).toBe(1);
    version.etag = pinnedVersionEtag;
    firstPublished.hooks.probe = undefined;

    // 3. Mismatched schema digest from readSchema refuses before probing frontend.
    const badSchemaHost = installedRunHost(first, {
      readSchemaOverride: async (permission: { writer_endpoint: string }) => ({
        writer_endpoint: permission.writer_endpoint,
        schema_digest: "f".repeat(64),
      }),
    });
    expectCleanRefusal(await badSchemaHost.run(), "run-unverified");
    expect(badSchemaHost.calls.probes).toBe(0);

    // 4. Wrong writer connection pair or swapped direct/pooled refuses before probing.
    const wrongConnections = connectionsFor(2);
    const validDrivers = firstHost.buildDrivers();
    firstHost.resetCalls();
    expectCleanRefusal(
      await firstHost.call(firstHost.buildJob(), {
        ...validDrivers,
        direct: wrongConnections.direct,
        pooled: wrongConnections.pooled,
      }),
      "run-unverified",
      "wrong writer connections"
    );
    expect(firstHost.calls.probes).toBe(0);

    firstHost.resetCalls();
    expectCleanRefusal(
      await firstHost.call(firstHost.buildJob(), {
        ...validDrivers,
        direct: validDrivers.pooled,
        pooled: validDrivers.direct,
      }),
      "run-unverified",
      "swapped direct and pooled"
    );
    expect(firstHost.calls.probes).toBe(0);

    firstHost.resetCalls();
    expectCleanRefusal(
      await firstHost.call(firstHost.buildJob(), {
        ...validDrivers,
        direct: validDrivers.direct,
        pooled: validDrivers.direct,
      }),
      "run-unverified",
      "duplicate direct as pooled"
    );
    expect(firstHost.calls.probes).toBe(0);

    // 5. Coordinator session check failing refuses safely and still closes client.
    const writableSessionHost = installedRunHost(first, {
      sessionRow: () => ({
        current_database: "neondb",
        session_role: "workspace_e2e_lease_reader",
        effective_role: "workspace_e2e_lease_reader",
        primary_server: true,
        default_transaction_read_only: "off",
        transaction_read_only: "off",
      }),
    });
    expectCleanRefusal(await writableSessionHost.run(), "run-unverified");
    expect(writableSessionHost.calls.probes).toBe(0);
    expect(writableSessionHost.calls.closed).toBe(
      writableSessionHost.calls.sessions
    );

    // 6. Frontend probe error or unexpected response normalizes cleanly.
    firstHost.resetCalls();
    expectCleanRefusal(
      await firstHost.call(firstHost.buildJob(), {
        ...firstHost.buildDrivers(),
        sendFrontend: async () => {
          throw new Error("private-cause synthetic-probe-leak");
        },
      }),
      "run-unverified",
      "probe error"
    );

    // 7. Cross-PR swaps between same-commit siblings refuse while sibling still passes.
    const jobA = firstHost.buildJob();
    const driversA = firstHost.buildDrivers();
    const jobB = secondHost.buildJob();
    const driversB = secondHost.buildDrivers();
    expectCleanRefusal(
      await firstHost.call({ ...jobA, inputs: jobB.inputs }, driversA),
      "run-unverified",
      "sibling inputs swap"
    );
    expectCleanRefusal(
      await firstHost.call(
        { ...jobA, bindingJournalToken: jobB.bindingJournalToken },
        driversA
      ),
      "run-unverified",
      "sibling bindingJournalToken swap"
    );
    expectCleanRefusal(
      await firstHost.call(jobA, {
        ...driversA,
        sendFrontend: driversB.sendFrontend,
      }),
      "run-unverified",
      "sibling sendFrontend swap"
    );

    // 8. Deleting the installed secret never downgrades to an un-installed probe.
    expect(
      sandbox.sandbox.secrets.delete(firstPublished.record.identity.name)
    ).toBe(true);
    firstHost.resetCalls();
    expectCleanRefusal(
      await firstHost.run(),
      "run-unverified",
      "deleted secret"
    );
    expect(firstHost.calls.probes).toBe(0);
    expectCleanRefusal(
      await firstHost.call(omitKey(jobA, "bindingJournalToken"), driversA),
      "controller-unconfigured",
      "deleted secret without bindingJournalToken"
    );
    expect(firstHost.calls.probes).toBe(0);

    // Sibling PR remains independently verifiable.
    secondHost.resetCalls();
    expectCleanVerified(await secondHost.run(), second.expected());
    expect(firstHost.transport.writes).toBeEmpty();
    expect(secondHost.transport.writes).toBeEmpty();
    expect(sandbox.writes).toHaveLength(sandboxWritesBefore);
  },
  timeout
);

test(
  "rejects missing or extra inputs, misplaced drivers, collisions, proxies, getters, and mode-off before I/O",
  async () => {
    const { publish, sandbox } = installedPublication();
    const published = await publish(1);
    const work = await activeRun(await publishedFlows(published));
    const host = installedRunHost(work);
    const sandboxWritesBefore = sandbox.writes.length;

    const baseJob = host.buildJob();
    const baseDrivers = host.buildDrivers();
    const refuseInput = async (
      label: string,
      job: object | null,
      drivers: object | null = baseDrivers,
      reason = "controller-unconfigured"
    ) => {
      host.resetCalls();
      const result = await host.call(job, drivers);
      expectCleanRefusal(result, reason, label);
      expectZeroIo(host.calls);
      expect(host.transport.writes, label).toBeEmpty();
    };

    for (const key of Object.keys(baseJob)) {
      await refuseInput(`missing ${key}`, omitKey(baseJob, key));
    }
    for (const key of Object.keys(baseDrivers)) {
      await refuseInput(
        `missing driver ${key}`,
        baseJob,
        omitKey(baseDrivers, key)
      );
    }

    const { env, inputs, migration, credentials, coordinator } = baseJob;
    const getter = { hits: 0 };
    const accessor = {
      enumerable: true,
      get() {
        getter.hits++;
        throw new Error("unexpected getter");
      },
    };
    const malformedJobs: [string, object | null][] = [
      ["non-object", null],
      ["proxy", new Proxy(baseJob, {})],
      ["null prototype", Object.assign(Object.create(null), baseJob)],
      ["symbol", { ...baseJob, [Symbol("hidden")]: "x" }],
      [
        "binding getter",
        Object.defineProperty({ ...baseJob }, "bindingJournalToken", accessor),
      ],
      ["mode choice", { ...baseJob, review: "run" }],
      [
        "unused deployment reader",
        { ...baseJob, deploymentRequestToken: "synthetic-deployment" },
      ],
      ["dispatch writer", { ...baseJob, dispatchToken: "synthetic-dispatch" }],
      [
        "extra PR",
        { ...baseJob, env: { ...env, PR_NUMBER: inputs.preview_pr } },
      ],
      ["extra head", { ...baseJob, env: { ...env, HEAD_SHA: inputs.sha } }],
      ["missing run", { ...baseJob, env: omitKey(env, "GITHUB_RUN_ID") }],
      [
        "missing intent",
        { ...baseJob, inputs: omitKey(inputs, "preview_intent") },
      ],
      ["extra input", { ...baseJob, inputs: { ...inputs, extra: "1" } }],
      [
        "misplaced reader",
        {
          ...baseJob,
          migration: { ...migration, readSchema: baseDrivers.readSchema },
        },
      ],
      [
        "schema writer",
        { ...baseJob, migration: { ...migration, apply: async () => ({}) } },
      ],
      [
        "bad digest",
        {
          ...baseJob,
          migration: {
            ...migration,
            plan: { ...migration.plan, after_digest: "short" },
          },
        },
      ],
      [
        "mismatched coordinator",
        {
          ...baseJob,
          coordinator: { ...coordinator, expectedEndpoint: "0".repeat(64) },
        },
      ],
      [
        "pooled coordinator",
        {
          ...baseJob,
          coordinator: {
            ...coordinator,
            connectionString: coordinator.connectionString.replace(
              "ep-synthetic-coord-1.",
              "ep-synthetic-coord-1-pooler."
            ),
          },
        },
      ],
      ["shared workflow", { ...baseJob, e2eWorkflowId: baseJob.workflowId }],
      ["noncanonical workflow", { ...baseJob, workflowId: "0123" }],
      ["invalid E2E workflow", { ...baseJob, e2eWorkflowId: "abc" }],
      ["invalid project", { ...baseJob, neonProjectId: "BAD_PROJECT" }],
      [
        "untrimmed token",
        {
          ...baseJob,
          credentials: { ...credentials, GH_TOKEN: ` ${credentials.GH_TOKEN}` },
        },
      ],
      ["invalid reader", { ...baseJob, receiptAccessToken: "not a reader" }],
    ];
    for (const [label, job] of malformedJobs) await refuseInput(label, job);
    for (const [key, value] of Object.entries(baseDrivers)) {
      await refuseInput(`misplaced ${key}`, { ...baseJob, [key]: value });
    }

    const malformedDrivers: [string, object | null][] = [
      ["non-object", null],
      ["proxy", new Proxy(baseDrivers, {})],
      ["extra", { ...baseDrivers, extra: () => true }],
      [
        "send getter",
        Object.defineProperty({ ...baseDrivers }, "sendFrontend", accessor),
      ],
      [
        "plain connection",
        { ...baseDrivers, direct: Redacted.value(baseDrivers.direct) },
      ],
      ["empty connection", { ...baseDrivers, pooled: Redacted.make("") }],
      [
        "oversized connection",
        { ...baseDrivers, direct: Redacted.make("a".repeat(2048)) },
      ],
      ["arrow client", { ...baseDrivers, Client: () => ({}) }],
      [
        "async process driver",
        { ...baseDrivers, spawnSync: async () => ({ status: 0, stdout: "" }) },
      ],
    ];
    for (const [label, drivers] of malformedDrivers)
      await refuseInput(label, baseJob, drivers);
    for (const key of [
      "Client",
      "request",
      "sendFrontend",
      "spawnSync",
      "readSchema",
      "direct",
      "pooled",
    ] as const) {
      await refuseInput(`proxy ${key}`, baseJob, {
        ...baseDrivers,
        [key]: new Proxy(baseDrivers[key], {}),
      });
    }
    expect(getter.hits).toBe(0);

    for (const key of [
      "approvalAccessToken",
      "sandboxAccessToken",
      "receiptAccessToken",
      "changeAccessToken",
      "progressAccessToken",
      "bindingJournalToken",
    ] as const) {
      await refuseInput(`dispatch shared with ${key}`, {
        ...baseJob,
        dispatchJournalToken: baseJob[key],
      });
    }
    for (const [key, value] of Object.entries(credentials)) {
      await refuseInput(`binding shared with ${key}`, {
        ...baseJob,
        bindingJournalToken: value,
      });
      await refuseInput(`migration shared with ${key}`, {
        ...baseJob,
        migration: { ...migration, accessToken: value },
      });
    }
    await refuseInput("binding shared with migration", {
      ...baseJob,
      bindingJournalToken: migration.accessToken,
    });
    await refuseInput("binding shared with approval", {
      ...baseJob,
      bindingJournalToken: baseJob.approvalAccessToken,
    });
    await refuseInput("binding shared with sandbox", {
      ...baseJob,
      bindingJournalToken: baseJob.sandboxAccessToken,
    });

    for (const mode of ["off", ""]) {
      await refuseInput(
        "inactive preview",
        { ...baseJob, env: { ...env, WORKSPACE_PREVIEW_MODE: mode } },
        baseDrivers,
        "mode-off"
      );
    }
    for (const [key, value] of Object.entries({
      GITHUB_EVENT_NAME: "pull_request",
      GITHUB_REF_PROTECTED: "false",
      GITHUB_WORKFLOW_REF:
        "Deskohub/deskohub-site/.github/workflows/workspace-preview-request.yml@refs/heads/main",
      GITHUB_RUN_ATTEMPT: "01",
      GITHUB_RUN_ID: "100abc",
      GITHUB_SHA: "d".repeat(40),
    })) {
      await refuseInput(
        `mismatched ${key}`,
        { ...baseJob, env: { ...env, [key]: value } },
        baseDrivers,
        "run-unverified"
      );
    }
    for (const [key, value] of Object.entries({
      preview_target: "c".repeat(64),
      preview_history: "bad",
    })) {
      await refuseInput(
        `mismatched ${key}`,
        { ...baseJob, inputs: { ...inputs, [key]: value } },
        baseDrivers,
        "run-unverified"
      );
    }

    // A failing transport error is normalized to a fixed safe refusal without leaking error text.
    host.resetCalls();
    const errored = await host.call(baseJob, {
      ...baseDrivers,
      request: async () => {
        throw new Error("secret-in-error-token");
      },
    });
    expectCleanRefusal(errored, "run-unverified", "transport error");
    expect(sandbox.writes).toHaveLength(sandboxWritesBefore);
  },
  timeout
);

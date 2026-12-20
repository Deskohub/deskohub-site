import { expect, test } from "bun:test";
import {
  onLastRead,
  type TransportCall,
} from "./preview-review-observations.test-utils";

const { previewReviewHost } = await import(
  new URL("./review-preview-job.test-utils.mjs", import.meta.url).href
);
const { planPreviewRequest } = await import(
  new URL("./plan-preview-request.mjs", import.meta.url).href
);
const { observeTransport, readerInput } = await import(
  new URL("./preview-review.test-utils.mjs", import.meta.url).href
);
const { firstPreviewPair, firstPublicationWorld, publishPreviewPair } =
  await import(
    new URL("./first-preview-publication.test-utils.mjs", import.meta.url).href
  );
const { previewRecordStack } = await import(
  new URL(
    "../../../workspace-cloud-run/src/preview-environment.mjs",
    import.meta.url
  ).href
);
const { frontendSandbox, requestForPush } = await import(
  new URL("./request-preview-deployment.test-utils.mjs", import.meta.url).href
);
const { prepareFrontendRequest, createRequestedFrontend } = await import(
  new URL("./request-preview-deployment.mjs", import.meta.url).href
);
const { prepareDiscoveredApproval } = await import(
  new URL(
    "../../../../.github/actions/workspace-backend-preview/approval-controller.mjs",
    import.meta.url
  ).href
);
const { integrationDeploymentId, readyFirstDeployment } = await import(
  new URL(
    "../../../../.github/actions/workspace-backend-preview/first-deployment-lifecycle.test-utils.mjs",
    import.meta.url
  ).href
);
const { deploymentRequestKey } = await import(
  new URL(
    "../../../../.github/actions/workspace-backend-preview/deployment-request-journal.mjs",
    import.meta.url
  ).href
);
const { deploymentConfirmationKey } = await import(
  new URL(
    "../../../../.github/actions/workspace-backend-preview/deployment-confirmation-journal.mjs",
    import.meta.url
  ).href
);
const { drainConfirmationKey, drainReceiptKey } = await import(
  new URL(
    "../../../../.github/actions/workspace-backend-preview/drain-record.mjs",
    import.meta.url
  ).href
);
const { integrationReady, sha } = await import(
  new URL(
    "../../../../.github/actions/workspace-backend-preview/provider-inventory.test-utils.mjs",
    import.meta.url
  ).href
);

const timeout = 120000;
const commentPattern = /^workspace-preview-v1 sha256:[0-9a-f]{64}$/;
const leakPattern =
  /stub-|synthetic-|vercel\.app|postgres|authorization|bearer/i;

type PlanOutcome = {
  state: string;
  kind?: string;
  reason?: string;
  next?: string;
  pr_number?: number;
  head_sha?: string;
  comment?: string;
  summary?: string;
};

const versionsOf = (name: string) => (call: TransportCall) =>
  call.host === "storage.googleapis.com" &&
  call.prefix === name &&
  call.versions;

type InputOverrides = {
  env?: Record<string, string | undefined>;
  bindingJournalToken?: string | number | null | undefined | never[];
  readPr?: (prNumber: number) => object | undefined;
};

function assertSafeOutput(result: PlanOutcome) {
  expect(JSON.stringify(result)).not.toMatch(leakPattern);
  expect(result).not.toHaveProperty("output");
  expect(result).not.toHaveProperty("decision");
  expect(result).not.toHaveProperty("approval");
}

test(
  "select the first frontend and binding reviews without creating or approving anything",
  async () => {
    const world = firstPublicationWorld(1, { installed: true });
    const transport = observeTransport(world.transport.options.request);
    const baseInput = () =>
      readerInput(world.transport.options, { request: transport.request });

    const idle = { ...baseInput().env, WORKSPACE_PREVIEW_MODE: "off" };
    expect(await planPreviewRequest({ ...baseInput(), env: idle })).toEqual({
      state: "refused",
      reason: "mode-off",
    });
    const quiet = { body: "## E2E flows\n- none\n", labels: [] };
    const cases = [
      [quiet, "skipped", "no-demand"],
      [
        { ...quiet, body: "## E2E flows\n- unknown-flow\n" },
        "refused",
        "invalid-flows",
      ],
      [{ state: "closed" }, "refused", "pr-closed"],
      [{ draft: true }, "refused", "pr-draft"],
      [{ head: { ...world.pr.head, sha: sha("f") } }, "refused", "head-moved"],
    ] as const;
    for (const [fields, state, reason] of cases) {
      const current = { ...world.pr, ...fields };
      expect(
        await planPreviewRequest({ ...baseInput(), readPr: () => current })
      ).toEqual({ state, reason });
    }
    const idleHost = previewReviewHost("request", {
      ...baseInput(),
      env: idle,
    });
    expect(await idleHost.run()).toEqual({
      state: "refused",
      reason: "mode-off",
    });
    expect(idleHost.calls).toEqual({
      sessions: 0,
      closed: 0,
      pull: 0,
      requests: 0,
    });
    for (const extra of [
      { readPr: () => world.pr },
      { request: transport.request },
      { connectCoordinator: baseInput().connectCoordinator },
      { authorize: () => true },
      { approvalWriterToken: "extra" },
      { env: { ...baseInput().env, MALFORMED: "extra" } },
      {
        coordinator: {
          ...idleHost.job.coordinator,
          expectedEndpoint: "0".repeat(64),
        },
      },
      { review: "deploy" },
    ]) {
      const bad = previewReviewHost("request", baseInput());
      Object.assign(bad.job, extra);
      expect((await bad.run()).state).toBe("refused");
      expect(bad.calls).toEqual({
        sessions: 0,
        closed: 0,
        pull: 0,
        requests: 0,
      });
    }
    expect(transport.calls).toBeEmpty();

    // Uninitialized ledger refuses cleanly with zero writes.
    expect(await planPreviewRequest(baseInput())).toEqual({
      state: "refused",
      reason: "approval-unverified",
    });
    expect(transport.writes).toBeEmpty();
    expect(world.transport.posts).toBeEmpty();
    expect(world.journal.uploads()).toBeEmpty();

    // Initialize empty ledger -> first requested head with proof of no deployment
    //    returns the existing frontend proposal for review only.
    expect(await world.initializeLedger()).toEqual({ state: "initialized" });
    const job = previewReviewHost("request", baseInput());
    for (const extra of [
      { WORKSPACE_PREVIEW_CHANGE_READER: "" },
      {
        WORKSPACE_PREVIEW_PROGRESS_READER:
          job.settings.WORKSPACE_PREVIEW_APPROVAL_READER,
      },
      { WORKSPACE_PREVIEW_COORDINATOR_ENDPOINT: "0".repeat(64) },
      { WORKSPACE_PREVIEW_APPROVAL_WRITER: "unwanted" },
      { WORKSPACE_PREVIEW_BINDING_READER: undefined },
      { HEAD_SHA: "unexpected" },
    ]) {
      expect((await job.command(extra)).state).toBe("refused");
    }
    expect(job.calls.pull).toBe(0);
    expect(job.calls.sessions).toBe(0);
    expect(job.calls.requests).toBe(0);
    const hosted = await job.command();
    expect(job.calls.pull).toBeGreaterThan(1);
    expect(job.calls.sessions).toBeGreaterThan(0);
    expect(job.calls.closed).toBe(job.calls.sessions);
    expect(job.calls.requests).toBeGreaterThan(0);
    const initialPlan = await planPreviewRequest(baseInput());
    expect(hosted).toEqual(initialPlan);
    expect(initialPlan.state).toBe("request-frontend");
    expect(initialPlan.kind).toBe("initial");
    const quietPull = { ...world.pr, ...quiet };
    const moved = { ...world.pr, head: { ...world.pr.head, sha: sha("f") } };
    for (const [samples, state, reason] of [
      [[quietPull, quietPull], "skipped", "no-demand"],
      [[quietPull, world.pr, quietPull], "refused", "pr-changing"],
      [[moved, moved], "refused", "head-moved"],
      [[undefined, undefined], "refused", "pr-unreadable"],
    ] as const) {
      let next = 0;
      const changed = previewReviewHost("request", {
        ...baseInput(),
        readPr: () => samples[next++],
      });
      expect(await changed.command()).toEqual({ state, reason });
      expect(changed.calls).toEqual({
        sessions: 0,
        closed: 0,
        requests: 0,
        pull: samples.length,
      });
    }
    const settled = [quietPull, world.pr, world.pr];
    const settling = previewReviewHost("request", {
      ...baseInput(),
      readPr: () => settled.shift() ?? world.pr,
    });
    expect(await settling.command()).toEqual(initialPlan);
    expect(settled).toBeEmpty();
    expect(initialPlan.pr_number).toBe(1);
    expect(initialPlan.head_sha).toBe(sha("a"));
    expect(initialPlan.comment).toMatch(commentPattern);
    expect(initialPlan.summary).toContain(sha("a"));
    expect(initialPlan.summary).toContain(initialPlan.comment);
    assertSafeOutput(initialPlan);
    expect(transport.writes).toBeEmpty();
    expect(world.transport.posts).toBeEmpty();
    expect(world.journal.uploads()).toBeEmpty();

    // Unexpected bindingJournalToken on a first request is refused.
    expect(
      await planPreviewRequest({
        ...baseInput(),
        bindingJournalToken: "synthetic-extra-binding-reader",
      })
    ).toEqual({ state: "refused", reason: "request-unverified" });
    expect(transport.writes).toBeEmpty();

    // Request & confirm Vercel deployment without integration ready yet ->
    //    must refuse (never propose another deployment or adopt unready state).
    const requested = await world.request();
    expect(requested.proposal.state).toBe("proposed");
    expect(requested.answer).toEqual({
      state: "requested",
      deployment_id: world.deploymentId,
    });
    const uploadsAfterRequest = world.journal.uploads().length;

    expect(await planPreviewRequest(baseInput())).toEqual({
      state: "refused",
      reason: "binding-proposal-unverified",
    });
    expect(transport.writes).toBeEmpty();
    expect(world.transport.posts).toHaveLength(1);
    expect(world.journal.uploads()).toHaveLength(uploadsAfterRequest);

    // Partial integration states each refuse cleanly.
    for (const part of ["deployment", "status", "branch"] as const) {
      world.integrate({ pending: [part] });
      expect(await planPreviewRequest(baseInput())).toEqual({
        state: "refused",
        reason: "binding-proposal-unverified",
      });
    }
    expect(transport.writes).toBeEmpty();

    // Complete stable integration -> initial human binding proposal (not a handoff).
    world.integrate();
    const bindingPlan = await planPreviewRequest(baseInput());
    expect(await job.command()).toEqual(bindingPlan);
    expect(bindingPlan.state).toBe("review-binding");
    expect(bindingPlan.kind).toBe("initial");
    expect(bindingPlan.pr_number).toBe(1);
    expect(bindingPlan.head_sha).toBe(sha("a"));
    expect(bindingPlan.comment).toMatch(commentPattern);
    expect(bindingPlan.summary).toContain(world.deploymentId);
    expect(bindingPlan.summary).toContain(bindingPlan.comment);
    assertSafeOutput(bindingPlan);

    // Matches the existing human review proposal format from prepareDiscoveredApproval.
    const expectedPrepared = await prepareDiscoveredApproval(world.discovered);
    expect(expectedPrepared.state).toBe("prepared");
    expect(bindingPlan.summary).toBe(expectedPrepared.summary);
    expect(bindingPlan.comment).toBe(
      JSON.parse(expectedPrepared.output).comment
    );
    expect(transport.writes).toBeEmpty();

    // Approve the binding -> narrow indication only (never serving/readiness/E2E).
    const approved = await world.approve();
    expect(approved.recorded.state).toBe("approved");
    const recordedPlan = await planPreviewRequest(baseInput());
    expect(await job.run()).toEqual(recordedPlan);
    expect(job.calls.closed).toBe(job.calls.sessions);
    expect(recordedPlan).toEqual({
      state: "binding-recorded",
      next: "reviewed-inspection",
      pr_number: 1,
      head_sha: sha("a"),
    });
    assertSafeOutput(recordedPlan);
    expect(transport.writes).toBeEmpty();
  },
  timeout
);

async function firstPairAfterPush(installed: boolean) {
  const [original, sibling] = firstPreviewPair({ installed });
  await publishPreviewPair([original, sibling]);
  const head = sha("b");
  const deploymentId = integrationDeploymentId(1, head);
  const next = requestForPush(
    original.suite,
    original.publication.provisioned.options,
    head,
    1,
    original.journal
  );
  next.hooks.deploymentId = deploymentId;
  return { original, sibling, next, head, deploymentId };
}

test(
  "an installed predecessor cannot use the standalone frontend proposal",
  async () => {
    const { original, sibling, next } = await firstPairAfterPush(true);
    const { record } = original.publication.provisioned;
    const validToken = next.options.bindingJournalToken;
    const foreignToken =
      sibling.publication.provisioned.options.bindingJournalToken;
    expect(foreignToken).not.toBe(validToken);
    const transport = observeTransport(next.options.request);
    const pushInput = (overrides: InputOverrides = {}) =>
      readerInput(next.options, { request: transport.request, ...overrides });

    // Sibling PR 2 is already approved & installed on head A: narrow binding-recorded only.
    const siblingTransport = observeTransport(
      sibling.publication.provisioned.options.request
    );
    const siblingInput = readerInput(
      {
        ...sibling.transport.options,
        bindingJournalToken: foreignToken,
      },
      { request: siblingTransport.request }
    );
    const siblingJob = previewReviewHost("request", siblingInput);
    const siblingPlan = await planPreviewRequest(siblingInput);
    expect(await siblingJob.command()).toEqual(siblingPlan);
    expect(siblingPlan).toEqual({
      state: "binding-recorded",
      next: "reviewed-inspection",
      pr_number: 2,
      head_sha: sha("a"),
    });
    expect(siblingTransport.writes).toBeEmpty();

    const beforeWrites = original.sandbox.writes.length;
    const uploads = next.storage.uploads().length;
    const { bindingJournalToken: _reader, ...omitted } = pushInput();
    for (const candidate of [
      pushInput(),
      omitted,
      pushInput({ bindingJournalToken: foreignToken }),
    ]) {
      expect(await planPreviewRequest(candidate)).toEqual({
        state: "refused",
        reason: "frontend-proposal-unverified",
      });
    }
    // Never drop a supplied bad bindingJournalToken for an existing publication.
    const beforeBadCalls = record.calls.length;
    const badTokens: Array<string | number | null | undefined | never[]> = [
      undefined,
      null,
      "",
      12,
      [],
      next.options.approvalAccessToken,
      next.options.sandboxAccessToken,
      next.options.changeAccessToken,
      next.options.progressAccessToken,
      next.options.receiptAccessToken,
      next.options.deploymentRequestToken,
      next.options.credentials.GH_TOKEN,
      next.options.credentials.NEON_API_KEY,
      next.options.credentials.VERCEL_CLIENT_SECRET,
      next.options.credentials.VERCEL_CLIENT_ID,
      next.options.credentials.VERCEL_INSTALLATION_ID,
    ];
    for (const badToken of badTokens) {
      expect(
        await planPreviewRequest(pushInput({ bindingJournalToken: badToken }))
      ).toEqual({ state: "refused", reason: "controller-unconfigured" });
    }
    expect(record.calls).toHaveLength(beforeBadCalls);

    expect(transport.writes).toBeEmpty();
    expect(next.posts).toBeEmpty();
    expect(original.sandbox.writes).toHaveLength(beforeWrites);
    expect(next.storage.uploads()).toHaveLength(uploads);
    expect((await sibling.observe()).state).toBe("observed");
  },
  timeout
);

test(
  "a push to a standalone preview requires a fresh deployment and then a change review",
  async () => {
    const { original, sibling, next, head, deploymentId } =
      await firstPairAfterPush(false);
    const transport = observeTransport(next.options.request);
    const pushInput = (overrides: InputOverrides = {}) =>
      readerInput(next.options, { request: transport.request, ...overrides });
    const beforeSandboxWrites = original.sandbox.writes.length;
    const beforeUploads = next.storage.uploads().length;
    expect(
      await planPreviewRequest(
        pushInput({ bindingJournalToken: "unexpected-installation-reader" })
      )
    ).toEqual({
      state: "refused",
      reason: "frontend-proposal-unverified",
    });

    const pushProposal = await planPreviewRequest(pushInput());
    expect(pushProposal.state).toBe("request-frontend");
    expect(pushProposal.kind).toBe("push");
    const pushedJob = previewReviewHost("request", pushInput());
    expect(await pushedJob.command()).toEqual(pushProposal);
    expect(pushedJob.calls.sessions).toBeGreaterThan(0);
    expect(pushedJob.calls.sessions).toBe(pushedJob.calls.closed);
    expect(pushProposal.pr_number).toBe(1);
    expect(pushProposal.head_sha).toBe(head);
    expect(pushProposal.comment).toMatch(commentPattern);
    expect(pushProposal.summary).toContain(original.desired.version.head_sha);
    expect(pushProposal.summary).toContain(head);
    expect(pushProposal.summary).toContain(original.deploymentId);
    assertSafeOutput(pushProposal);

    const directProposal = await prepareFrontendRequest(next.options);
    expect(directProposal.state).toBe("proposed");
    expect(pushProposal.comment).toBe(directProposal.comment);
    expect(pushProposal.summary).toBe(directProposal.summary);
    expect(transport.writes).toBeEmpty();
    expect(next.posts).toBeEmpty();
    expect(original.sandbox.writes).toHaveLength(beforeSandboxWrites);
    expect(next.storage.uploads()).toHaveLength(beforeUploads);

    // Revision-tag collision (same first 16 hex chars as approved head A) refuses.
    const collidedHead = sha("a").slice(0, 16) + "b".repeat(24);
    original.pr.head.sha = collidedHead;
    expect(
      await planPreviewRequest(
        pushInput({ env: { ...next.options.env, HEAD_SHA: collidedHead } })
      )
    ).toEqual({ state: "refused", reason: "approval-unverified" });
    original.pr.head.sha = head;

    // Request & confirm deployment for head B, then integrate -> change review proposal.
    next.reviews[0] = pushProposal.comment;
    expect(await createRequestedFrontend(next.submit)).toEqual({
      state: "requested",
      deployment_id: deploymentId,
    });
    const uploadsAfterPushRequest = next.storage.uploads().length;

    // Before integration is ready -> refuses, never proposes another deployment.
    expect(await planPreviewRequest(pushInput())).toEqual({
      state: "refused",
      reason: "binding-proposal-unverified",
    });

    original.integrate({ deploymentId });
    const changePlan = await planPreviewRequest(pushInput());
    expect(changePlan.state).toBe("review-binding");
    expect(changePlan.kind).toBe("change");
    expect(changePlan.pr_number).toBe(1);
    expect(changePlan.head_sha).toBe(head);
    expect(changePlan.comment).toMatch(commentPattern);
    expect(changePlan.summary).toContain(head);
    expect(changePlan.summary).toContain(deploymentId);
    assertSafeOutput(changePlan);

    // A confirmed Vercel pair alone never proves that the outgoing preview
    // is standalone. Its deployment record must stay absent through review.
    const recordFolder = `${previewRecordStack}/${original.desired.environment_id}/`;
    for (const [at, reply] of [
      [1, Response.json({ items: [{ name: `${recordFolder}version.json` }] })],
      [1, new Response(null, { status: 503 })],
      [2, Response.json({ items: [{ name: `${recordFolder}__lease__` }] })],
    ] as const) {
      let reads = 0;
      const records = observeTransport(
        transport.request,
        (call: TransportCall) => {
          if (call.prefix !== recordFolder) return;
          reads += 1;
          return reads === at ? reply : undefined;
        }
      );
      const result = await planPreviewRequest({
        ...pushInput(),
        request: records.request,
      });
      expect(result).toEqual({
        state: "refused",
        reason: at === 1 ? "binding-proposal-unverified" : "plan-stale",
      });
      expect(reads).toBe(at);
      expect(records.writes).toBeEmpty();
    }

    // Even after deployment B is confirmed & integrated, a bad bindingJournalToken is refused.
    expect(
      await planPreviewRequest(pushInput({ bindingJournalToken: undefined }))
    ).toEqual({ state: "refused", reason: "controller-unconfigured" });
    expect(
      await planPreviewRequest(
        pushInput({ bindingJournalToken: next.options.approvalAccessToken })
      )
    ).toEqual({ state: "refused", reason: "controller-unconfigured" });

    // Record remained strictly read-only throughout planning.
    expect(transport.writes).toBeEmpty();
    expect(original.sandbox.writes).toHaveLength(beforeSandboxWrites);
    expect(next.storage.uploads()).toHaveLength(uploadsAfterPushRequest);
    expect((await sibling.observe()).state).toBe("observed");
  },
  timeout
);

test("the planner accepts only a snapshot of the reader inputs", async () => {
  const box = frontendSandbox();
  let prReads = 0;
  let leaseConnects = 0;
  const transport = observeTransport(box.options.request);
  const valid = readerInput(box.options, {
    request: transport.request,
    readPr: (n: number) => {
      prReads += 1;
      return box.options.readPr(n);
    },
    connectCoordinator: async () => {
      leaseConnects += 1;
      return box.options.connectCoordinator();
    },
  });

  const unexpected = [
    "approvalWriterToken",
    "vercelCreateToken",
    "authorizeDeployment",
    "authorizeChange",
    "authorizeShutdown",
    "authorizeRecord",
    "authorize",
    "verifyPublishersStopped",
    "recordAccess",
    "acceptRuntimeBinding",
    "readBinding",
    "readDecision",
    "readApprovals",
    "readLease",
    "checkReview",
    "requested",
    "output",
    "database",
    "sendFrontend",
    "verifyRecord",
    "allowLegacy",
  ];
  let getterCalls = 0;
  const getter = {
    enumerable: true,
    get() {
      getterCalls += 1;
      return "unexpected";
    },
  };
  for (const bad of [
    ...unexpected.map((field) => ({ ...valid, [field]: true })),
    {
      ...valid,
      env: { ...valid.env, WORKSPACE_PREVIEW_APPROVAL_WRITER: "unexpected" },
    },
    { ...valid, [Symbol("extra")]: true },
    Object.defineProperty({ ...valid }, "bindingJournalToken", {
      value: "stub-hidden-binding",
    }),
    Object.defineProperty({ ...valid }, "bindingJournalToken", getter),
    {
      ...valid,
      env: Object.defineProperty({ ...valid.env }, "PR_NUMBER", getter),
    },
    {
      ...valid,
      credentials: Object.defineProperty(
        { ...valid.credentials },
        "GH_TOKEN",
        getter
      ),
    },
    null,
    undefined,
    "string",
    [],
    new Proxy(valid, {}),
    { ...valid, env: new Proxy(valid.env, {}) },
    { ...valid, credentials: new Proxy(valid.credentials, {}) },
    {
      ...valid,
      credentials: { ...valid.credentials, EXTRA_SECRET: "stub-extra" },
    },
    Object.assign(
      Object.create({ bindingJournalToken: "stub-inherited-binding" }),
      valid
    ),
  ]) {
    expect(await planPreviewRequest(bad)).toEqual({
      state: "refused",
      reason: "request-unverified",
    });
  }

  expect(getterCalls).toBe(0);
  expect(prReads).toBe(0);
  expect(leaseConnects).toBe(0);
  expect(transport.calls).toBeEmpty();

  // Colliding required reader tokens are rejected before provider reads.
  expect(
    await planPreviewRequest({
      ...valid,
      deploymentRequestToken: valid.receiptAccessToken,
    })
  ).toEqual({ state: "refused", reason: "controller-unconfigured" });
  expect(
    await planPreviewRequest({
      ...valid,
      changeAccessToken: valid.progressAccessToken,
    })
  ).toEqual({ state: "refused", reason: "controller-unconfigured" });
  expect(transport.calls).toBeEmpty();

  // Caller mutating env/credentials synchronously after invoking does not alter the snapshot.
  const mutableEnv = { ...valid.env };
  const mutableCreds = { ...valid.credentials };
  const pending = planPreviewRequest({
    ...valid,
    env: mutableEnv,
    credentials: mutableCreds,
  });
  mutableEnv.WORKSPACE_PREVIEW_MODE = "off";
  mutableEnv.HEAD_SHA = sha("f");
  mutableCreds.GH_TOKEN = "mutated-token";
  const result = await pending;
  expect(result.state).toBe("request-frontend");
  expect(transport.writes).toBeEmpty();
});

test("ambiguous deployment or closure history stops review without a provider write", async () => {
  const journey = await readyFirstDeployment(1);
  const envId = journey.desired.environment_id;
  const head = journey.desired.version.head_sha;
  const reqKey = deploymentRequestKey(envId, head);
  const confKey = deploymentConfirmationKey(envId, head);
  const receiptKey = drainReceiptKey(envId);
  const receiptConfKey = drainConfirmationKey(envId);

  let hook: ((call: TransportCall) => Response | undefined) | undefined;
  const transport = observeTransport(
    journey.transport.options.request,
    (call: TransportCall) => hook?.(call)
  );
  const input = (overrides: InputOverrides = {}) =>
    readerInput(journey.transport.options, {
      request: transport.request,
      ...overrides,
    });

  // Baseline succeeds as initial review-binding.
  expect((await planPreviewRequest(input())).state).toBe("review-binding");

  const reviewReads: TransportCall[] = transport.calls.slice();
  const request = journey.journal.at(reqKey);
  const confirmation = journey.journal.at(confKey);
  const savedReq = request.live;
  const savedConf = confirmation.live;
  const declined = async (reason: string) => {
    expect(await planPreviewRequest(input())).toEqual({
      state: "refused",
      reason,
    });
    expect(transport.writes).toBeEmpty();
  };

  // A partial request and an orphan confirmation are both occupied history.
  for (const record of [request, confirmation]) {
    const saved = record.live;
    record.live = undefined;
    await declined("deployment-unverified");
    record.live = saved;
  }

  // Soft-deleted or noncurrent generation on deployment pair refuses.
  journey.journal.at(reqKey).noncurrent.push({ generation: "777" });
  await declined("deployment-unverified");
  journey.journal.at(reqKey).noncurrent.length = 0;

  journey.journal.at(confKey).softDeleted.push("778");
  await declined("deployment-unverified");
  journey.journal.at(confKey).softDeleted.length = 0;

  // Unreadable deployment journal bucket never infers "no deployment".
  hook = ({ host, prefix }) => {
    if (
      host === "storage.googleapis.com" &&
      prefix?.includes("preview-deployment-")
    ) {
      return new Response(null, { status: 500 });
    }
    return undefined;
  };
  await declined("deployment-unverified");
  hook = undefined;

  // Previously used closure keys (receipt, confirmation, or soft-deleted) refuse.
  journey.journal.at(receiptKey).live = {
    generation: "501",
    bytes: new TextEncoder().encode("{}"),
    createdAt: "2026-12-01T00:00:00.000Z",
  };
  await declined("closure-unverified");
  journey.journal.at(receiptKey).live = undefined;

  journey.journal.at(receiptConfKey).softDeleted.push("502");
  await declined("closure-unverified");
  journey.journal.at(receiptConfKey).softDeleted.length = 0;

  // Pre-controller / unconfirmed integration deployment (both journal keys unused
  //    while deployment exists) refuses — never adopts and never proposes a new build.
  journey.journal.at(reqKey).live = undefined;
  journey.journal.at(confKey).live = undefined;
  await declined("frontend-proposal-unverified");
  journey.journal.at(reqKey).live = savedReq;
  journey.journal.at(confKey).live = savedConf;

  // Lost branch lease refuses.
  journey.lease.acquired = false;
  await declined("controller-unverified");
  journey.lease.acquired = true;

  for (const fields of [
    { GITHUB_SHA: head, GITHUB_WORKFLOW_SHA: head },
    { GITHUB_RUN_ATTEMPT: "2" },
  ]) {
    const env = { ...journey.transport.options.env, ...fields };
    expect(await planPreviewRequest(input({ env }))).toEqual({
      state: "refused",
      reason: "controller-unverified",
    });
  }

  hook = onLastRead(
    reviewReads,
    ({ host, path }) =>
      host === "console.neon.tech" && path.includes("/branches"),
    () => {
      journey.lease.acquired = false;
    }
  );
  await declined("binding-proposal-unverified");
  journey.lease.acquired = true;

  const ledgerMetadata = ({ host, path, media }: TransportCall) =>
    host === "storage.googleapis.com" &&
    path.includes("preview-approvals") &&
    !media;
  const originalLedgerVersions = structuredClone(journey.ledger.versions);
  hook = onLastRead(reviewReads, ledgerMetadata, () => {
    journey.ledger.put(journey.ledger.live().bytes);
  });
  await declined("plan-stale");
  journey.ledger.versions.splice(
    0,
    journey.ledger.versions.length,
    ...originalLedgerVersions
  );

  hook = onLastRead(reviewReads, versionsOf(receiptKey), () => {
    journey.journal.at(receiptKey).live = {
      generation: "503",
      bytes: new TextEncoder().encode("{}"),
    };
  });
  await declined("plan-stale");
  journey.journal.at(receiptKey).live = undefined;

  const originalBody = journey.pr.body;
  hook = onLastRead(reviewReads, ledgerMetadata, () => {
    journey.pr.body = "## E2E flows\n- account\n";
  });
  await declined("plan-stale");
  journey.pr.body = originalBody;
  hook = undefined;

  // Approved current head WITHOUT confirmed Vercel pair (unconfirmed/legacy) refuses,
  //     approved current head with mismatched deployment_id refuses, and mid-flight drift refuses.
  expect((await journey.approve()).recorded.state).toBe("approved");
  expect(await planPreviewRequest(input())).toEqual({
    state: "binding-recorded",
    next: "reviewed-inspection",
    pr_number: 1,
    head_sha: head,
  });

  hook = (call) => {
    if (ledgerMetadata(call)) journey.lease.acquired = false;
    return undefined;
  };
  await declined("plan-stale");
  hook = undefined;
  journey.lease.acquired = true;

  journey.journal.at(reqKey).live = undefined;
  journey.journal.at(confKey).live = undefined;
  await declined("deployment-unverified");
  journey.journal.at(reqKey).live = savedReq;
  journey.journal.at(confKey).live = savedConf;

  // Mismatched deployment_id in confirmation vs approved row refuses.
  const confEntry = JSON.parse(new TextDecoder().decode(savedConf.bytes));
  const mutatedConfBytes = new TextEncoder().encode(
    JSON.stringify({ ...confEntry, deployment_id: "dpl_other999" })
  );
  journey.journal.at(confKey).live = { ...savedConf, bytes: mutatedConfBytes };
  await declined("approval-unverified");
  journey.journal.at(confKey).live = savedConf;

  // Another PR's approval row sharing the same head_ref (tested via fresh unapproved PR) refuses.
  const other = frontendSandbox(2);
  other.suite.approvals.push({
    repository_id: String(other.desired.resources.repository_id),
    pr_number: "99",
    head_sha: sha("c"),
    head_ref: other.desired.branch.head_ref,
    vercel_deployment_id: "dpl_conflict99",
    neon_project_id: other.options.neonProjectId,
    neon_branch_id: "br-conflict-99",
  });
  const otherTransport = observeTransport(other.options.request);
  expect(
    await planPreviewRequest(
      readerInput(other.options, { request: otherTransport.request })
    )
  ).toEqual({ state: "refused", reason: "approval-unverified" });

  // Also ensure an unapproved PR on a fresh sandbox with a pre-existing integration deployment
  // (no request/confirmation pair) refuses cleanly without proposing a deployment.
  const legacy = frontendSandbox(1);
  integrationReady(
    legacy.suite.world,
    1,
    legacy.desired.version.head_sha,
    legacy.desired.branch.head_ref
  );
  const legacyTransport = observeTransport(legacy.options.request);
  expect(
    await planPreviewRequest(
      readerInput(legacy.options, { request: legacyTransport.request })
    )
  ).toEqual({ state: "refused", reason: "frontend-proposal-unverified" });

  // Mid-flight drift right after prepareFrontendRequest completes (before stillPinned) refuses.
  const driftFrontend = frontendSandbox(1);
  const driftEnvId = driftFrontend.desired.environment_id;
  const driftHead = driftFrontend.desired.version.head_sha;
  const driftReqKey = deploymentRequestKey(driftEnvId, driftHead);
  const first = observeTransport(driftFrontend.options.request);
  expect(
    (
      await planPreviewRequest(
        readerInput(driftFrontend.options, {
          request: first.request,
        })
      )
    ).state
  ).toBe("request-frontend");
  expect(first.writes).toBeEmpty();
  const driftTransport = observeTransport(
    driftFrontend.options.request,
    onLastRead(first.calls, versionsOf(driftReqKey), () => {
      driftFrontend.storage.at(driftReqKey).live = {
        generation: "601",
        bytes: new TextEncoder().encode("{}"),
      };
    })
  );
  expect(
    await planPreviewRequest(
      readerInput(driftFrontend.options, { request: driftTransport.request })
    )
  ).toEqual({ state: "refused", reason: "plan-stale" });
  expect(driftTransport.writes).toBeEmpty();
  expect(driftFrontend.posts).toBeEmpty();

  expect(transport.writes).toBeEmpty();
  expect(otherTransport.writes).toBeEmpty();
  expect(legacyTransport.writes).toBeEmpty();
  expect(journey.transport.posts).toHaveLength(1);
  expect(other.posts).toBeEmpty();
  expect(legacy.posts).toBeEmpty();
});

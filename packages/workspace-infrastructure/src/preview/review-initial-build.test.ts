import { expect, test } from "bun:test";
import { previewAction } from "./preview-environment.test-utils";
import {
  onLastRead,
  type TransportCall,
  versionsOf,
} from "./preview-review-observations.test-utils";

const { runPreviewReview } = await import(
  new URL("../../scripts/preview-review.mjs", import.meta.url).href
);
const { reviewPreviewJob } = await import(
  new URL("./review-preview-job.mjs", import.meta.url).href
);
const { previewReviewHost } = await import(
  new URL("./review-preview-job.test-utils.mjs", import.meta.url).href
);
const { observeTransport, readerInput } = await import(
  new URL("./preview-review.test-utils.mjs", import.meta.url).href
);
const {
  firstPreviewPair,
  firstPublicationWorld,
  publishFirstPreview,
  publishPreviewPair,
} = await import(
  new URL("./first-preview-publication.test-utils.mjs", import.meta.url).href
);
const { requestForPush } = await import(
  new URL("./request-preview-deployment.test-utils.mjs", import.meta.url).href
);
const { createRequestedFrontend } = await import(
  new URL("./request-preview-deployment.mjs", import.meta.url).href
);
const { deploymentRequestKey } = await previewAction(
  "deployment-request-journal"
);
const { deploymentConfirmationKey } = await previewAction(
  "deployment-confirmation-journal"
);
const { drainConfirmationKey, drainReceiptKey } =
  await previewAction("drain-record");
const { previewChangeKey } = await previewAction("preview-change-journal");
const { rolloutProgressKey, rolloutProgressSteps } = await previewAction(
  "rollout-progress-journal"
);
const { integrationDeploymentId } = await previewAction(
  "first-deployment-lifecycle.test-utils"
);
const { sha } = await previewAction("provider-inventory.test-utils");

const timeout = 120_000;
const leakPattern =
  /stub-|synthetic-|vercel\.app|postgres|authorization|bearer|dpl_|br-stub/i;

type ReviewOutcome = {
  state: string;
  reason?: string;
};

const initialBuildStates = new Set([
  "build-record-required",
  "repository-required",
  "image-required",
]);

function assertSafeInitialBuildOutcome(result: ReviewOutcome) {
  expect(JSON.stringify(result)).not.toMatch(leakPattern);
  const expectedKeys = initialBuildStates.has(result.state)
    ? ["state"]
    : ["reason", "state"];
  expect(Object.keys(result).sort()).toEqual(expectedKeys);
}

test(
  "the first build review follows the empty deployment and stops at the first claim",
  async () => {
    for (const flows of [undefined, "none"] as const) {
      const world = firstPublicationWorld(1, { flows, installed: true });
      const transport = observeTransport(world.transport.options.request);
      const baseInput = () =>
        readerInput(world.transport.options, { request: transport.request });
      const review = async () => {
        const host = previewReviewHost("initial-build", baseInput());
        const fromCommand = await host.command();
        const fromJob = await host.run();
        expect(fromCommand).toEqual(fromJob);
        expect(host.calls.closed).toBe(host.calls.sessions);
        assertSafeInitialBuildOutcome(fromCommand);
        return { result: fromCommand, calls: host.calls };
      };

      // Before ledger, frontend request, integration, or approval -> refused, zero writes.
      expect((await review()).result).toEqual({
        state: "refused",
        reason: "approval-unverified",
      });
      expect(await world.initializeLedger()).toEqual({ state: "initialized" });
      expect((await review()).result).toEqual({
        state: "refused",
        reason: "approval-unverified",
      });
      expect((await world.request()).answer?.state).toBe("requested");
      world.integrate();
      expect((await review()).result).toEqual({
        state: "refused",
        reason: "approval-unverified",
      });
      expect(transport.writes).toBeEmpty();
      expect(world.slot.writes).toBeEmpty();
      expect(world.registryWrites).toBeEmpty();

      // After recorded binding on the initial head -> build-record-required.
      expect((await world.approve()).recorded?.state).toBe("approved");
      // Existing request choice remains unchanged.
      const requestHost = previewReviewHost("request", baseInput());
      expect(await requestHost.command()).toEqual({
        state: "binding-recorded",
        next: "reviewed-inspection",
        pr_number: 1,
        head_sha: sha("a"),
      });

      const step1 = await review();
      expect(step1.result).toEqual({ state: "build-record-required" });
      expect(step1.calls.pull).toBeGreaterThan(1);
      expect(step1.calls.sessions).toBeGreaterThan(0);
      expect(step1.calls.requests).toBeGreaterThan(0);
      expect(transport.writes).toBeEmpty();
      expect(world.slot.writes).toBeEmpty();

      // Responses are advice only: never accepted as a controller plan or receipt.
      const controller = world.controller();
      expect((await controller.prepareProvision(step1.result)).state).toBe(
        "refused"
      );
      expect((await controller.prepareProbe(step1.result)).state).toBe(
        "refused"
      );
      expect((await controller.recheckRollout(step1.result)).state).toBe(
        "refused"
      );
      expect((await controller.beforeBuild(step1.result)).state).toBe(
        "refused"
      );

      // After build-record initialization -> repository-required.
      expect(await world.initializeBuild()).toEqual({ state: "initialized" });
      const step2 = await review();
      expect(step2.result).toEqual({ state: "repository-required" });
      expect(transport.writes).toBeEmpty();
      expect(world.slot.writes).toHaveLength(1);
      expect(world.registryWrites).toBeEmpty();

      // After empty managed repository creation -> image-required.
      expect((await world.createRegistry()).state).toBe("repository-created");
      const registryWritesAfterCreate = [...world.registryWrites];
      const step3 = await review();
      expect(step3.result).toEqual({ state: "image-required" });
      expect(transport.writes).toBeEmpty();
      expect(world.registryWrites).toEqual(registryWritesAfterCreate);

      // Claimed (in-flight) -> refused.
      const { claimed, verified } = await world.claim();
      expect(claimed.state).toBe("claimed");
      expect(verified.state).toBe("verified");
      expect((await review()).result).toEqual({
        state: "refused",
        reason: "build-in-flight",
      });
      expect(transport.writes).toBeEmpty();

      // Published & released -> refused.
      expect((await world.publish()).state).toBe("published");
      expect((await review()).result).toEqual({
        state: "refused",
        reason: "image-already-published",
      });
      expect(transport.writes).toBeEmpty();

      // Released slot with prior claim in history refuses even if image disappears.
      const savedImage = world.suite.images[world.desired.version.image_tag];
      world.slot.old.push(claimed.receipt.generation);
      delete world.suite.images[world.desired.version.image_tag];
      expect((await review()).result).toEqual({
        state: "refused",
        reason: "build-history-unverified",
      });
      world.slot.old.pop();
      world.suite.images[world.desired.version.image_tag] = savedImage;

      // Provisioned / installed preview refuses both without and with bindingJournalToken.
      const { result: provisioned } = await world.provision();
      expect(provisioned.state).toBe("publishing-configured");
      expect((await review()).result.state).toBe("refused");
      const installedHost = previewReviewHost(
        "initial-build",
        readerInput(
          {
            ...world.transport.options,
            bindingJournalToken:
              world.publication.provisioned.options.bindingJournalToken,
          },
          { request: transport.request }
        )
      );
      expect(await installedHost.command()).toEqual({
        state: "refused",
        reason: "controller-unconfigured",
      });
      expect(await installedHost.run()).toEqual({
        state: "refused",
        reason: "controller-unconfigured",
      });
      expect(installedHost.calls).toEqual({
        sessions: 0,
        closed: 0,
        pull: 0,
        requests: 0,
      });
      expect(transport.writes).toBeEmpty();
    }
  },
  timeout
);

const firstReviews = [
  ["initial-build", "approve", "build-record-required"],
  ["initial-provision", "publish", "initial-provision-required"],
] as const;

test.each(firstReviews)(
  "%s checks demand and reader inputs before discovery",
  async (choice, until, expected) => {
    const world = firstPublicationWorld(1, { installed: true });
    await publishFirstPreview(world, { until });
    const transport = observeTransport(world.transport.options.request);
    const baseInput = () =>
      readerInput(world.transport.options, { request: transport.request });

    // Mode off stops with zero I/O in both CLI host and job entry point.
    const idleEnv = { ...baseInput().env, WORKSPACE_PREVIEW_MODE: "off" };
    const idleHost = previewReviewHost(choice, {
      ...baseInput(),
      env: idleEnv,
    });
    expect(await idleHost.command()).toEqual({
      state: "refused",
      reason: "mode-off",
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

    // Stop before opening a database session when the PR needs no review.
    const quietPull = {
      ...world.pr,
      body: "## E2E flows\n- none\n",
      labels: [],
    };
    const movedPull = {
      ...world.pr,
      head: { ...world.pr.head, sha: sha("f") },
    };
    const prCases = [
      [[quietPull, quietPull], "skipped", "no-demand"],
      [[quietPull, world.pr, quietPull], "refused", "pr-changing"],
      [
        [
          { ...quietPull, body: "## E2E flows\n- unknown-flow\n" },
          { ...quietPull, body: "## E2E flows\n- unknown-flow\n" },
        ],
        "refused",
        "invalid-flows",
      ],
      [
        [
          { ...world.pr, state: "closed" },
          { ...world.pr, state: "closed" },
        ],
        "refused",
        "pr-closed",
      ],
      [
        [
          { ...world.pr, draft: true },
          { ...world.pr, draft: true },
        ],
        "refused",
        "pr-draft",
      ],
      [[movedPull, movedPull], "refused", "head-moved"],
      [[undefined, undefined], "refused", "pr-unreadable"],
    ] as const;
    for (const [samples, state, reason] of prCases) {
      let next = 0;
      const host = previewReviewHost(choice, {
        ...baseInput(),
        readPr: () => samples[next++],
      });
      expect(await host.command()).toEqual({ state, reason });
      expect(host.calls).toEqual({
        sessions: 0,
        closed: 0,
        requests: 0,
        pull: samples.length,
      });
    }
    expect(transport.calls).toBeEmpty();

    // Validate the argument and allowed readers before contacting GitHub.
    const host = previewReviewHost(choice, baseInput());
    for (const argv of [
      [],
      [choice, "extra"],
      ["initial"],
      ["provision"],
      ["deploy"],
    ]) {
      expect(await runPreviewReview(argv, host.settings, host.drivers)).toEqual(
        {
          state: "refused",
          reason: "controller-unconfigured",
        }
      );
    }
    expect(
      await runPreviewReview(
        [choice],
        new Proxy(host.settings, {}),
        host.drivers
      )
    ).toEqual({
      state: "refused",
      reason: "controller-unconfigured",
    });
    for (const extra of [
      { WORKSPACE_PREVIEW_CHANGE_READER: "" },
      {
        WORKSPACE_PREVIEW_PROGRESS_READER:
          host.settings.WORKSPACE_PREVIEW_APPROVAL_READER,
      },
      { WORKSPACE_PREVIEW_COORDINATOR_ENDPOINT: "0".repeat(64) },
      { WORKSPACE_PREVIEW_APPROVAL_WRITER: "unwanted" },
      { WORKSPACE_PREVIEW_BINDING_READER: "synthetic-extra-binding-reader" },
      { WORKSPACE_PREVIEW_BINDING_READER: undefined },
      { WORKSPACE_PREVIEW_DATABASE_URL: "postgresql://synthetic/db" },
      { WORKSPACE_PREVIEW_PLAN: JSON.stringify({ state: expected }) },
      { WORKSPACE_PREVIEW_PLAN: '{"state":"binding-recorded"}' },
      { HEAD_SHA: "unexpected" },
    ]) {
      expect((await host.command(extra)).state).toBe("refused");
    }
    expect(host.calls).toEqual({
      sessions: 0,
      closed: 0,
      pull: 0,
      requests: 0,
    });

    // A prior result cannot supply any part of the current review.
    let getterCalls = 0;
    const getter = {
      enumerable: true,
      get() {
        getterCalls += 1;
        return "unexpected";
      },
    };
    for (const extra of [
      {
        plan: {
          state: "binding-recorded",
          next: "reviewed-inspection",
          pr_number: 1,
          head_sha: sha("a"),
        },
      },
      { plan: { state: expected } },
      { review: [choice] },
      { prepared: { state: "prepared", action: "create" } },
      { database: { url: "postgresql://synthetic/target" } },
      { databaseUrl: "postgresql://synthetic/target" },
      { sendFrontend: () => new Response(null, { status: 200 }) },
      { acceptRuntimeBinding: () => true },
      { probe: () => true },
      { binding: { vercel_deployment_id: world.deploymentId } },
      { requested: { pr_number: 1, head_sha: sha("a") } },
      { receipt: { generation: "1" } },
      { decision: { state: "approved" } },
      { readPr: () => world.pr },
      { request: transport.request },
      { connectCoordinator: baseInput().connectCoordinator },
      { authorize: () => true },
      { approvalWriterToken: "extra" },
      { bindingJournalToken: "synthetic-extra-binding-reader" },
      { bindingJournalToken: undefined },
      { env: { ...baseInput().env, MALFORMED: "extra" } },
      {
        coordinator: {
          ...host.job.coordinator,
          expectedEndpoint: "0".repeat(64),
        },
      },
      {
        deploymentRequestToken: baseInput().receiptAccessToken,
      },
      {
        changeAccessToken: baseInput().progressAccessToken,
      },
      {
        credentials: {
          ...baseInput().credentials,
          EXTRA_SECRET: "stub-extra",
        },
      },
    ]) {
      const bad = previewReviewHost(choice, baseInput());
      Object.assign(bad.job, extra);
      expect((await bad.run()).state).toBe("refused");
      expect(bad.calls).toEqual({
        sessions: 0,
        closed: 0,
        pull: 0,
        requests: 0,
      });
    }
    // Missing spawnSync, extra driver, Proxy drivers/input, getter property.
    const noSpawn = previewReviewHost(choice, baseInput());
    const { spawnSync: _omit, ...withoutSpawn } = noSpawn.drivers;
    expect(await reviewPreviewJob(noSpawn.job, withoutSpawn)).toEqual({
      state: "refused",
      reason: "controller-unconfigured",
    });
    expect(
      await reviewPreviewJob(noSpawn.job, { ...noSpawn.drivers, extra: true })
    ).toEqual({
      state: "refused",
      reason: "controller-unconfigured",
    });
    expect(
      await reviewPreviewJob(noSpawn.job, new Proxy(noSpawn.drivers, {}))
    ).toEqual({
      state: "refused",
      reason: "controller-unconfigured",
    });
    expect(
      await reviewPreviewJob(new Proxy(noSpawn.job, {}), noSpawn.drivers)
    ).toEqual({
      state: "refused",
      reason: "controller-unconfigured",
    });
    expect(
      await reviewPreviewJob(
        Object.defineProperty({ ...noSpawn.job }, "plan", getter),
        noSpawn.drivers
      )
    ).toEqual({
      state: "refused",
      reason: "controller-unconfigured",
    });
    expect(getterCalls).toBe(0);
    expect(noSpawn.calls).toEqual({
      sessions: 0,
      closed: 0,
      pull: 0,
      requests: 0,
    });
    expect(transport.calls).toBeEmpty();

    // Settling PR proceeds cleanly once consecutive reads agree.
    const settled = [quietPull, world.pr, world.pr];
    const settling = previewReviewHost(choice, {
      ...baseInput(),
      readPr: () => settled.shift() ?? world.pr,
    });
    expect(await settling.command()).toEqual({ state: expected });
    expect(settled).toBeEmpty();
    expect(transport.writes).toBeEmpty();
  },
  timeout
);

test.each(firstReviews)(
  "%s requires a live human review and trusted first attempt",
  async (choice, until, expected) => {
    const world = firstPublicationWorld(1, { installed: true });
    await publishFirstPreview(world, { until });

    let approvalOverride: (() => Response) | undefined;
    const transport = observeTransport(
      world.transport.options.request,
      (call: TransportCall) => {
        if (
          call.host === "api.github.com" &&
          call.path.endsWith("/approvals") &&
          approvalOverride
        ) {
          return approvalOverride();
        }
        return undefined;
      }
    );
    const input = (
      overrides: { env?: Record<string, string | undefined> } = {}
    ) =>
      readerInput(world.transport.options, {
        request: transport.request,
        ...overrides,
      });

    // Without live human approval, request still sees binding-recorded, but both first deployment reviews refuse.
    for (const reply of [
      () => Response.json([]),
      () =>
        Response.json([
          {
            state: "rejected",
            user: { type: "User", id: 11 },
            environments: [{ name: "workspace-backend-preview", id: 33 }],
          },
        ]),
      () =>
        Response.json([
          {
            state: "approved",
            user: { type: "User", id: 999 },
            environments: [{ name: "workspace-backend-preview", id: 33 }],
          },
        ]),
      () => new Response(null, { status: 503 }),
    ]) {
      approvalOverride = reply;
      expect(await previewReviewHost("request", input()).command()).toEqual({
        state: "binding-recorded",
        next: "reviewed-inspection",
        pr_number: 1,
        head_sha: sha("a"),
      });
      expect(await previewReviewHost(choice, input()).command()).toEqual({
        state: "refused",
        reason: "controller-unverified",
      });
    }
    approvalOverride = undefined;

    // Workflow SHA matching head SHA or rerun attempt > 1 refuses.
    const head = world.desired.version.head_sha;
    for (const fields of [
      { GITHUB_SHA: head, GITHUB_WORKFLOW_SHA: head },
      { GITHUB_RUN_ATTEMPT: "2" },
    ]) {
      const env = { ...world.transport.options.env, ...fields };
      expect(await previewReviewHost(choice, input({ env })).command()).toEqual(
        {
          state: "refused",
          reason: "controller-unverified",
        }
      );
    }

    // With live human review restored, the selected review succeeds.
    expect(await previewReviewHost(choice, input()).command()).toEqual({
      state: expected,
    });
    expect(transport.writes).toBeEmpty();
  },
  timeout
);

test.each(
  firstReviews.flatMap(([choice, until, expected]) =>
    (
      ["origin", "deployment", "branch", "database", "review", "lease"] as const
    ).map((change) => [choice, change, until, expected] as const)
  )
)(
  "%s rechecks the %s after the last deployment history read",
  async (choice, change, until, expected) => {
    const world = firstPublicationWorld(1, { installed: true });
    await publishFirstPreview(world, { until });
    const preview = world.desired;
    const history = previewChangeKey(
      preview.environment_id,
      preview.version.head_sha
    );
    let expired = false;
    let observe: ((call: TransportCall) => void) | undefined;
    const transport = observeTransport(
      world.transport.options.request,
      (call: TransportCall) => {
        observe?.(call);
        if (
          expired &&
          change === "review" &&
          call.host === "api.github.com" &&
          call.path.endsWith("/approvals")
        ) {
          return Response.json([]);
        }
      }
    );
    const review = () =>
      previewReviewHost(
        choice,
        readerInput(world.transport.options, { request: transport.request })
      ).command();
    expect(await review()).toEqual({ state: expected });
    observe = onLastRead(transport.calls, versionsOf(history), () => {
      expired = true;
      const branch = world.approvals().approvals[0].neon_branch_id;
      const integration = world.world;
      const deployment = integration.deployments.get(world.deploymentId);
      if (change === "origin") {
        // Keep both providers in agreement on the new URL, with no change to the ID.
        deployment.url = "workspace-pr1-replacement.vercel.app";
        const record = integration.githubDeployments.at(-1);
        integration.statuses.get(record.id)[0].environment_url =
          `https://${deployment.url}`;
      } else if (change === "deployment") {
        integration.deployments.delete(world.deploymentId);
        deployment.id = integrationDeploymentId(1, sha("b"));
        integration.deployments.set(deployment.id, deployment);
      } else if (change === "branch") {
        const replacement = "br-pr-1-replaced";
        const current = integration.branches.get(branch);
        const endpoints = integration.endpoints.get(branch);
        integration.branches.delete(branch);
        integration.endpoints.delete(branch);
        integration.branches.set(replacement, { ...current, id: replacement });
        endpoints[0].branch_id = replacement;
        integration.endpoints.set(replacement, endpoints);
      } else if (change === "database") {
        Object.assign(world.world.endpoints.get(branch)[0], {
          id: "ep-replaced",
          host: "ep-replaced.eu-central-1.aws.neon.tech",
        });
      } else if (change === "lease") {
        world.lease.acquired = false;
      }
    });
    const result = await review();
    expect(expired).toBe(true);
    expect(transport.writes).toBeEmpty();
    expect(result).toEqual({
      state: "refused",
      reason: change === "lease" ? "plan-stale" : "checkpoint-stale",
    });
  },
  timeout
);

test.each(firstReviews)(
  "%s requires the original deployment and unchanged approval history",
  async (choice, until, expected) => {
    const build = choice === "initial-build";
    const bindingFailure = build ? "binding-changed" : "evidence-unknown";
    const world = firstPublicationWorld(1, { installed: true });
    await publishFirstPreview(world, { until });
    const envId = world.desired.environment_id;
    const head = world.desired.version.head_sha;
    const reqKey = deploymentRequestKey(envId, head);
    const confKey = deploymentConfirmationKey(envId, head);
    const otherHead = sha("b");
    const otherReqKey = deploymentRequestKey(envId, otherHead);
    const otherConfKey = deploymentConfirmationKey(envId, otherHead);
    const receiptKey = drainReceiptKey(envId);
    const receiptConfKey = drainConfirmationKey(envId);
    const changeKey = previewChangeKey(envId, head);
    const progressKey = rolloutProgressKey(
      envId,
      head,
      rolloutProgressSteps[0]
    );

    let hook: ((call: TransportCall) => Response | undefined) | undefined;
    const transport = observeTransport(
      world.transport.options.request,
      (call: TransportCall) => hook?.(call)
    );
    const runInspection = () =>
      previewReviewHost(
        choice,
        readerInput(world.transport.options, { request: transport.request })
      ).command();

    // Baseline succeeds and captures read pattern for mid-flight drift hooks.
    expect(await runInspection()).toEqual({
      state: expected,
    });
    const baselineReads: TransportCall[] = transport.calls.slice();

    const declined = async (reason?: string) => {
      const result = await runInspection();
      assertSafeInitialBuildOutcome(result);
      expect(result.state).toBe("refused");
      if (reason !== undefined) expect(result.reason).toBe(reason);
      expect(transport.writes).toBeEmpty();
    };

    const reqEntry = world.journal.at(reqKey);
    const confEntry = world.journal.at(confKey);
    const savedReq = reqEntry.live;
    const savedConf = confEntry.live;

    // Pre-controller / unconfirmed deployment (both journal keys unused) refuses.
    reqEntry.live = undefined;
    confEntry.live = undefined;
    await declined("deployment-unverified");
    reqEntry.live = savedReq;
    confEntry.live = savedConf;

    // Partial deployment journal (only request or only confirmation) refuses.
    for (const entry of [reqEntry, confEntry]) {
      const saved = entry.live;
      entry.live = undefined;
      await declined("deployment-unverified");
      entry.live = saved;
    }

    // Mismatched deployment_id in confirmation vs approval row refuses.
    const parsedConf = JSON.parse(new TextDecoder().decode(savedConf.bytes));
    confEntry.live = {
      ...savedConf,
      bytes: new TextEncoder().encode(
        JSON.stringify({ ...parsedConf, deployment_id: "dpl_other999" })
      ),
    };
    await declined("approval-unverified");
    confEntry.live = savedConf;

    // Replacement / second head in deployment history (request, confirmation, or soft-deleted) refuses.
    world.journal.at(otherReqKey).live = {
      generation: "801",
      bytes: new TextEncoder().encode("{}"),
    };
    await declined("deployment-unverified");
    world.journal.at(otherReqKey).live = undefined;

    world.journal.at(otherConfKey).live = {
      generation: "802",
      bytes: new TextEncoder().encode("{}"),
    };
    await declined("deployment-unverified");
    world.journal.at(otherConfKey).live = undefined;

    world.journal.at(otherReqKey).softDeleted.push("803");
    await declined("deployment-unverified");
    world.journal.at(otherReqKey).softDeleted.length = 0;

    reqEntry.noncurrent.push({ generation: "804" });
    await declined("deployment-unverified");
    reqEntry.noncurrent.length = 0;

    confEntry.softDeleted.push("805");
    await declined("deployment-unverified");
    confEntry.softDeleted.length = 0;

    // Closure drain receipt or soft-deleted confirmation refuses.
    world.journal.at(receiptKey).live = {
      generation: "811",
      bytes: new TextEncoder().encode("{}"),
    };
    await declined("closure-unverified");
    world.journal.at(receiptKey).live = undefined;

    world.journal.at(receiptConfKey).softDeleted.push("812");
    await declined("closure-unverified");
    world.journal.at(receiptConfKey).softDeleted.length = 0;

    // Change or rollout progress history refuses.
    for (const key of [changeKey, progressKey]) {
      hook = (call) => {
        if (call.host === "storage.googleapis.com" && call.prefix === key) {
          return Response.json({
            items: [
              {
                bucket: "deskohub-workspace-sandbox-preview-environments-state",
                name: key,
                generation: "901",
              },
            ],
          });
        }
        return undefined;
      };
      await declined("deployment-unverified");
      hook = undefined;
    }

    // Read errors never infer missing history.
    const readErrorPredicates: Array<
      [string, (call: TransportCall) => boolean, string | undefined]
    > = [
      [
        "deployment request history listing",
        (call) =>
          call.host === "storage.googleapis.com" &&
          call.prefix === `preview-deployment-requests/v1/${envId}/`,
        "deployment-unverified",
      ],
      [
        "deployment confirmation history listing",
        (call) =>
          call.host === "storage.googleapis.com" &&
          call.prefix === `preview-deployment-confirmations/v1/${envId}/`,
        "deployment-unverified",
      ],
      [
        "change history listing",
        (call) =>
          call.host === "storage.googleapis.com" && call.prefix === changeKey,
        "deployment-unverified",
      ],
      [
        "rollout progress listing",
        (call) =>
          call.host === "storage.googleapis.com" && call.prefix === progressKey,
        "deployment-unverified",
      ],
      [
        "closure history listing",
        (call) =>
          call.host === "storage.googleapis.com" &&
          (call.prefix === receiptKey || call.prefix === receiptConfKey),
        "closure-unverified",
      ],
      [
        "approval ledger read",
        (call) =>
          call.host === "storage.googleapis.com" &&
          call.path.includes("preview-approvals"),
        "approval-unverified",
      ],
      [
        "Neon branch read",
        (call) =>
          call.host === "console.neon.tech" && call.path.includes("/branches"),
        bindingFailure,
      ],
    ];
    if (build) {
      readErrorPredicates.push([
        "build record history listing",
        (call) =>
          call.host === "storage.googleapis.com" &&
          call.prefix === world.candidate.entry.name,
        "build-history-unverified",
      ]);
    }
    for (const [, match, reason] of readErrorPredicates) {
      hook = (call) =>
        match(call) ? new Response(null, { status: 503 }) : undefined;
      await declined(reason);
      hook = undefined;
    }

    // Invalidate the plan during the final checks for this request.
    const ledgerMetadata = ({ host, path, media }: TransportCall) =>
      host === "storage.googleapis.com" &&
      path.includes("preview-approvals") &&
      !media;
    const originalLedgerVersions = structuredClone(world.ledger.versions);
    hook = onLastRead(baselineReads, ledgerMetadata, () => {
      world.ledger.put(world.ledger.live().bytes);
    });
    await declined("checkpoint-stale");
    world.ledger.versions.splice(
      0,
      world.ledger.versions.length,
      ...originalLedgerVersions
    );

    hook = onLastRead(baselineReads, versionsOf(receiptKey), () => {
      world.journal.at(receiptKey).live = {
        generation: "820",
        bytes: new TextEncoder().encode("{}"),
      };
    });
    await declined("checkpoint-stale");
    world.journal.at(receiptKey).live = undefined;

    const originalBody = world.pr.body;
    hook = onLastRead(baselineReads, ledgerMetadata, () => {
      world.pr.body = "## E2E flows\n- account\n";
    });
    await declined("checkpoint-stale");
    world.pr.body = originalBody;

    world.lease.acquired = false;
    await declined("controller-unverified");
    world.lease.acquired = true;

    hook = onLastRead(baselineReads, ledgerMetadata, () => {
      world.lease.acquired = false;
    });
    await declined("checkpoint-stale");
    world.lease.acquired = true;

    const buildRecord = build
      ? versionsOf(world.candidate.entry.name)
      : (call: TransportCall) =>
          call.host === "storage.googleapis.com" &&
          call.path.includes(encodeURIComponent(world.candidate.entry.name));
    hook = onLastRead(baselineReads, buildRecord, () => {
      world.journal.at(otherReqKey).live = {
        generation: "821",
        bytes: new TextEncoder().encode("{}"),
      };
    });
    await declined("plan-stale");
    world.journal.at(otherReqKey).live = undefined;

    // Replacement Neon branch at the same preview branch name refuses.
    const approvedRow = world.approvals().approvals[0];
    const savedBranch = world.world.branches.get(approvedRow.neon_branch_id);
    world.world.branches.delete(approvedRow.neon_branch_id);
    world.world.branches.set("br-replacement-1", {
      ...savedBranch,
      id: "br-replacement-1",
    });
    await declined(bindingFailure);
    world.world.branches.delete("br-replacement-1");
    world.world.branches.set(approvedRow.neon_branch_id, savedBranch);
    hook = undefined;

    // Clean baseline still recovers once all synthetic faults are cleared.
    expect(await runInspection()).toEqual({
      state: expected,
    });

    // Later push after publication refuses both before and after head B deployment confirmation.
    const [original, sibling] = firstPreviewPair({ installed: false });
    await publishPreviewPair([original, sibling]);
    const pushHead = sha("b");
    const pushDeploymentId = integrationDeploymentId(1, pushHead);
    const next = requestForPush(
      original.suite,
      original.publication.provisioned.options,
      pushHead,
      1,
      original.journal
    );
    next.hooks.deploymentId = pushDeploymentId;
    const pushTransport = observeTransport(next.options.request);
    const pushReview = () =>
      previewReviewHost(
        choice,
        readerInput(next.options, { request: pushTransport.request })
      ).command();

    expect(await pushReview()).toEqual({
      state: "refused",
      reason: "approval-unverified",
    });

    const pushRequestProposal = await previewReviewHost(
      "request",
      readerInput(next.options, { request: pushTransport.request })
    ).command();
    expect(pushRequestProposal.state).toBe("request-frontend");
    expect(pushRequestProposal.kind).toBe("push");
    next.reviews[0] = pushRequestProposal.comment;
    expect(await createRequestedFrontend(next.submit)).toEqual({
      state: "requested",
      deployment_id: pushDeploymentId,
    });
    original.integrate({ deploymentId: pushDeploymentId });
    expect(await pushReview()).toEqual({
      state: "refused",
      reason: "approval-unverified",
    });

    // Even if the ledger row were updated to head B, the second head is still refused (never an initial deployment).
    const currentLedger = original.approvals();
    const updatedApprovals = currentLedger.approvals.map(
      (row: Record<string, string>) =>
        row.pr_number === "1"
          ? {
              ...row,
              head_sha: pushHead,
              vercel_deployment_id: pushDeploymentId,
            }
          : row
    );
    original.ledger.put(
      new TextEncoder().encode(
        JSON.stringify({
          schema: currentLedger.schema,
          repository_id: currentLedger.repository_id,
          approvals: updatedApprovals,
        })
      )
    );
    expect(await pushReview()).toEqual({
      state: "refused",
      reason: "deployment-unverified",
    });
    expect(pushTransport.writes).toBeEmpty();
    expect(transport.writes).toBeEmpty();
  },
  timeout
);

import { expect, test } from "bun:test";
import {
  previewFrontendGrantLogicalId,
  previewQueueTopics,
  previewServiceInvokerLogicalIds,
} from "@deskohub/workspace-cloud-run/preview-environment";

import { previewAction } from "./preview-environment.test-utils";
import {
  onLastRead,
  type TransportCall,
  versionsOf,
} from "./preview-review-observations.test-utils";

const { planPreviewAdmission } = await import(
  new URL("./plan-preview-admission.mjs", import.meta.url).href
);
const { openShutdownReaderInput, observeTransport } = await import(
  new URL("./preview-review.test-utils.mjs", import.meta.url).href
);
const { assertSafeAdmissionOutcome, rejectedAdmissionCases } = await import(
  new URL("./plan-preview-admission.test-utils.mjs", import.meta.url).href
);
const { firstPreviewClosure } = await import(
  new URL("./first-preview-shutdown.test-utils.mjs", import.meta.url).href
);
const { initialServiceSandbox } = await import(
  new URL("./initial-service-deploy.test-utils.mjs", import.meta.url).href
);
const { drainStorageFixture } = await import(
  new URL("./preview-drain.test-utils.mjs", import.meta.url).href
);
const { closingOptions, publishForDrain } = await import(
  new URL("./preview-shutdown.test-utils.mjs", import.meta.url).href
);
const { retirePreviewQueue } = await import(
  new URL("./retire-preview-queue.mjs", import.meta.url).href
);
const { closePreviewApi, withdrawPreviewFrontend } = await import(
  new URL("./stop-preview-admission.mjs", import.meta.url).href
);
const { preparingShutdown } = await import(
  new URL("./updated-shutdown.test-utils.mjs", import.meta.url).href
);
const { setup } = await previewAction("provider-inventory.test-utils");
const { queueName } = await previewAction("queue.test-utils");
const { previewStagePrefix } = await previewAction("preview-state");
const { buildRecordKey } = await previewAction("build-record");
const { publishedScope } = await previewAction("completed-rollout");
const { sampleOpenAdmission } = await previewAction("closure-controller");
const { openAdmissionReadScope, prepareScopedRetirement } = await previewAction(
  "queue-retirement-controller"
);

async function createStandaloneSandboxFixture() {
  const mock = initialServiceSandbox();
  const suite = setup();
  const run = mock.forPr(suite, 1);
  await publishForDrain(run);
  const pr = suite.world.prs.get(1);
  const storage = drainStorageFixture(
    run,
    pr,
    run.desired,
    closingOptions(run)
  );
  return { mock, suite, run, pr, storage };
}

test.each([
  ["standalone", false],
  ["installed", true],
])(
  "%s previews keep pending callbacks while the review follows admission withdrawal",
  async (_, installed) => {
    const closure = await firstPreviewClosure({ installed });
    const { options, desired, original } = closure;
    const tasks = original.mock.sandbox.queues.tasks;
    const queue = queueName(desired, previewQueueTopics[0]);
    tasks.set(queue, { tasks: [{}] });

    let baseline: TransportCall[] = [];
    const inspectReadOnly = async (
      onRead?: (call: TransportCall) => Response | undefined
    ) => {
      const writesBefore = original.mock.writes.length;
      const transport = observeTransport(options.request, onRead);
      baseline = transport.calls;
      const result = await planPreviewAdmission(
        openShutdownReaderInput(options, { request: transport.request })
      );
      assertSafeAdmissionOutcome(result);
      expect(transport.writes).toEqual([]);
      expect(original.mock.writes).toHaveLength(writesBefore);
      return result;
    };

    expect(await inspectReadOnly()).toEqual({ state: "withdraw-frontend" });

    if (installed) {
      const withoutBinding = openShutdownReaderInput(options);
      delete withoutBinding.bindingJournalToken;
      const transport = observeTransport(options.request);
      const missingBinding = await planPreviewAdmission({
        ...withoutBinding,
        request: transport.request,
      });
      assertSafeAdmissionOutcome(missingBinding);
      expect(missingBinding.state).toBe("unknown");
      expect(transport.writes).toEqual([]);
    }

    expect(await withdrawPreviewFrontend(options)).toEqual({
      state: "frontend-withdrawn",
    });
    expect(await inspectReadOnly()).toEqual({ state: "close-api" });

    expect(await closePreviewApi(options)).toEqual({ state: "api-closed" });
    expect(await inspectReadOnly()).toEqual({ state: "review-drain" });

    if (installed) {
      // Pending callbacks still use this deployment after API admission closes.
      const { record } = closure.journey.publication.provisioned;
      const secret = original.mock.sandbox.secrets.get(record.identity.name);
      const version = secret.versions.versions[0];
      const saved = version.etag;
      const changed = await inspectReadOnly(
        onLastRead(baseline, versionsOf(closure.confirmationKey), () => {
          version.etag = '"changed"';
        })
      );
      expect(version.etag).not.toBe(saved);
      version.etag = saved;
      expect(changed.state).toBe("unknown");
    }

    // Once a queue publisher grant is retired, admission planning must refuse.
    tasks.delete(queue);
    expect(await retirePreviewQueue(options)).toEqual({
      state: "enqueue-revoked",
      topic: previewQueueTopics[0],
    });
    expect((await inspectReadOnly()).state).toBe("unknown");

    // Closed PRs are outside open admission review.
    await closure.close();
    expect((await inspectReadOnly()).state).toBe("unknown");
  },
  60000
);

test("stop-preview-admission sandbox supports backlog transitions, wait on build-owned, alert on retired database, and rejects prior drain history", async () => {
  const { mock, storage } = await createStandaloneSandboxFixture();
  const { options, desired } = storage;
  const tasks = mock.sandbox.queues.tasks;
  const queue = queueName(desired, previewQueueTopics[0]);
  tasks.set(queue, { tasks: [{}] });

  const plan = async (
    onCall?: (
      call: TransportCall
    ) => Response | Promise<Response | undefined> | undefined
  ) => {
    const writesBefore = mock.writes.length;
    const transport = observeTransport(options.request, onCall);
    const result = await planPreviewAdmission(
      openShutdownReaderInput(options, { request: transport.request })
    );
    assertSafeAdmissionOutcome(result);
    expect(transport.writes).toEqual([]);
    expect(mock.writes).toHaveLength(writesBefore);
    return result;
  };

  expect(await plan()).toEqual({ state: "withdraw-frontend" });
  expect(await withdrawPreviewFrontend(options)).toEqual({
    state: "frontend-withdrawn",
  });
  expect(await plan()).toEqual({ state: "close-api" });
  expect(await closePreviewApi(options)).toEqual({ state: "api-closed" });
  expect(await plan()).toEqual({ state: "review-drain" });

  // Active build claim produces wait/build-owned when database is present.
  const encodedBuildKey = encodeURIComponent(
    buildRecordKey(desired.environment_id)
  );
  const ownedResult = await plan(async (call) => {
    if (
      call.host === "storage.googleapis.com" &&
      call.media &&
      call.path.endsWith(`/${encodedBuildKey}`)
    ) {
      const live = await options.request(
        `https://${call.host}${call.path}?alt=media`,
        {
          method: "GET",
          headers: { Authorization: `Bearer ${options.sandboxAccessToken}` },
        }
      );
      const body = await live.json();
      return Response.json(
        {
          ...body,
          owner: {
            run_id: options.env.GITHUB_RUN_ID,
            run_attempt: "1",
            workflow_sha: options.env.GITHUB_WORKFLOW_SHA,
            head_sha: desired.version.head_sha,
          },
        },
        { headers: live.headers }
      );
    }
    return undefined;
  });
  expect(ownedResult).toEqual({ state: "wait", reason: "build-owned" });

  // Retired database with pending work preserves alert/database-retired-with-work
  // both on initial observation and when the branch disappears mid-scan.
  const retiredBranchResponse = (call: TransportCall) => {
    if (call.host !== "console.neon.tech") return undefined;
    if (call.path.endsWith("/branches")) {
      return Response.json({ branches: [], pagination: {} });
    }
    return Response.json(
      { code: "BRANCH_NOT_FOUND", message: "branch not found" },
      { status: 404 }
    );
  };
  expect(await plan(retiredBranchResponse)).toEqual({
    state: "alert",
    reason: "database-retired-with-work",
  });

  let neonReads = 0;
  expect(
    await plan((call) => {
      if (call.host === "console.neon.tech") {
        neonReads += 1;
        if (neonReads >= 3) return retiredBranchResponse(call);
      }
      return undefined;
    })
  ).toEqual({
    state: "alert",
    reason: "database-retired-with-work",
  });

  // Any drain receipt or confirmation history (even soft-deleted) refuses.
  const softDeleted = {
    generation: "1",
    state: "soft-deleted",
    timeCreated: "2026-01-01T00:00:00.000Z",
    timeDeleted: "2026-01-01T00:00:01.000Z",
    bytes: new TextEncoder().encode("{}"),
  };
  storage.record.versions.push(softDeleted);
  expect((await plan()).state).toBe("unknown");
  storage.record.versions.pop();

  storage.confirmation.versions.push(softDeleted);
  expect((await plan()).state).toBe("unknown");
  storage.confirmation.versions.pop();
}, 40000);

test("updated standalone preview supports admission planning with paired journals and rejects missing journals", async () => {
  const clean = await preparingShutdown();
  const stage = clean();
  const { options, backlog, writes } = stage;
  backlog(true);

  const plan = async (omitChangeJournals = false) => {
    const writesBefore = writes.length;
    const transport = observeTransport(options.request);
    const input = openShutdownReaderInput(options, {
      request: transport.request,
    });
    if (omitChangeJournals) {
      delete input.changeAccessToken;
      delete input.progressAccessToken;
    }
    const result = await planPreviewAdmission(input);
    assertSafeAdmissionOutcome(result);
    expect(transport.writes).toEqual([]);
    expect(writes).toHaveLength(writesBefore);
    return result;
  };

  expect((await plan(true)).state).toBe("unknown");
  expect(await plan()).toEqual({ state: "withdraw-frontend" });

  expect(await withdrawPreviewFrontend(options)).toEqual({
    state: "frontend-withdrawn",
  });
  expect(await plan()).toEqual({ state: "close-api" });

  expect(await closePreviewApi(options)).toEqual({ state: "api-closed" });
  expect(await plan()).toEqual({ state: "review-drain" });
}, 120000);

test("unreadable, partial, mismatched, drifting, unreviewed, unleased, or unready-deployment inventory is refused without inferring absence", async () => {
  const { mock, run, storage } = await createStandaloneSandboxFixture();
  const { options, desired } = storage;
  const stagePrefix = previewStagePrefix(desired.environment_id);

  const plan = async (
    onCall?: (call: TransportCall) => Response | undefined
  ) => {
    const writesBefore = mock.writes.length;
    const transport = observeTransport(options.request, onCall);
    const result = await planPreviewAdmission(
      openShutdownReaderInput(options, { request: transport.request })
    );
    assertSafeAdmissionOutcome(result);
    expect(transport.writes).toEqual([]);
    expect(mock.writes).toHaveLength(writesBefore);
    return result;
  };

  // Unreadable stage listing must never infer frontend or API absence.
  const failedListing = await plan((call) => {
    if (
      call.host === "storage.googleapis.com" &&
      call.prefix === stagePrefix &&
      call.method === "GET"
    ) {
      return Response.json({ error: { code: 500 } }, { status: 500 });
    }
    return undefined;
  });
  expect(failedListing.state).toBe("unknown");

  // Partial/truncated listing (nextPageToken) refuses.
  const truncatedListing = await plan((call) => {
    if (
      call.host === "storage.googleapis.com" &&
      call.prefix === stagePrefix &&
      call.method === "GET"
    ) {
      return Response.json({
        items: [
          {
            name: `${stagePrefix}${previewServiceInvokerLogicalIds.api}.json`,
            generation: "1",
          },
        ],
        nextPageToken: "more",
      });
    }
    return undefined;
  });
  expect(truncatedListing.state).toBe("unknown");

  // Extra row (active __lease__) refuses.
  const leaseKey = `${stagePrefix}__lease__.json`;
  mock.storage.objects.set(leaseKey, {
    generation: "99",
    text: JSON.stringify({
      token: "active",
      expiresAt: Date.now() + 60_000,
    }),
  });
  expect((await plan()).state).toBe("unknown");
  mock.storage.objects.delete(leaseKey);

  // Impossible row inventory (frontend grant present, API invoker row absent) refuses.
  const apiGrantKey = `${stagePrefix}${previewServiceInvokerLogicalIds.api}.json`;
  const savedApiGrant = mock.storage.objects.get(apiGrantKey);
  mock.storage.objects.delete(apiGrantKey);
  expect((await plan()).state).toBe("unknown");
  mock.storage.objects.set(apiGrantKey, savedApiGrant);

  // Mismatched row inventory vs live policy (frontend row absent while live IAM still bound) refuses.
  const frontendGrantKey = `${stagePrefix}${previewFrontendGrantLogicalId}.json`;
  const savedFrontendGrant = mock.storage.objects.get(frontendGrantKey);
  mock.storage.objects.delete(frontendGrantKey);
  expect((await plan()).state).toBe("unknown");
  mock.storage.objects.set(frontendGrantKey, savedFrontendGrant);

  // Missing human reviewer approval refuses.
  const unreviewed = await plan((call) => {
    if (call.host === "api.github.com" && call.path.endsWith("/approvals")) {
      return Response.json([]);
    }
    return undefined;
  });
  expect(unreviewed.state).toBe("unknown");

  // Unready Vercel deployment refuses.
  const unreadyDeployment = await plan((call) => {
    if (
      call.host === "api.vercel.com" &&
      call.path.startsWith("/v13/deployments/")
    ) {
      return Response.json({ readyState: "ERROR" });
    }
    return undefined;
  });
  expect(unreadyDeployment.state).toBe("unknown");

  // Lost branch lease refuses.
  run.lease.acquired = false;
  expect((await plan()).state).toBe("unknown");
  run.lease.acquired = true;

  const baseline: TransportCall[] = [];
  expect(
    (
      await plan((call) => {
        baseline.push(call);
        return undefined;
      })
    ).state
  ).toBe("withdraw-frontend");
  const drifting = await plan(
    onLastRead(
      baseline,
      (call) =>
        call.host === "storage.googleapis.com" && call.prefix === stagePrefix,
      () => {
        mock.storage.objects.delete(frontendGrantKey);
      }
    )
  );
  expect(mock.storage.objects.has(frontendGrantKey)).toBe(false);
  mock.storage.objects.set(frontendGrantKey, savedFrontendGrant);
  expect(drifting.state).toBe("unknown");
}, 40000);

test("extraneous, malformed, proxy, or off-mode inputs are rejected before any I/O", async () => {
  const { storage } = await createStandaloneSandboxFixture();
  for (const item of rejectedAdmissionCases(storage.options, storage.desired)) {
    const result = await planPreviewAdmission(item.input);
    assertSafeAdmissionOutcome(result);
    expect(result.state).toBe("unknown");
    expect(item.calls).toEqual([]);
    expect(item.coordinatorCalls()).toBe(0);
  }
}, 30000);

test("read-only admission scope cannot authorize a mutating retirement transition", async () => {
  const { mock, storage } = await createStandaloneSandboxFixture();
  const { options } = storage;
  const writesBefore = mock.writes.length;
  const context = openShutdownReaderInput(options);
  const snapshot = await sampleOpenAdmission(context);
  expect(snapshot.state).toBe("planned");

  const readScope = openAdmissionReadScope(context, snapshot);
  expect(readScope).toBeDefined();
  expect("action" in readScope).toBe(false);
  expect("stopTarget" in readScope).toBe(false);

  const published = await publishedScope(context, readScope, snapshot.build);
  const observe = () => sampleOpenAdmission(context);

  expect(
    (await prepareScopedRetirement(readScope, snapshot, observe)).state
  ).toBe("unknown");
  expect(
    (
      await prepareScopedRetirement(
        { ...readScope, action: "frontend" },
        snapshot,
        observe
      )
    ).state
  ).toBe("unknown");
  expect(
    (
      await prepareScopedRetirement(
        { ...published, action: "api" },
        snapshot,
        observe
      )
    ).state
  ).toBe("unknown");
  expect(mock.writes).toHaveLength(writesBefore);
}, 30000);

import { expect, test } from "bun:test";
import {
  previewEnvironmentSecretId,
  previewSandboxProject,
} from "@deskohub/workspace-cloud-run/preview-environment";
import { sandboxServiceAccount } from "../config/stack-config.test-utils";
import { previewAction } from "./preview-environment.test-utils";
import type { TransportCall } from "./preview-review-observations.test-utils";

const {
  databasePin,
  expectObservedShape,
  expectRefusedShape,
  expectSkippedShape,
  expectZeroIo,
  installedReviewFixture,
  installedReviewHost,
} = await import(
  new URL("./review-installed-preview.test-utils.mjs", import.meta.url).href
);

const { reviewPreviewJob } = await import(
  new URL("./review-preview-job.mjs", import.meta.url).href
);
const { reviewInstalledPreview, reviewInstalledPreviewJob } = await import(
  new URL("./review-installed-preview.mjs", import.meta.url).href
);
const {
  firstPreviewPair,
  firstPublicationWorld,
  publishFirstPreview,
  publishPreviewPair,
} = await import(
  new URL("./first-preview-publication.test-utils.mjs", import.meta.url).href
);
const { isPreviewMetadataRead } = await import(
  new URL("./preview-review.test-utils.mjs", import.meta.url).href
);
const { approvalRecordBytes } = await previewAction("approval-record");
const { deploymentBindingKey } = await previewAction(
  "deployment-binding-journal"
);
const { drainReceiptKey } = await previewAction("drain-record");
const { previewRecordStateKey } = await previewAction("preview-state");
const { sha } = await previewAction("provider-inventory.test-utils");

const timeout = 240_000;
const writerRoles = new Set([
  "state",
  "container",
  "grant",
  "version",
  "journal",
]);

type RecordCall = { role: string; method: string; host: string; path: string };
type PublishedWorld = Awaited<
  ReturnType<typeof publishPreviewPair>
>["original"];

const installedSecret = (world: PublishedWorld) =>
  world.sandbox.sandbox.secrets.get(
    world.publication.provisioned.record.identity.name
  );

test(
  "observes independent installed previews around one frontend GET and refuses standalone publication",
  async () => {
    const { original, sibling } = await publishPreviewPair(
      firstPreviewPair({ installed: true })
    );
    const ownRecord = original.publication.provisioned.record;
    const siblingRecord = sibling.publication.provisioned.record;
    const beforeWrites = original.sandbox.writes.length;
    const ownCallsBefore = ownRecord.calls.length;
    const siblingCallsBefore = siblingRecord.calls.length;

    const firstFixture = installedReviewFixture(original);
    const secondFixture = installedReviewFixture(sibling);

    const one = installedReviewHost(firstFixture);
    const two = installedReviewHost(secondFixture);
    const [first, second] = await Promise.all([
      reviewInstalledPreviewJob(one.job, one.drivers),
      reviewInstalledPreviewJob(two.job, two.drivers),
    ]);
    for (const host of [one, two]) {
      expect(host.calls.pull).toBeGreaterThan(1);
      expect(host.calls.sessions).toBeGreaterThan(0);
      expect(host.calls.closed).toBe(host.calls.sessions);
    }

    expectObservedShape(first, {
      pr_number: 1,
      head_sha: original.desired.version.head_sha,
      flows: "admin",
      run_e2e: true,
    });
    expectObservedShape(second, {
      pr_number: 2,
      head_sha: sibling.desired.version.head_sha,
      flows: "admin",
      run_e2e: true,
    });
    expect(first.generation).not.toBe(second.generation);
    expect(firstFixture.calls.probes).toBe(1);
    expect(secondFixture.calls.probes).toBe(1);
    expect(firstFixture.transport.writes).toBeEmpty();
    expect(secondFixture.transport.writes).toBeEmpty();
    expect(original.sandbox.writes).toHaveLength(beforeWrites);

    for (const [record, start] of [
      [ownRecord, ownCallsBefore],
      [siblingRecord, siblingCallsBefore],
    ] as const) {
      const later: RecordCall[] = record.calls.slice(start);
      expect(later.some((call) => call.role === "viewer")).toBe(true);
      expect(later.every(isPreviewMetadataRead)).toBe(true);
      expect(later.some((call) => writerRoles.has(call.role))).toBe(false);
      expect(record.rejected).toBeEmpty();
    }

    // Snapshot is captured before the first await: mutating input synchronously after call has no effect.
    const mutationFixture = installedReviewFixture(original);
    const pending = reviewInstalledPreview(mutationFixture.input);
    mutationFixture.input.database.version = "99";
    mutationFixture.input.database.endpoint = "f".repeat(64);
    mutationFixture.input.env.PR_NUMBER = "99";
    mutationFixture.input.env.WORKSPACE_PREVIEW_MODE = "off";
    mutationFixture.input.bindingJournalToken = "mutated-after-call";
    mutationFixture.input.credentials.GH_TOKEN = "mutated-token";
    expect(await pending).toEqual(first);
    expect(mutationFixture.calls.probes).toBe(1);

    // Reordering identical approval rows preserves continuity.
    const savedVersions = structuredClone(original.ledger.versions);
    try {
      const rows = original.approvals().approvals;
      const reordered = approvalRecordBytes([rows[1], rows[0]]);
      expect(reordered).toBeDefined();
      original.ledger.put(reordered);
      const continued = installedReviewFixture(original);
      expect(await reviewInstalledPreview(continued.input)).toEqual(first);
      expect(continued.calls.probes).toBe(1);
    } finally {
      original.ledger.versions.splice(
        0,
        original.ledger.versions.length,
        ...savedVersions
      );
    }

    // Cross-PR binding reader refuses before the frontend GET.
    const crossReader = installedReviewFixture(original, {
      overrides: {
        bindingJournalToken:
          sibling.publication.provisioned.options.bindingJournalToken,
      },
    });
    expectRefusedShape(
      await reviewInstalledPreview(crossReader.input),
      "deployment-binding-unverified"
    );
    expect(crossReader.calls.probes).toBe(0);
    expect(crossReader.transport.writes).toBeEmpty();

    // Stale or wrong database pins refuse before the frontend GET.
    const stalePins = [
      {
        label: "wrong secretId",
        database: {
          ...databasePin(original.database),
          secretId: sibling.database.secretId,
        },
      },
      {
        label: "stale version",
        database: {
          ...databasePin(original.database),
          version: "2",
        },
      },
      {
        label: "wrong endpoint",
        database: {
          ...databasePin(original.database),
          endpoint: sibling.database.endpoint,
        },
      },
    ];
    for (const { label, database } of stalePins) {
      const stale = installedReviewFixture(original, {
        overrides: { database },
      });
      const result = await reviewInstalledPreview(stale.input);
      expectRefusedShape(result, "probe-unverified");
      expect(stale.calls.probes, label).toBe(0);
      expect(stale.transport.writes, label).toBeEmpty();
    }

    // Independent standalone published preview (no runtime record) is refused before the frontend GET.
    const standalone = firstPublicationWorld(1, { installed: false });
    await publishFirstPreview(standalone);
    const standaloneWrites = standalone.sandbox.writes.length;
    const standaloneMissing = installedReviewFixture(standalone, {
      bindingJournalToken: "synthetic-standalone-binding-reader",
    });
    delete standaloneMissing.input.bindingJournalToken;
    expectRefusedShape(
      await reviewInstalledPreview(standaloneMissing.input),
      "readiness-unverified"
    );
    expectZeroIo(standaloneMissing.calls);

    const standaloneFixture = installedReviewFixture(standalone, {
      bindingJournalToken: "synthetic-standalone-binding-reader",
    });
    expectRefusedShape(
      await reviewInstalledPreview(standaloneFixture.input),
      "deployment-binding-unverified"
    );
    expect(standaloneFixture.calls.probes).toBe(0);
    expect(standaloneFixture.transport.writes).toBeEmpty();
    expect(standalone.sandbox.writes).toHaveLength(standaloneWrites);
  },
  timeout
);

test(
  "handles active label-only demand, withdrawn demand, mode-off, and closed/ineligible PRs",
  async () => {
    const world = firstPublicationWorld(1, { flows: "none", installed: true });
    await publishFirstPreview(world);
    const beforeWrites = world.sandbox.writes.length;

    // Active label-only demand observes with flows: "none", run_e2e: false.
    const labelOnly = installedReviewFixture(world);
    const observed = await reviewInstalledPreview(labelOnly.input);
    expectObservedShape(observed, {
      pr_number: 1,
      head_sha: world.desired.version.head_sha,
      flows: "none",
      run_e2e: false,
    });
    expect(labelOnly.calls.probes).toBe(1);
    expect(labelOnly.transport.writes).toBeEmpty();

    // Withdrawn demand (none + no label) skips with no provider or frontend calls.
    const savedLabels = structuredClone(world.pr.labels);
    try {
      world.pr.labels = [];
      const withdrawn = installedReviewFixture(world);
      const host = installedReviewHost(withdrawn);
      expectSkippedShape(
        await reviewInstalledPreviewJob(host.job, host.drivers)
      );
      expect(host.calls).toEqual({
        pull: 2,
        sessions: 0,
        closed: 0,
        requests: 0,
      });
      expect(withdrawn.calls.sessions).toBe(0);
      expect(withdrawn.calls.requests).toBe(0);
      expect(withdrawn.calls.probes).toBe(0);
    } finally {
      world.pr.labels = savedLabels;
    }

    // Demand withdrawn during the frontend GET refuses as stale rather than observing or skipping.
    try {
      const withdrawnDuringProbe = installedReviewFixture(world, {
        onProbe: (response: Response) => {
          if (response.status === 200) world.pr.labels = [];
          return response;
        },
      });
      const host = installedReviewHost(withdrawnDuringProbe);
      expectRefusedShape(
        await reviewInstalledPreviewJob(host.job, host.drivers),
        "request-stale"
      );
      expect(withdrawnDuringProbe.calls.probes).toBe(1);
    } finally {
      world.pr.labels = savedLabels;
    }

    // Mode off refuses before any I/O.
    const modeOff = installedReviewFixture(world);
    modeOff.input.env.WORKSPACE_PREVIEW_MODE = "off";
    expectRefusedShape(await reviewInstalledPreview(modeOff.input), "mode-off");
    expectZeroIo(modeOff.calls);

    // Closed, draft, moved-head, and invalid-flows PRs refuse without provider/frontend calls.
    const prCases = [
      [{ state: "closed" }, "pr-closed"],
      [{ draft: true }, "pr-draft"],
      [{ head: { ...world.pr.head, sha: sha("f") } }, "head-moved"],
      [{ body: "## E2E flows\n- unknown-flow\n" }, "invalid-flows"],
    ] as const;
    for (const [patch, expectedReason] of prCases) {
      const candidate = installedReviewFixture(world);
      const currentPr = { ...world.pr, ...patch };
      candidate.input.readPr = () => {
        candidate.calls.pull += 1;
        return currentPr;
      };
      expectRefusedShape(
        await reviewInstalledPreview(candidate.input),
        expectedReason
      );
      expect(candidate.calls.sessions).toBe(0);
      expect(candidate.calls.requests).toBe(0);
      expect(candidate.calls.probes).toBe(0);
    }

    expect(world.sandbox.writes).toHaveLength(beforeWrites);
  },
  timeout
);

test(
  "refuses every prepublication stage without registering, provisioning, migrating, or probing",
  async () => {
    const world = firstPublicationWorld(1, { installed: true });

    const assertPrepublicationRefused = async (
      stage: string,
      fixture = installedReviewFixture(world)
    ) => {
      const writesBefore = world.sandbox.writes.length;
      const registryBefore = [...world.registryWrites];
      const slotBefore = world.slot.writes.length;
      const postsBefore = world.transport.posts.length;
      const result = await reviewInstalledPreview(fixture.input);
      expectRefusedShape(result);
      expect(fixture.calls.probes, stage).toBe(0);
      expect(fixture.transport.writes, stage).toBeEmpty();
      expect(world.sandbox.writes, stage).toHaveLength(writesBefore);
      expect(world.registryWrites, stage).toEqual(registryBefore);
      expect(world.slot.writes, stage).toHaveLength(slotBefore);
      expect(world.transport.posts, stage).toHaveLength(postsBefore);
      return result;
    };

    await assertPrepublicationRefused("before-ledger");

    await publishFirstPreview(world, { until: "ledger" });
    await assertPrepublicationRefused("after-ledger");

    await publishFirstPreview(world, { after: "ledger", until: "integrate" });
    await assertPrepublicationRefused("after-integrate");

    expect((await world.approve()).recorded.state).toBe("approved");
    await assertPrepublicationRefused("after-approve");

    expect(await world.initializeBuild()).toEqual({ state: "initialized" });
    // At this point inspectRequestedPreview would register the registry stack; reviewInstalledPreview must refuse.
    const beforeRegistry = await assertPrepublicationRefused("after-build");
    expect(beforeRegistry.reason).toBe("rollout-required");
    expect(world.repository()).toBeUndefined();
    expect(world.suite.registryState.objects.has(world.registryRow)).toBe(
      false
    );

    expect((await world.createRegistry()).state).toBe("repository-created");
    await assertPrepublicationRefused("after-registry");

    const { claimed } = await world.claim();
    expect(claimed.state).toBe("claimed");
    await assertPrepublicationRefused("after-claim");

    expect((await world.publish()).state).toBe("published");
    // At this point inspectRequestedPreview would prepare/register provision; reviewInstalledPreview must refuse.
    const awaitingProvision = installedReviewFixture(world);
    const beforeProvision = await assertPrepublicationRefused(
      "after-publish",
      awaitingProvision
    );
    expect(beforeProvision.reason).toBe("rollout-required");
    // A new image alone cannot be reused. Stop before asking for the project policy.
    expect(
      awaitingProvision.transport.calls.some(
        (call: TransportCall) =>
          call.host === "cloudresourcemanager.googleapis.com"
      )
    ).toBe(false);
    expect(world.sandbox.writes).toBeEmpty();

    // Only after installed provisioning completes does reviewInstalledPreview observe it.
    expect((await world.provision()).result.state).toBe(
      "publishing-configured"
    );
    const ready = installedReviewFixture(world);
    const observed = await reviewInstalledPreview(ready.input);
    expectObservedShape(observed, {
      pr_number: 1,
      head_sha: world.desired.version.head_sha,
      flows: "admin",
      run_e2e: true,
    });
    expect(ready.calls.probes).toBe(1);
    expect(ready.transport.writes).toBeEmpty();
  },
  timeout
);

test(
  "refuses partial or drifted installed record before the frontend GET and catches changes during or after the probe",
  async () => {
    const world = firstPublicationWorld(1, { installed: true });
    await publishFirstPreview(world);
    const run = world.publication.provisioned;
    const { record } = run;
    const secret = installedSecret(world);
    const version = secret.versions.versions[0];
    const rowKey = previewRecordStateKey(
      world.desired.environment_id,
      record.identity.logicalIds.secret
    );
    const beforeWrites = world.sandbox.writes.length;

    const assertRejectedBeforeProbe = async (
      label: string,
      expectedReason: string,
      onCall?: (call: TransportCall) => Response | undefined
    ) => {
      const fixture = installedReviewFixture(world, { onCall });
      const result = await reviewInstalledPreview(fixture.input);
      expectRefusedShape(result, expectedReason);
      expect(fixture.calls.probes, label).toBe(0);
      expect(fixture.transport.writes, label).toBeEmpty();
    };

    // Partial/corrupted installed record rejected before frontend GET.
    const savedBindings = structuredClone(secret.accessPolicy.bindings);
    try {
      secret.accessPolicy.bindings = [];
      await assertRejectedBeforeProbe(
        "policy bindings removed",
        "deployment-binding-unverified"
      );
    } finally {
      secret.accessPolicy.bindings = savedBindings;
    }

    const savedVersionState = version.state;
    try {
      version.state = "DISABLED";
      await assertRejectedBeforeProbe(
        "version disabled",
        "deployment-binding-unverified"
      );
    } finally {
      version.state = savedVersionState;
    }

    const savedVersionEtag = version.etag;
    try {
      version.etag = '"drifted-version"';
      await assertRejectedBeforeProbe(
        "version etag drifted",
        "deployment-binding-unverified"
      );
    } finally {
      version.etag = savedVersionEtag;
    }

    const savedContainerEtag = secret.secret.live.etag;
    try {
      secret.secret.live.etag = '"drifted-container"';
      await assertRejectedBeforeProbe(
        "container etag drifted",
        "deployment-binding-unverified"
      );
    } finally {
      secret.secret.live.etag = savedContainerEtag;
    }

    const savedRow = world.sandbox.storage.objects.get(rowKey);
    expect(savedRow).toBeDefined();
    try {
      world.sandbox.storage.objects.delete(rowKey);
      await assertRejectedBeforeProbe(
        "record stage row missing",
        "deployment-binding-unverified"
      );
    } finally {
      world.sandbox.storage.objects.set(rowKey, savedRow);
    }

    for (const phase of ["intent", "confirmed"] as const) {
      const missingKey = deploymentBindingKey(
        world.desired.environment_id,
        world.desired.version.head_sha,
        phase
      );
      await assertRejectedBeforeProbe(
        `missing journal ${phase}`,
        "deployment-binding-unverified",
        (call) => {
          if (
            call.host === "storage.googleapis.com" &&
            (call.prefix === missingKey ||
              decodeURIComponent(call.path).endsWith(`/${missingKey}`))
          ) {
            return call.prefix !== null
              ? Response.json({})
              : Response.json({ error: { code: 404 } }, { status: 404 });
          }
          return undefined;
        }
      );
    }

    // Presence of closure drain receipt refuses before frontend GET.
    const receiptKey = drainReceiptKey(
      world.desired.environment_id,
      world.desired.version.head_sha
    );
    world.journal.at(receiptKey).live = {
      generation: "701",
      bytes: new TextEncoder().encode("{}"),
    };
    try {
      await assertRejectedBeforeProbe(
        "closure drain receipt present",
        "deployment-unverified"
      );
    } finally {
      world.journal.at(receiptKey).live = undefined;
    }

    // Changes during the frontend GET are caught on post-probe recheck.
    const runProbeDrift = async (
      label: string,
      mutate: () => void,
      restore: () => void,
      expectedReason?: string
    ) => {
      try {
        const fixture = installedReviewFixture(world, {
          onProbe: (response: Response) => {
            if (response.status === 200) mutate();
            return response;
          },
        });
        const result = await reviewInstalledPreview(fixture.input);
        expectRefusedShape(result, expectedReason);
        expect(fixture.calls.probes, label).toBe(1);
        expect(fixture.transport.writes, label).toBeEmpty();
      } finally {
        restore();
      }
    };

    await runProbeDrift(
      "record version disabled during probe",
      () => {
        version.state = "DISABLED";
      },
      () => {
        version.state = savedVersionState;
      },
      "deployment-binding-unverified"
    );

    await runProbeDrift(
      "record row deleted during probe",
      () => {
        world.sandbox.storage.objects.delete(rowKey);
      },
      () => {
        world.sandbox.storage.objects.set(rowKey, savedRow);
      },
      "deployment-binding-unverified"
    );

    const savedBody = world.pr.body;
    await runProbeDrift(
      "PR flows edited during probe",
      () => {
        world.pr.body = "## E2E flows\n- account\n";
      },
      () => {
        world.pr.body = savedBody;
      }
    );

    await runProbeDrift(
      "lease lost during probe",
      () => {
        world.lease.acquired = false;
      },
      () => {
        world.lease.acquired = true;
      }
    );

    // Frontend transport failure or unexpected error returns fixed refusal with no raw diagnostics.
    const failedProbe = installedReviewFixture(world, {
      overrides: {
        sendFrontend: async () => {
          throw new Error("synthetic-secret-token https://leak.vercel.app");
        },
      },
    });
    expectRefusedShape(
      await reviewInstalledPreview(failedProbe.input),
      "probe-unverified"
    );
    expect(failedProbe.transport.writes).toBeEmpty();

    // Project-level Cloud Tasks enqueuer grant refuses before the frontend GET.
    const projectEnqueuerPolicy = () =>
      Response.json({
        version: 3,
        etag: "BwYZ",
        bindings: [
          {
            role: "roles/cloudtasks.enqueuer",
            members: [
              `serviceAccount:${sandboxServiceAccount("shared", previewSandboxProject)}`,
            ],
          },
        ],
      });
    await assertRejectedBeforeProbe(
      "project-level enqueuer grant",
      "project-queue-enqueuer",
      (call) =>
        call.host === "cloudresourcemanager.googleapis.com"
          ? projectEnqueuerPolicy()
          : undefined
    );

    // Record change occurring after the post-probe project policy read is still caught.
    let probed = false;
    try {
      const afterPolicy = installedReviewFixture(world, {
        onProbe: (response: Response) => {
          probed = response.status === 200;
          return response;
        },
        onCall: (call: TransportCall) => {
          if (probed && call.host === "cloudresourcemanager.googleapis.com") {
            version.state = "DISABLED";
          }
          return undefined;
        },
      });
      const result = await reviewInstalledPreview(afterPolicy.input);
      expectRefusedShape(result, "deployment-binding-unverified");
      expect(afterPolicy.calls.probes).toBe(1);
      expect(afterPolicy.transport.writes).toBeEmpty();
    } finally {
      version.state = savedVersionState;
    }

    // Clean state observes again.
    const restored = installedReviewFixture(world);
    expectObservedShape(await reviewInstalledPreview(restored.input), {
      pr_number: 1,
      head_sha: world.desired.version.head_sha,
      flows: "admin",
      run_e2e: true,
    });
    expect(restored.calls.probes).toBe(1);
    expect(world.sandbox.writes).toHaveLength(beforeWrites);
  },
  timeout
);

test(
  "rejects malformed fields, extra writers, caller overrides, and colliding readers before any I/O",
  async () => {
    const world = firstPublicationWorld(1, { installed: true });
    await publishFirstPreview(world);
    const beforeWrites = world.sandbox.writes.length;

    const assertRejectedBeforeIo = async (
      label: string,
      build: (
        base: ReturnType<typeof installedReviewFixture>["input"]
      ) => unknown,
      expectedReason?: string
    ) => {
      const fixture = installedReviewFixture(world);
      const candidate = build(fixture.input);
      const result = await reviewInstalledPreview(candidate);
      expectRefusedShape(result, expectedReason);
      expectZeroIo(fixture.calls);
      expect(fixture.transport.writes, label).toBeEmpty();
    };

    const fixture = installedReviewFixture(world);
    const { job, drivers, calls } = installedReviewHost(fixture);
    const { sendFrontend, ...noFrontend } = drivers;
    // The standalone Node command has no authority to send a probe.
    expectRefusedShape(
      await reviewPreviewJob(job, drivers),
      "controller-unconfigured"
    );
    for (const invalid of [
      { ...job, review: "request" },
      { ...job, review: "initial-provision" },
      { ...job, review: "closure" },
      { ...job, sendFrontend },
      { ...job, readPr: fixture.input.readPr },
      { ...job, request: fixture.input.request },
      { ...job, connectCoordinator: fixture.input.connectCoordinator },
      { ...job, approvalWriterToken: "unused" },
      { ...job, bindingJournalToken: undefined },
      { ...job, database: { ...job.database, connectionString: "unused" } },
      {
        ...job,
        coordinator: { ...job.coordinator, expectedEndpoint: "0".repeat(64) },
      },
      new Proxy(job, {}),
    ]) {
      expectRefusedShape(await reviewInstalledPreviewJob(invalid, drivers));
    }
    for (const invalid of [
      noFrontend,
      { ...drivers, sendFrontend: new Proxy(sendFrontend, {}) },
      { ...drivers, authorize: () => true },
      new Proxy(drivers, {}),
    ]) {
      expectRefusedShape(await reviewInstalledPreviewJob(job, invalid));
    }
    expect(calls).toEqual({ pull: 0, sessions: 0, closed: 0, requests: 0 });
    expectZeroIo(fixture.calls);

    // Primitive, null, array, Proxy, and prototype-inherited inputs.
    for (const bad of [undefined, null, "string", 42, []]) {
      expectRefusedShape(
        await reviewInstalledPreview(bad),
        "readiness-unverified"
      );
    }
    await assertRejectedBeforeIo(
      "proxied input",
      (base) => new Proxy(base, {}),
      "readiness-unverified"
    );
    await assertRejectedBeforeIo(
      "null-prototype input",
      (base) => Object.assign(Object.create(null), base),
      "readiness-unverified"
    );
    await assertRejectedBeforeIo(
      "symbol key on input",
      (base) => ({ ...base, [Symbol("extra")]: true }),
      "readiness-unverified"
    );
    await assertRejectedBeforeIo(
      "null-prototype database",
      (base) => ({
        ...base,
        database: Object.assign(Object.create(null), base.database),
      }),
      "readiness-unverified"
    );
    await assertRejectedBeforeIo(
      "symbol key on database",
      (base) => ({
        ...base,
        database: { ...base.database, [Symbol("extra")]: true },
      }),
      "readiness-unverified"
    );
    await assertRejectedBeforeIo(
      "inherited bindingJournalToken",
      (base) => {
        const { bindingJournalToken, ...rest } = base;
        return Object.assign(Object.create({ bindingJournalToken }), rest);
      },
      "readiness-unverified"
    );
    await assertRejectedBeforeIo(
      "non-enumerable bindingJournalToken",
      (base) => {
        const { bindingJournalToken, ...rest } = base;
        return Object.defineProperty(rest, "bindingJournalToken", {
          value: bindingJournalToken,
          enumerable: false,
        });
      },
      "readiness-unverified"
    );

    // Getters on top-level, env, credentials, and database must never run.
    let getterCalls = 0;
    await assertRejectedBeforeIo(
      "top-level getter",
      (base) => {
        const { bindingJournalToken, ...rest } = base;
        return Object.defineProperty(rest, "bindingJournalToken", {
          enumerable: true,
          get() {
            getterCalls += 1;
            return bindingJournalToken;
          },
        });
      },
      "readiness-unverified"
    );
    for (const section of ["env", "credentials", "database"] as const) {
      await assertRejectedBeforeIo(
        `${section} getter`,
        (base) => {
          const clone = { ...base[section] };
          const [firstKey] = Object.keys(clone);
          if (!firstKey) throw new Error("Missing test fixture field");
          const originalValue = clone[firstKey];
          Object.defineProperty(clone, firstKey, {
            enumerable: true,
            get() {
              getterCalls += 1;
              return originalValue;
            },
          });
          return { ...base, [section]: clone };
        },
        "readiness-unverified"
      );
      await assertRejectedBeforeIo(
        `${section} proxy`,
        (base) => ({ ...base, [section]: new Proxy(base[section], {}) }),
        "readiness-unverified"
      );
    }
    expect(getterCalls).toBe(0);

    // Missing any required field rejects before I/O.
    const requiredFields = [
      "env",
      "credentials",
      "workflowId",
      "neonProjectId",
      "request",
      "connectCoordinator",
      "readPr",
      "approvalAccessToken",
      "sandboxAccessToken",
      "receiptAccessToken",
      "deploymentRequestToken",
      "changeAccessToken",
      "progressAccessToken",
      "bindingJournalToken",
      "database",
      "sendFrontend",
    ] as const;
    for (const field of requiredFields) {
      await assertRejectedBeforeIo(
        `missing ${field}`,
        (base) => {
          const copy = { ...base };
          delete copy[field];
          return copy;
        },
        "readiness-unverified"
      );
    }

    // Extra writer fields and caller overrides reject before I/O.
    const forbiddenExtras = {
      approvalWriterToken: "synthetic-writer-token",
      journalAccessToken: "synthetic-journal-writer",
      retirementAccessToken: "synthetic-retirement-writer",
      recordAccess: { state: "synthetic" },
      authorizeRecord: () => true,
      authorize: () => true,
      authorizeShutdown: () => true,
      authorizeDispatch: () => true,
      authorizeStatus: () => true,
      verifyPublishersStopped: () => true,
      acceptRuntimeBinding: () => true,
      dispatchToken: "synthetic-dispatch",
      dispatchJournalToken: "synthetic-dispatch-journal",
      statusToken: "synthetic-status",
      statusJournalToken: "synthetic-status-journal",
      migration: {},
      requested: world.options.requested,
      readLease: () => undefined,
      readApprovals: () => [],
      verifyRecord: () => ({ state: "record-verified", version: "1" }),
      verifyPublishedRecord: () => ({ state: "record-verified", version: "1" }),
      record: { state: "record-verified", version: "1" },
      deploymentOrigin: "https://wrong.example",
      bindings: {},
      desired: world.desired,
      servingDatabase: { version: "1", endpoint: "a".repeat(64) },
      plan: { state: "planned", action: "reuse" },
      prepared: { state: "prepared" },
    };
    for (const [key, value] of Object.entries(forbiddenExtras)) {
      await assertRejectedBeforeIo(
        `extra field ${key}`,
        (base) => ({ ...base, [key]: value }),
        "readiness-unverified"
      );
    }

    // Malformed database pin fields (extra keys, missing keys, bad formats).
    const badDatabases: Array<
      [string, (pin: ReturnType<typeof databasePin>) => unknown]
    > = [
      [
        "extra neonProjectId/neonBranchId",
        (pin) => ({ ...pin, neonProjectId: "p", neonBranchId: "b" }),
      ],
      [
        "extra connectionString",
        (pin) => ({ ...pin, connectionString: "postgresql://x" }),
      ],
      ["missing version", ({ version: _v, ...rest }) => rest],
      ["empty secretId", (pin) => ({ ...pin, secretId: "" })],
      [
        "settings in place of database",
        (pin) => ({
          ...pin,
          secretId: previewEnvironmentSecretId(
            world.desired.environment_id,
            "settings"
          ),
        }),
      ],
      [
        "non-preview secretId",
        (pin) => ({ ...pin, secretId: "workspace-database" }),
      ],
      [
        "full resource secretId",
        (pin) => ({ ...pin, secretId: `projects/123/secrets/${pin.secretId}` }),
      ],
      ["zero version", (pin) => ({ ...pin, version: "0" })],
      ["numeric version", (pin) => ({ ...pin, version: 1 })],
      ["latest version", (pin) => ({ ...pin, version: "latest" })],
      ["short endpoint", (pin) => ({ ...pin, endpoint: "a".repeat(63) })],
      ["uppercase endpoint", (pin) => ({ ...pin, endpoint: "A".repeat(64) })],
    ];
    for (const [label, makeDb] of badDatabases) {
      await assertRejectedBeforeIo(
        `bad database: ${label}`,
        (base) => ({ ...base, database: makeDb(base.database) }),
        "readiness-unverified"
      );
    }

    // Malformed env, credentials, workflowId, neonProjectId, sendFrontend.
    await assertRejectedBeforeIo(
      "extra env key",
      (base) => ({ ...base, env: { ...base.env, EXTRA: "1" } }),
      "readiness-unverified"
    );
    await assertRejectedBeforeIo(
      "bad GITHUB_RUN_ATTEMPT",
      (base) => ({ ...base, env: { ...base.env, GITHUB_RUN_ATTEMPT: "2" } }),
      "request-unverified"
    );
    await assertRejectedBeforeIo(
      "bad GITHUB_RUN_ID",
      (base) => ({ ...base, env: { ...base.env, GITHUB_RUN_ID: "abc" } }),
      "request-unverified"
    );
    await assertRejectedBeforeIo(
      "bad HEAD_SHA",
      (base) => ({ ...base, env: { ...base.env, HEAD_SHA: "not-a-sha" } }),
      "request-unverified"
    );
    await assertRejectedBeforeIo(
      "extra credential key",
      (base) => ({ ...base, credentials: { ...base.credentials, EXTRA: "x" } }),
      "readiness-unverified"
    );
    await assertRejectedBeforeIo(
      "untrimmed credential",
      (base) => ({
        ...base,
        credentials: {
          ...base.credentials,
          GH_TOKEN: ` ${base.credentials.GH_TOKEN}`,
        },
      }),
      "readiness-unverified"
    );
    await assertRejectedBeforeIo(
      "bad workflowId",
      (base) => ({ ...base, workflowId: "abc" }),
      "readiness-unverified"
    );
    await assertRejectedBeforeIo(
      "bad neonProjectId",
      (base) => ({ ...base, neonProjectId: "BAD_PROJECT" }),
      "readiness-unverified"
    );
    await assertRejectedBeforeIo(
      "non-function sendFrontend",
      (base) => ({ ...base, sendFrontend: "not-a-fn" }),
      "readiness-unverified"
    );

    // Colliding and malformed reader tokens reject before I/O.
    const readerTokens = [
      "approvalAccessToken",
      "sandboxAccessToken",
      "receiptAccessToken",
      "deploymentRequestToken",
      "changeAccessToken",
      "progressAccessToken",
      "bindingJournalToken",
    ] as const;
    for (const token of readerTokens) {
      for (const bad of ["", "invalid token", null, undefined]) {
        await assertRejectedBeforeIo(
          `malformed ${token}`,
          (base) => ({ ...base, [token]: bad }),
          "controller-unconfigured"
        );
      }
      await assertRejectedBeforeIo(
        `${token} collides with GH_TOKEN`,
        (base) => ({ ...base, [token]: base.credentials.GH_TOKEN }),
        "controller-unconfigured"
      );
      await assertRejectedBeforeIo(
        `${token} collides with VERCEL_CLIENT_SECRET`,
        (base) => ({ ...base, [token]: base.credentials.VERCEL_CLIENT_SECRET }),
        "controller-unconfigured"
      );
    }
    for (const [i, a] of readerTokens.entries()) {
      const b = readerTokens[i + 1] ?? readerTokens[0];
      await assertRejectedBeforeIo(
        `${a} collides with ${b}`,
        (base) => ({ ...base, [a]: base[b] }),
        "controller-unconfigured"
      );
    }

    expect(world.sandbox.writes).toHaveLength(beforeWrites);
  },
  timeout
);

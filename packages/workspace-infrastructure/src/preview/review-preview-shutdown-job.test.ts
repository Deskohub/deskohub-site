import { expect, test } from "bun:test";
import {
  previewDeliverySteps,
  previewQueueTopics,
} from "@deskohub/workspace-cloud-run/preview-environment";
import { previewAction } from "./preview-environment.test-utils";
import { onLastRead } from "./preview-review-observations.test-utils";

const { assertZeroActivity, shutdownReviewHost, malformedShutdownReviewCases } =
  await import(
    new URL("./review-preview-shutdown-job.test-utils.mjs", import.meta.url)
      .href
  );
const { queueRemovalFixture } = await import(
  new URL("./preview-queue-removal.test-utils.mjs", import.meta.url).href
);
const { interruptQueue } = await import(
  new URL("./finish-queue-removal.test-utils.mjs", import.meta.url).href
);
const { finishInterruptedPreviewQueue, removeNextPreviewQueue } = await import(
  new URL("./remove-drained-queue.mjs", import.meta.url).href
);
const { firstPreviewClosure } = await import(
  new URL("./first-preview-shutdown.test-utils.mjs", import.meta.url).href
);
const { retireNextPreviewDelivery } = await import(
  new URL("./retire-preview-delivery.mjs", import.meta.url).href
);
const { retirePreviewRegistry } = await import(
  new URL("./retire-preview-registry.mjs", import.meta.url).href
);
const { frontendFor } = await import(
  new URL("./preview-deployment-retirement.test-utils.mjs", import.meta.url)
    .href
);
const { releaseFixture } = await import(
  new URL("./approval-release.test-utils.mjs", import.meta.url).href
);
const { registryFixture } = await import(
  new URL("./registry-finalization.test-utils.mjs", import.meta.url).href
);
const { afterUpdatedDrain } = await import(
  new URL("./updated-queue-removal.test-utils.mjs", import.meta.url).href
);
const { updatedRegistry } = await import(
  new URL("./updated-registry.test-utils.mjs", import.meta.url).href
);
const { retireNextPreviewDeployment } = await previewAction(
  "deployment-retirement-controller"
);
const { releasePreviewApproval } = await previewAction(
  "approval-release-controller"
);

const { withdrawPreviewFrontend, closePreviewApi } = await import(
  new URL("./stop-preview-admission.mjs", import.meta.url).href
);
const { retirePreviewQueue } = await import(
  new URL("./retire-preview-queue.mjs", import.meta.url).href
);
const { recordPreviewDrain } = await previewAction("drain-controller");

const timeout = 240_000;

test(
  "a queue review identifies the next removal or interrupted marker without writing",
  async () => {
    const suite = queueRemovalFixture();
    const current = await suite.closed(1, true);
    const absent = { merged: true, database: "absent" };

    // First queue is advised for removal without mutating state.
    const first = shutdownReviewHost("queues", current.options);
    expect(await first.run()).toEqual({
      state: "remove-next-queue",
      topic: previewQueueTopics[0],
      ...absent,
    });
    expect(first.calls.pull).toBe(0);
    expect(first.calls.sessions).toBeGreaterThan(0);
    expect(first.calls.closed).toBe(first.calls.sessions);
    expect(first.callbackCalls.verifyPublishersStopped).toBeGreaterThan(0);
    expect(first.transport.writes).toBeEmpty();
    expect(current.removed).toBeEmpty();

    // Remove the first queue and interrupt the second so finish-queue-marker is advised.
    const interrupted = await interruptQueue(current, suite, 1);
    const markerHost = shutdownReviewHost("queues", interrupted.again);
    expect(await markerHost.run()).toEqual({
      state: "finish-queue-marker",
      topic: interrupted.topic,
      ...absent,
    });
    expect(markerHost.calls.pull).toBe(0);
    expect(markerHost.calls.closed).toBe(markerHost.calls.sessions);
    expect(markerHost.transport.writes).toBeEmpty();

    // The earlier run must still be finished after the current run is checked.
    const { previous } = interrupted;
    const { status, conclusion } = previous;
    const resumed = shutdownReviewHost("queues", interrupted.again, {
      onRead: onLastRead(
        markerHost.transport.calls,
        (call) =>
          call.host === "api.github.com" &&
          call.path.endsWith(
            "/actions/runs/" + markerHost.job.env.GITHUB_RUN_ID
          ),
        () => {
          previous.status = "in_progress";
          previous.conclusion = null;
        }
      ),
    });
    expect(await resumed.run()).toEqual({
      state: "unknown",
      reason: "queue-removal-unverified",
    });
    expect(previous.status).toBe("in_progress");
    expect(resumed.transport.writes).toBeEmpty();
    Object.assign(previous, { status, conclusion });

    expect(await finishInterruptedPreviewQueue(interrupted.again)).toEqual({
      state: "queue-marker-removed",
      topic: interrupted.topic,
    });

    for (const topic of previewQueueTopics.slice(2)) {
      const next = shutdownReviewHost("queues", interrupted.again);
      expect(await next.run()).toEqual({
        state: "remove-next-queue",
        topic,
        ...absent,
      });
      expect(next.transport.writes).toBeEmpty();
      expect(await removeNextPreviewQueue(interrupted.again)).toEqual({
        state: "queue-removed",
        topic,
      });
    }

    const done = shutdownReviewHost("queues", interrupted.again);
    expect(await done.run()).toEqual({
      state: "review-delivery",
      ...absent,
    });
    expect(done.calls.pull).toBe(0);
    expect(done.calls.closed).toBe(done.calls.sessions);
    expect(done.transport.writes).toBeEmpty();
  },
  timeout
);

test.each(["merged", "closed without merging"] as const)(
  "an installed preview retains its original binding from admission through release (%s)",
  async (outcome) => {
    const merged = outcome === "merged";
    const closure = await firstPreviewClosure({ merged, installed: true });
    const admission = shutdownReviewHost("admission", closure.options);
    const drain = shutdownReviewHost("drain", closure.options);
    const refused = { state: "refused", reason: "controller-unconfigured" };
    expect(await admission.call(admission.job, drain.drivers)).toEqual(refused);
    expect(await drain.call(drain.job, admission.drivers)).toEqual(refused);
    for (const host of [admission, drain]) {
      expect(
        await host.call(
          { ...host.job, authorizeShutdown: async () => true },
          host.drivers
        )
      ).toEqual(refused);
      assertZeroActivity(host);
    }
    expect(await admission.run()).toEqual({ state: "withdraw-frontend" });
    expect(await withdrawPreviewFrontend(closure.options)).toEqual({
      state: "frontend-withdrawn",
    });
    expect(await admission.run()).toEqual({ state: "close-api" });
    expect(await closePreviewApi(closure.options)).toEqual({
      state: "api-closed",
    });
    expect(await admission.run()).toEqual({ state: "review-drain" });
    for (const topic of previewQueueTopics) {
      expect(await drain.run()).toEqual({ state: "retire-queue-grant", topic });
      expect(await retirePreviewQueue(closure.options)).toEqual({
        state: "enqueue-revoked",
        topic,
      });
    }
    expect(await drain.run()).toEqual({ state: "record-drain" });
    expect(await recordPreviewDrain(closure.options)).toEqual({
      state: "drain-recorded",
    });
    expect(await drain.run()).toEqual({ state: "drain-recorded" });
    expect(drain.callbackCalls.verifyPublishersStopped).toBeGreaterThan(0);
    for (const host of [admission, drain]) {
      expect(host.transport.writes).toBeEmpty();
      expect(host.calls.pull).toBe(0);
      expect(host.calls.sessions).toBeGreaterThan(0);
      expect(host.calls.closed).toBe(host.calls.sessions);
    }
    await closure.close();
    const cleanup = await closure.cleanup();
    const input = cleanup.options;
    const record = closure.journey.publication.provisioned.record;
    const present = { merged, database: "present" };
    const absent = { merged, database: "absent" };

    // Queues choice preserves bindingJournalToken and reports review-delivery.
    const queuesHost = shutdownReviewHost("queues", input);
    expect(await queuesHost.run()).toEqual({
      state: "review-delivery",
      ...present,
    });
    expect(queuesHost.calls.pull).toBe(0);
    expect(queuesHost.calls.closed).toBe(queuesHost.calls.sessions);
    expect(queuesHost.transport.writes).toBeEmpty();

    // Omitting bindingJournalToken on an installed preview refuses cleanly through the controller.
    const { bindingJournalToken: _omitted, ...withoutBinding } = input;
    const missingBinding = shutdownReviewHost("delivery", withoutBinding);
    expect(await missingBinding.run()).toEqual({
      state: "unknown",
      reason: "delivery-step-unverified",
    });
    expect(missingBinding.transport.writes).toBeEmpty();

    // Delivery choice advises record-frontend, delivery steps, and review-registry.
    const firstDelivery = shutdownReviewHost("delivery", input);
    expect(await firstDelivery.run()).toEqual({
      state: "retire-delivery-step",
      step: "record-frontend",
      ...present,
    });
    expect(firstDelivery.transport.writes).toBeEmpty();

    const retireRecord = async (step: string) => {
      expect(
        await retireNextPreviewDelivery({
          ...input,
          recordRetirementAccess: record.retirementAccess,
        })
      ).toEqual({ state: "delivery-retired", step });
    };
    await retireRecord("record-frontend");
    for (const step of previewDeliverySteps) {
      if (step.id === "database-access") {
        const recordStep = shutdownReviewHost("delivery", input);
        expect(await recordStep.run()).toEqual({
          state: "retire-delivery-step",
          step: "record-services",
          ...present,
        });
        expect(recordStep.transport.writes).toBeEmpty();
        await retireRecord("record-services");
        await retireRecord("record-container");
      }
      expect(await retireNextPreviewDelivery(input)).toEqual({
        state: "delivery-retired",
        step: step.id,
      });
    }

    const atRegistry = shutdownReviewHost("delivery", input);
    expect(await atRegistry.run()).toEqual({
      state: "review-registry",
      ...present,
    });
    expect(atRegistry.calls.pull).toBe(0);
    expect(atRegistry.calls.closed).toBe(atRegistry.calls.sessions);
    expect(atRegistry.transport.writes).toBeEmpty();

    // Registry choice advises retire-registry, then cloud-removed after retirement.
    const beforeRegistry = shutdownReviewHost("registry", input);
    expect(await beforeRegistry.run()).toEqual({
      state: "retire-registry",
      ...present,
    });
    expect(beforeRegistry.callbackCalls.verifyRegistryUnused).toBeGreaterThan(
      0
    );
    expect(beforeRegistry.transport.writes).toBeEmpty();

    expect(await retirePreviewRegistry(input)).toEqual({
      state: "registry-retired",
    });
    const afterRegistry = shutdownReviewHost("registry", input);
    expect(await afterRegistry.run()).toEqual({
      state: "cloud-removed",
      ...present,
    });
    expect(afterRegistry.calls.pull).toBe(0);
    expect(afterRegistry.calls.closed).toBe(afterRegistry.calls.sessions);
    expect(afterRegistry.transport.writes).toBeEmpty();

    // Deployments choice advises retire-deployment, then deployments-removed.
    const frontend = frontendFor(cleanup, closure.original);
    const beforeDeployments = shutdownReviewHost(
      "deployments",
      frontend.options
    );
    expect(await beforeDeployments.run()).toEqual({
      state: "retire-deployment",
      ...present,
    });
    expect(
      beforeDeployments.callbackCalls.verifyFrontendUnused
    ).toBeGreaterThan(0);
    expect(beforeDeployments.transport.writes).toBeEmpty();
    expect(frontend.writes).toBeEmpty();

    expect((await retireNextPreviewDeployment(frontend.options)).state).toBe(
      "deployment-removed"
    );
    const afterDeployments = shutdownReviewHost(
      "deployments",
      frontend.options
    );
    expect(await afterDeployments.run()).toEqual({
      state: "deployments-removed",
      ...present,
    });
    expect(afterDeployments.calls.pull).toBe(0);
    expect(afterDeployments.calls.closed).toBe(afterDeployments.calls.sessions);
    expect(afterDeployments.transport.writes).toBeEmpty();

    // Release choice preserves integration-cleanup wait, then advises release-approval and cleanup-verified.
    const release = releaseFixture(frontend);
    const waiting = shutdownReviewHost("release", release.options);
    expect(await waiting.run()).toEqual({
      state: "wait",
      reason: "integration-cleanup",
      ...present,
    });
    expect(waiting.transport.writes).toBeEmpty();
    expect(release.changes).toBeEmpty();

    closure.removeIntegration();
    const ready = shutdownReviewHost("release", release.options);
    expect(await ready.run()).toEqual({
      state: "release-approval",
      ...absent,
    });
    expect(ready.callbackCalls.readBranchSettings).toBeGreaterThan(0);
    expect(ready.callbackCalls.verifyExternalCleanup).toBeGreaterThan(0);
    expect(ready.transport.writes).toBeEmpty();
    expect(release.changes).toBeEmpty();

    // A prior release can become visible during the last cleanup check.
    let remaining = ready.callbackCalls.verifyExternalCleanup;
    release.hooks.external = () => {
      if (--remaining === 0)
        release.seal.softDeleted.push({ generation: "901" });
      return true;
    };
    const changed = shutdownReviewHost("release", release.options);
    expect(await changed.run()).toEqual({
      state: "unknown",
      reason: "cleanup-step-unverified",
    });
    expect(release.seal.softDeleted).toHaveLength(1);
    expect(changed.transport.writes).toBeEmpty();
    expect(release.changes).toBeEmpty();
    delete release.hooks.external;
    release.seal.softDeleted.length = 0;

    expect(await releasePreviewApproval(release.options)).toEqual({
      state: "cleanup-verified",
      ...absent,
    });
    const verified = shutdownReviewHost("release", release.options);
    expect(await verified.run()).toEqual({
      state: "cleanup-verified",
      ...absent,
    });
    expect(verified.calls.pull).toBe(0);
    expect(verified.calls.closed).toBe(verified.calls.sessions);
    expect(verified.transport.writes).toBeEmpty();
  },
  timeout
);

test(
  "each cleanup review follows the standalone preview’s full change history",
  async () => {
    const absent = { merged: true, database: "absent" };

    // Queues choice on an updated standalone preview preserves changeAccessToken + progressAccessToken.
    const draining = await afterUpdatedDrain(true);
    const queuesHost = shutdownReviewHost("queues", draining.options);
    expect(await queuesHost.run()).toEqual({
      state: "remove-next-queue",
      topic: previewQueueTopics[0],
      ...absent,
    });
    expect(queuesHost.calls.pull).toBe(0);
    expect(queuesHost.calls.closed).toBe(queuesHost.calls.sessions);
    expect(queuesHost.transport.writes).toBeEmpty();

    // Delivery, registry, deployments, and release on an updated standalone preview.
    const prior = await updatedRegistry(true);
    const atRegistry = shutdownReviewHost("delivery", prior.options);
    expect(await atRegistry.run()).toEqual({
      state: "review-registry",
      ...absent,
    });
    expect(atRegistry.transport.writes).toBeEmpty();

    const beforeRegistry = shutdownReviewHost("registry", prior.options);
    expect(await beforeRegistry.run()).toEqual({
      state: "retire-registry",
      ...absent,
    });
    expect(beforeRegistry.transport.writes).toBeEmpty();

    expect(await retirePreviewRegistry(prior.options)).toEqual({
      state: "registry-retired",
    });
    const afterRegistry = shutdownReviewHost("registry", prior.options);
    expect(await afterRegistry.run()).toEqual({
      state: "cloud-removed",
      ...absent,
    });
    expect(afterRegistry.transport.writes).toBeEmpty();

    const frontend = frontendFor(prior);
    const beforeDeployments = shutdownReviewHost(
      "deployments",
      frontend.options
    );
    expect(await beforeDeployments.run()).toEqual({
      state: "retire-deployment",
      ...absent,
    });
    expect(beforeDeployments.transport.writes).toBeEmpty();

    for (let step = 0; step < 3; step += 1) {
      expect((await retireNextPreviewDeployment(frontend.options)).state).toBe(
        "deployment-removed"
      );
    }
    const afterDeployments = shutdownReviewHost(
      "deployments",
      frontend.options
    );
    expect(await afterDeployments.run()).toEqual({
      state: "deployments-removed",
      ...absent,
    });
    expect(afterDeployments.transport.writes).toBeEmpty();

    const release = releaseFixture(frontend);
    const ready = shutdownReviewHost("release", release.options);
    expect(await ready.run()).toEqual({
      state: "release-approval",
      ...absent,
    });
    expect(ready.transport.writes).toBeEmpty();

    expect(await releasePreviewApproval(release.options)).toEqual({
      state: "cleanup-verified",
      ...absent,
    });
    const verified = shutdownReviewHost("release", release.options);
    expect(await verified.run()).toEqual({
      state: "cleanup-verified",
      ...absent,
    });
    expect(verified.calls.pull).toBe(0);
    expect(verified.calls.closed).toBe(verified.calls.sessions);
    expect(verified.transport.writes).toBeEmpty();
  },
  timeout
);

test(
  "refuses invalid review inputs before reading and keeps transport errors private",
  async () => {
    const prior = await registryFixture({ merged: true });
    const frontend = frontendFor(prior);
    const release = releaseFixture(frontend);
    const uploadsBefore = prior.journals.uploads().length;

    const hosts = {
      queues: shutdownReviewHost("queues", prior.options),
      delivery: shutdownReviewHost("delivery", prior.options),
      registry: shutdownReviewHost("registry", prior.options),
      deployments: shutdownReviewHost("deployments", frontend.options),
      release: shutdownReviewHost("release", release.options),
    };

    const { cases, getterCalls } = malformedShutdownReviewCases(hosts);
    for (const [label, host, badInput, badDrivers] of cases) {
      expect(await host.call(badInput, badDrivers), label).toEqual({
        state: "refused",
        reason: "controller-unconfigured",
      });
    }
    expect(getterCalls()).toBe(0);

    // Valid configuration with WORKSPACE_PREVIEW_MODE off refuses as mode-off before any I/O.
    for (const [choice, host] of Object.entries(hosts)) {
      expect(
        await host.call(
          {
            ...host.job,
            env: { ...host.job.env, WORKSPACE_PREVIEW_MODE: "off" },
          },
          host.drivers
        ),
        `mode-off for ${choice}`
      ).toEqual({
        state: "refused",
        reason: "mode-off",
      });
      assertZeroActivity(host);
    }

    // Driver errors normalize to safe flat outcomes without leaking error text.
    const failing = shutdownReviewHost("queues", prior.options);
    const result = await failing.call(failing.job, {
      ...failing.drivers,
      request: async () => {
        throw new Error("secret-in-error-token");
      },
    });
    expect(result).toEqual({
      state: "unknown",
      reason: "queue-removal-unverified",
    });
    expect(prior.journals.uploads()).toHaveLength(uploadsBefore);
    expect(frontend.writes).toBeEmpty();
    expect(release.changes).toBeEmpty();
  },
  timeout
);

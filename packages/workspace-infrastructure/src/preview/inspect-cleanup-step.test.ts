import { expect, test } from "bun:test";
import {
  previewDeliverySteps,
  previewQueueTopics,
} from "@deskohub/workspace-cloud-run/preview-environment";
import {
  inspectDeploymentsReadOnly,
  inspectRegistryReadOnly,
  inspectReleaseReadOnly,
} from "./preview-cleanup-review.test-utils";
import { previewAction } from "./preview-environment.test-utils";
import { onLastRead } from "./preview-review-observations.test-utils";

const { inspectPreviewCleanupStep } = await previewAction(
  "inspect-cleanup-step"
);
const {
  deploymentStepReaderInput,
  registryStepReaderInput,
  releaseStepReaderInput,
} = await import(
  new URL("./inspect-cleanup-step.test-utils.mjs", import.meta.url).href
);
const { registryFixture } = await import(
  new URL("./registry-finalization.test-utils.mjs", import.meta.url).href
);
const { retirePreviewRegistry } = await import(
  new URL("./retire-preview-registry.mjs", import.meta.url).href
);
const { frontendFor } = await import(
  new URL("./preview-deployment-retirement.test-utils.mjs", import.meta.url)
    .href
);
const { retireNextPreviewDeployment } = await previewAction(
  "deployment-retirement-controller"
);
const { releaseFixture } = await import(
  new URL("./approval-release.test-utils.mjs", import.meta.url).href
);
const { releasePreviewApproval } = await previewAction(
  "approval-release-controller"
);
const { updatedRegistry } = await import(
  new URL("./updated-registry.test-utils.mjs", import.meta.url).href
);
const { queueRemovalFixture } = await import(
  new URL("./preview-queue-removal.test-utils.mjs", import.meta.url).href
);
const { sampleClosedDrain } = await previewAction("closure-controller");

const refused = { state: "unknown", reason: "cleanup-step-unverified" };
const alert = { state: "alert", reason: "database-retired-with-work" };
const timeout = 240000;

test(
  "guides standalone merged cleanup from registry retirement through deployment retirement to cleanup-verified with zero mutations",
  async () => {
    const prior = await registryFixture({ merged: true });
    const { options, pair, hooks, otherRefs, repo, images, journals } = prior;
    const uploadsBefore = journals.uploads().length;
    const mergedAbsent = { merged: true, database: "absent" };

    // 1. Before registry retirement: registry phase advises retire-registry without Vercel access.
    const awaitingRegistry = await inspectRegistryReadOnly(options);
    expect(awaitingRegistry.result).toEqual({
      state: "retire-registry",
      ...mergedAbsent,
    });
    expect(journals.uploads()).toHaveLength(uploadsBefore);

    // Partial delivery history refuses cleanly.
    const lastDelivery = previewDeliverySteps.at(-1)?.id;
    const lastCompletion = pair(lastDelivery, "completion");
    const savedDeliveryCompletion = lastCompletion.live;
    lastCompletion.live = undefined;
    expect((await inspectRegistryReadOnly(options)).result).toEqual(refused);
    lastCompletion.live = savedDeliveryCompletion;

    // Non-true verifyRegistryUnused refuses cleanly.
    for (const answer of [false, "true", 1, null]) {
      hooks.unused = () => answer;
      expect((await inspectRegistryReadOnly(options)).result).toEqual(refused);
    }
    delete hooks.unused;

    // Started image-repository intent without completion refuses cleanly.
    const repoIntent = pair("image-repository", "intent");
    repoIntent.live = {
      generation: "701",
      bytes: savedDeliveryCompletion.bytes,
    };
    expect((await inspectRegistryReadOnly(options)).result).toEqual(refused);
    repoIntent.live = undefined;

    // Deployments & release phases refuse before cloud removal without touching Vercel or settings.
    const preCloudFrontend = frontendFor(prior);
    const preCloudRelease = releaseFixture(preCloudFrontend);
    expect(
      (await inspectDeploymentsReadOnly(preCloudFrontend.options)).result
    ).toEqual(refused);
    expect(preCloudFrontend.reads).toBeEmpty();
    expect(preCloudFrontend.writes).toBeEmpty();
    expect(
      (await inspectReleaseReadOnly(preCloudRelease.options)).result
    ).toEqual(refused);
    expect(preCloudRelease.readSettings).toBeEmpty();
    expect(preCloudRelease.changes).toBeEmpty();

    // 2. Retire the registry: registry phase now confirms cloud-removed with zero writes.
    expect(await retirePreviewRegistry(options)).toEqual({
      state: "registry-retired",
    });
    const uploadsAfterRegistry = journals.uploads().length;
    const cloudRemoved = await inspectRegistryReadOnly(options);
    expect(cloudRemoved.result).toEqual({
      state: "cloud-removed",
      ...mergedAbsent,
    });
    expect(journals.uploads()).toHaveLength(uploadsAfterRegistry);

    // Cloud Run revision referencing retired image or mid-flight verifyRegistryUnused flip refuses.
    otherRefs.revisions.push({
      name: "projects/deskohub-workspace-sandbox/locations/europe-west1/services/other/revisions/other-00001-x",
      containers: [{ image: `${repo.image}@${images[0].digest}` }],
    });
    expect((await inspectRegistryReadOnly(options)).result).toEqual(refused);
    otherRefs.revisions.length = 0;

    let unusedCalls = 0;
    hooks.unused = () => ++unusedCalls === 1;
    expect((await inspectRegistryReadOnly(options)).result).toEqual(refused);
    expect(unusedCalls).toBeGreaterThanOrEqual(2);
    delete hooks.unused;

    // 3. Deployments phase: unsealed inventory -> retire-deployment, release refuses without settings read.
    const frontend = frontendFor(prior);
    const {
      options: frontendOptions,
      earlier,
      approved,
      record,
      entries,
      writes: frontendWrites,
      deleted,
      events,
    } = frontend;
    expect((await inspectDeploymentsReadOnly(frontendOptions)).result).toEqual({
      state: "retire-deployment",
      ...mergedAbsent,
    });
    expect(frontendWrites).toBeEmpty();
    expect(deleted).toBeEmpty();

    const preFrontendRelease = releaseFixture(frontend);
    expect(
      (await inspectReleaseReadOnly(preFrontendRelease.options)).result
    ).toEqual(refused);
    expect(preFrontendRelease.readSettings).toBeEmpty();

    // Non-true verifyFrontendUnused refuses.
    events.idle = () => false;
    expect((await inspectDeploymentsReadOnly(frontendOptions)).result).toEqual(
      refused
    );
    delete events.idle;

    // Retire first deployment -> second deployment still advises retire-deployment.
    expect(await retireNextPreviewDeployment(frontendOptions)).toEqual({
      state: "deployment-removed",
      deployment_id: earlier,
    });
    const writesAfterFirst = frontendWrites.length;
    const remainingDeployment =
      await inspectDeploymentsReadOnly(frontendOptions);
    expect(remainingDeployment.result).toEqual({
      state: "retire-deployment",
      ...mergedAbsent,
    });
    expect(frontendWrites).toHaveLength(writesAfterFirst);

    // Interrupted deployment intent (still present on Vercel) refuses cleanly.
    const approvedIntent = record(approved);
    approvedIntent.live = {
      generation: "801",
      bytes: record(earlier).live.bytes,
    };
    expect((await inspectDeploymentsReadOnly(frontendOptions)).result).toEqual(
      refused
    );
    approvedIntent.live = undefined;

    // Soft-deleted plan refuses cleanly.
    record().softDeleted.push({ generation: "802" });
    expect((await inspectDeploymentsReadOnly(frontendOptions)).result).toEqual(
      refused
    );
    record().softDeleted.length = 0;

    // Mid-flight drift on last Vercel branch listing refuses cleanly.
    const driftListing = onLastRead(
      remainingDeployment.transport.calls,
      (call) =>
        call.host === "api.vercel.com" && call.path === "/v7/deployments",
      () => {
        frontend.add("dpl_late", "9".repeat(40), 500);
      }
    );
    expect(
      (await inspectDeploymentsReadOnly(frontendOptions, driftListing)).result
    ).toEqual(refused);
    entries.delete("dpl_late");

    // Retire final deployment -> deployments phase advises deployments-removed.
    expect(await retireNextPreviewDeployment(frontendOptions)).toEqual({
      state: "deployment-removed",
      deployment_id: approved,
    });
    const writesAfterAllDeployments = frontendWrites.length;
    expect((await inspectDeploymentsReadOnly(frontendOptions)).result).toEqual({
      state: "deployments-removed",
      ...mergedAbsent,
    });
    expect(frontendWrites).toHaveLength(writesAfterAllDeployments);

    // 4. Release phase: ready for approval release, then cleanup-verified only after releasePreviewApproval.
    const release = releaseFixture(frontend);
    const {
      options: releaseOptions,
      changes,
      permissions,
      readSettings,
      external,
      state,
      hooks: releaseHooks,
      seal,
    } = release;
    const ready = await inspectReleaseReadOnly(releaseOptions);
    expect(ready.result).toEqual({
      state: "release-approval",
      ...mergedAbsent,
    });
    expect(changes).toBeEmpty();
    expect(permissions).toBeEmpty();
    expect(readSettings.length).toBeGreaterThanOrEqual(1);
    expect(external.length).toBeGreaterThanOrEqual(1);

    // Failing branch settings, external cleanup, pass-2 settings drift or soft-deleted seal refuse.
    state.complete = false;
    expect((await inspectReleaseReadOnly(releaseOptions)).result).toEqual(
      refused
    );
    state.complete = true;

    state.entries.push({ id: "remaining-setting" });
    expect((await inspectReleaseReadOnly(releaseOptions)).result).toEqual(
      refused
    );
    state.entries.length = 0;

    releaseHooks.external = () => false;
    expect((await inspectReleaseReadOnly(releaseOptions)).result).toEqual(
      refused
    );
    delete releaseHooks.external;

    let settingsChecks = 0;
    releaseHooks.settings = () => ({
      ...state,
      complete: ++settingsChecks === 1,
    });
    expect((await inspectReleaseReadOnly(releaseOptions)).result).toEqual(
      refused
    );
    expect(settingsChecks).toBeGreaterThanOrEqual(2);
    delete releaseHooks.settings;

    seal.softDeleted.push({ generation: "901" });
    expect((await inspectReleaseReadOnly(releaseOptions)).result).toEqual(
      refused
    );
    seal.softDeleted.length = 0;

    // Release approval -> release phase confirms cleanup-verified via verifyReleasedPreview.
    expect(await releasePreviewApproval(releaseOptions)).toEqual({
      state: "cleanup-verified",
      ...mergedAbsent,
    });
    const settingsBeforeVerify = readSettings.length;
    const permissionsBeforeVerify = permissions.length;
    expect((await inspectReleaseReadOnly(releaseOptions)).result).toEqual({
      state: "cleanup-verified",
      ...mergedAbsent,
    });
    expect(changes).toEqual(["seal", "approval"]);
    expect(permissions).toHaveLength(permissionsBeforeVerify);
    // verifyReleasedPreview performs exactly one verified settings callback read.
    expect(readSettings).toHaveLength(settingsBeforeVerify + 1);

    // Earlier phases refuse once approval is released.
    expect((await inspectRegistryReadOnly(releaseOptions)).result).toEqual(
      refused
    );
    expect((await inspectDeploymentsReadOnly(releaseOptions)).result).toEqual(
      refused
    );

    // Tampered seal or reappearing deployment after release refuses cleanly.
    const originalSeal = seal.live;
    const sealPayload = JSON.parse(
      new TextDecoder().decode(originalSeal.bytes)
    );
    seal.live = {
      ...originalSeal,
      bytes: new TextEncoder().encode(
        JSON.stringify({ ...sealPayload, cleanup_digest: "4".repeat(64) })
      ),
    };
    expect((await inspectReleaseReadOnly(releaseOptions)).result).toEqual(
      refused
    );
    seal.live = originalSeal;

    frontend.add("dpl_after_release", "7".repeat(40), 500);
    expect((await inspectReleaseReadOnly(releaseOptions)).result).toEqual(
      refused
    );
    entries.delete("dpl_after_release");
    expect((await inspectReleaseReadOnly(releaseOptions)).result).toEqual({
      state: "cleanup-verified",
      ...mergedAbsent,
    });
  },
  timeout
);

test(
  "distinguishes unsealed empty deployments, integration-cleanup wait, interrupted release, lost ledger reply and stranded-work alerts on close",
  async () => {
    const prior = await registryFixture({ merged: false });
    const { options, current } = prior;
    const closedPresent = { merged: false, database: "present" };
    const closedAbsent = { merged: false, database: "absent" };

    expect((await inspectRegistryReadOnly(options)).result).toEqual({
      state: "retire-registry",
      ...closedPresent,
    });
    expect(await retirePreviewRegistry(options)).toEqual({
      state: "registry-retired",
    });
    expect((await inspectRegistryReadOnly(options)).result).toEqual({
      state: "cloud-removed",
      ...closedPresent,
    });

    // Empty unsealed deployment inventory still needs frontend review to seal the empty plan.
    const emptyFrontend = frontendFor(prior);
    emptyFrontend.entries.clear();
    expect(
      (await inspectDeploymentsReadOnly(emptyFrontend.options)).result
    ).toEqual({
      state: "retire-deployment",
      ...closedPresent,
    });
    expect(emptyFrontend.writes).toBeEmpty();
    const unsealedRelease = releaseFixture(emptyFrontend);
    expect(
      (await inspectReleaseReadOnly(unsealedRelease.options)).result
    ).toEqual(refused);
    expect(unsealedRelease.readSettings).toBeEmpty();
    expect(await retireNextPreviewDeployment(emptyFrontend.options)).toEqual({
      state: "deployments-removed",
      ...closedPresent,
    });
    expect(
      (await inspectDeploymentsReadOnly(emptyFrontend.options)).result
    ).toEqual({
      state: "deployments-removed",
      ...closedPresent,
    });

    // Normal closed-without-merge frontend: release refuses before all deployments are retired.
    const frontend = frontendFor(prior);
    const preFinishRelease = releaseFixture(frontend);
    expect(
      (await inspectReleaseReadOnly(preFinishRelease.options)).result
    ).toEqual(refused);
    expect(preFinishRelease.readSettings).toBeEmpty();

    for (const id of [frontend.earlier, frontend.approved]) {
      expect(await retireNextPreviewDeployment(frontend.options)).toEqual({
        state: "deployment-removed",
        deployment_id: id,
      });
    }
    expect((await inspectDeploymentsReadOnly(frontend.options)).result).toEqual(
      {
        state: "deployments-removed",
        ...closedPresent,
      }
    );

    // Waiting on Neon integration while database is still present -> wait: integration-cleanup without reading branch settings.
    const waitingRelease = releaseFixture(frontend);
    expect(
      (await inspectReleaseReadOnly(waitingRelease.options)).result
    ).toEqual({
      state: "wait",
      reason: "integration-cleanup",
      ...closedPresent,
    });
    expect(waitingRelease.readSettings).toBeEmpty();
    expect(waitingRelease.changes).toBeEmpty();

    // Neon integration retires branch -> release-approval.
    current.capture.retired = true;
    expect(
      (await inspectReleaseReadOnly(waitingRelease.options)).result
    ).toEqual({
      state: "release-approval",
      ...closedAbsent,
    });
    expect(waitingRelease.changes).toBeEmpty();

    // Interrupted release (seal exists, ledger row NOT removed): refuses cleanly.
    waitingRelease.hooks.authorize = () => !waitingRelease.seal.live;
    expect((await releasePreviewApproval(waitingRelease.options)).state).toBe(
      "unknown"
    );
    expect(waitingRelease.changes).toEqual(["seal"]);
    expect(waitingRelease.seal.live).toBeDefined();
    delete waitingRelease.hooks.authorize;
    expect(
      (await inspectReleaseReadOnly(waitingRelease.options)).result
    ).toEqual(refused);

    // Lost ledger reply where approval row WAS removed -> release phase confirms cleanup-verified via verifyReleasedPreview.
    const lostReply = releaseFixture(frontend);
    lostReply.hooks.changed = () => {
      throw new Error("lost ledger upload reply");
    };
    expect((await releasePreviewApproval(lostReply.options)).state).toBe(
      "unknown"
    );
    delete lostReply.hooks.changed;
    expect((await inspectReleaseReadOnly(lostReply.options)).result).toEqual({
      state: "cleanup-verified",
      ...closedAbsent,
    });

    // Branch returning after release refuses cleanly (never wait: integration-cleanup).
    current.capture.retired = false;
    expect((await inspectReleaseReadOnly(lostReply.options)).result).toEqual(
      refused
    );
    current.capture.retired = true;
    expect((await inspectReleaseReadOnly(lostReply.options)).result).toEqual({
      state: "cleanup-verified",
      ...closedAbsent,
    });
  },
  timeout
);

test(
  "verifies updated preview publication history through registry, deployments, integration wait and approval release",
  async () => {
    const prior = await updatedRegistry(false);
    const { options, current, otherRefs, repo, images, scope } = prior;
    const closedPresent = { merged: false, database: "present" };
    const closedAbsent = { merged: false, database: "absent" };

    // Missing publication tokens refuse.
    const withoutPub = registryStepReaderInput(options);
    delete withoutPub.changeAccessToken;
    delete withoutPub.progressAccessToken;
    expect(await inspectPreviewCleanupStep(withoutPub)).toEqual(refused);

    // Cloud Run service referencing an old publication image refuses retire-registry.
    otherRefs.services.push({
      name: "projects/deskohub-workspace-sandbox/locations/europe-west1/services/other-preview",
      template: {
        containers: [{ image: `${repo.image}:${images[0].tag}` }],
      },
    });
    expect((await inspectRegistryReadOnly(options)).result).toEqual(refused);
    otherRefs.services.length = 0;

    // 1. Registry phase: retire-registry -> retirePreviewRegistry -> cloud-removed.
    expect((await inspectRegistryReadOnly(options)).result).toEqual({
      state: "retire-registry",
      ...closedPresent,
    });
    expect(await retirePreviewRegistry(options)).toEqual({
      state: "registry-retired",
    });
    expect((await inspectRegistryReadOnly(options)).result).toEqual({
      state: "cloud-removed",
      ...closedPresent,
    });

    // 2. Deployments phase across all 3 deployments (historical + earlier + approved).
    const frontend = frontendFor(prior);
    const historicalId = scope.publication.history[0].deployment_id;
    const withoutPubDeploy = deploymentStepReaderInput(frontend.options);
    delete withoutPubDeploy.changeAccessToken;
    delete withoutPubDeploy.progressAccessToken;
    expect(await inspectPreviewCleanupStep(withoutPubDeploy)).toEqual(refused);

    for (const id of [historicalId, frontend.earlier, frontend.approved]) {
      expect(
        (await inspectDeploymentsReadOnly(frontend.options)).result
      ).toEqual({
        state: "retire-deployment",
        ...closedPresent,
      });
      expect(await retireNextPreviewDeployment(frontend.options)).toEqual({
        state: "deployment-removed",
        deployment_id: id,
      });
    }
    expect((await inspectDeploymentsReadOnly(frontend.options)).result).toEqual(
      {
        state: "deployments-removed",
        ...closedPresent,
      }
    );

    // 3. Release phase: integration wait -> branch retired -> release-approval -> cleanup-verified.
    const release = releaseFixture(frontend);
    expect((await inspectReleaseReadOnly(release.options)).result).toEqual({
      state: "wait",
      reason: "integration-cleanup",
      ...closedPresent,
    });
    current.capture.retired = true;

    const withoutPubRelease = releaseStepReaderInput(release.options);
    delete withoutPubRelease.changeAccessToken;
    delete withoutPubRelease.progressAccessToken;
    expect(await inspectPreviewCleanupStep(withoutPubRelease)).toEqual(refused);

    expect((await inspectReleaseReadOnly(release.options)).result).toEqual({
      state: "release-approval",
      ...closedAbsent,
    });

    // Tampered publication history refuses cleanly.
    const publishing = current.progress("publishing");
    publishing.softDeleted.push("919411");
    expect((await inspectReleaseReadOnly(release.options)).result).toEqual(
      refused
    );
    publishing.softDeleted.length = 0;

    expect(await releasePreviewApproval(release.options)).toEqual({
      state: "cleanup-verified",
      ...closedAbsent,
    });
    expect((await inspectReleaseReadOnly(release.options)).result).toEqual({
      state: "cleanup-verified",
      ...closedAbsent,
    });
  },
  timeout
);

test("preserves database-retired-with-work alerts across registry, deployments and release phases including soft-deleted seals", async () => {
  const current = await queueRemovalFixture().closed();
  const baseOptions = {
    ...current.options,
    retirementAccessToken: "synthetic-retirement",
    verifyRegistryUnused: async () => true,
    deploymentJournalAccessToken: "synthetic-deployment-journal",
    verifyFrontendUnused: async () => true,
  };
  const { scope } = await current.inspect();
  const snapshot = await sampleClosedDrain(baseOptions);
  const { options, seal, changes, permissions } = releaseFixture({
    current,
    options: baseOptions,
    scope,
    snapshot,
  });
  current.cloud.tasks.set(current.name(previewQueueTopics[0]), {
    tasks: [{}],
  });

  expect((await inspectRegistryReadOnly(options)).result).toEqual(alert);
  expect((await inspectDeploymentsReadOnly(options)).result).toEqual(alert);
  expect((await inspectReleaseReadOnly(options)).result).toEqual(alert);

  // Alert stays urgent even when a prior release seal was soft-deleted.
  seal.softDeleted.push({ generation: "42" });
  expect((await inspectReleaseReadOnly(options)).result).toEqual(alert);
  seal.softDeleted.length = 0;

  expect(changes).toBeEmpty();
  expect(permissions).toBeEmpty();
}, 30000);

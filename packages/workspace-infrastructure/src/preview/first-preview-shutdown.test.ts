import { expect, test } from "bun:test";
import {
  previewDeliverySteps,
  previewQueueTopics,
  previewSandboxProjectNumber,
} from "@deskohub/workspace-cloud-run/preview-environment";

import {
  inspectDeliveryReadOnly,
  inspectDeploymentsReadOnly,
  inspectRegistryReadOnly,
  inspectReleaseReadOnly,
} from "./preview-cleanup-review.test-utils";

const { installedDatabaseValue, installedSettingsValue } = await import(
  new URL(
    "../../../../.github/actions/workspace-backend-preview/initial-database.test-utils.mjs",
    import.meta.url
  ).href
);
const { firstPreviewClosure } = await import(
  new URL("./first-preview-shutdown.test-utils.mjs", import.meta.url).href
);
const { frontendFor } = await import(
  new URL("./preview-deployment-retirement.test-utils.mjs", import.meta.url)
    .href
);
const { releaseFixture } = await import(
  new URL("./approval-release.test-utils.mjs", import.meta.url).href
);
const { queueName } = await import(
  new URL(
    "../../../../.github/actions/workspace-backend-preview/queue.test-utils.mjs",
    import.meta.url
  ).href
);
const { digestOf } = await import(
  new URL(
    "../../../../.github/actions/workspace-backend-preview/registry.test-utils.mjs",
    import.meta.url
  ).href
);
const { planPreviewClosure } = await import(
  new URL("./plan-preview-closure.mjs", import.meta.url).href
);
const { closureReaderInput, observeClosureTransport } = await import(
  new URL("./preview-review.test-utils.mjs", import.meta.url).href
);
const { verifyClosedPreviewDrain } = await import(
  new URL(
    "../../../../.github/actions/workspace-backend-preview/drain-controller.mjs",
    import.meta.url
  ).href
);
const { removeNextPreviewQueue } = await import(
  new URL("./remove-drained-queue.mjs", import.meta.url).href
);
const { retireNextPreviewDelivery } = await import(
  new URL("./retire-preview-delivery.mjs", import.meta.url).href
);
const { retirePreviewRegistry, verifyPreviewCloudRemoval } = await import(
  new URL("./retire-preview-registry.mjs", import.meta.url).href
);
const { retireNextPreviewDeployment, verifyPreviewDeploymentsRemoved } =
  await import(
    new URL(
      "../../../../.github/actions/workspace-backend-preview/deployment-retirement-controller.mjs",
      import.meta.url
    ).href
  );
const { releasePreviewApproval, verifyReleasedPreview } = await import(
  new URL(
    "../../../../.github/actions/workspace-backend-preview/approval-release-controller.mjs",
    import.meta.url
  ).href
);

type Row = { pr_number: string };
type Live = { service: { etag: string }; revision: { name: string } };

// Everything the sandbox holds for one environment, by provider.
const holdings = (
  mock: {
    running: Map<string, Live>;
    storage: { objects: Map<string, unknown> };
    resources: Map<string, unknown>;
    sandbox: { queues: { queues: Map<string, unknown> } };
  },
  environment: string
) => {
  const own = <Value>(map: Map<string, Value>) =>
    structuredClone([...map].filter(([key]) => key.includes(environment)));
  return {
    services: own(mock.running),
    state: own(mock.storage.objects),
    resources: own(mock.resources),
    queues: own(mock.sandbox.queues.queues),
  };
};

test.each([
  ["merged", true, false],
  ["closed with its branch still present", false, false],
  ["merged after recording both installations", true, true],
])(
  "a first preview published by its own journey drains, closes and is removed when %s",
  async (_, merged, installed) => {
    const closure = await firstPreviewClosure({ merged, installed });
    const { journey, sibling, original, options, approval, capture } = closure;
    const { suite, world, desired, deploymentId, ledger } = journey;
    const environment = desired.environment_id;
    const mock = original.mock;

    // The state every later fixture uses is the journey's own.
    expect(mock).toBe(journey.sandbox);
    expect(original.journals).toBe(journey.journal);
    expect(original.ledger).toBe(ledger);
    expect(approval.vercel_deployment_id).toBe(deploymentId);
    const siblingProof = await sibling.observe();
    expect(siblingProof.state).toBe("observed");
    const secretFor = (id: string, name: "database" | "settings") =>
      mock.sandbox.secrets.get(
        `projects/${previewSandboxProjectNumber}/secrets/${id}-${name}`
      );
    const other = sibling.desired.environment_id;
    const siblingSigner = secretFor(other, "settings");
    const siblingAccount = sibling.desired.resources.service_accounts.api;
    const originalSettings = installedSettingsValue(
      siblingSigner,
      siblingAccount
    );
    expect(Boolean(originalSettings)).toBe(true);
    const settings = secretFor(environment, "settings");
    const ownSettings = installedSettingsValue(
      settings,
      desired.resources.service_accounts.api
    );
    expect(Boolean(ownSettings)).toBe(true);
    expect(ownSettings === originalSettings).toBe(false);
    const database = secretFor(environment, "database");
    const siblingDatabase = secretFor(other, "database");
    const { api, worker } = desired.resources.service_accounts;
    const ownConnection = installedDatabaseValue(database, api);
    const otherConnection = installedDatabaseValue(
      siblingDatabase,
      siblingAccount
    );
    // Keep connection strings out of failure messages.
    expect(Boolean(ownConnection && otherConnection)).toBe(true);
    expect(ownConnection === otherConnection).toBe(false);
    expect(installedDatabaseValue(database, siblingAccount) === undefined).toBe(
      true
    );
    expect(installedDatabaseValue(siblingDatabase, worker) === undefined).toBe(
      true
    );
    const expectSiblingDatabase = () => {
      expect(secretFor(other, "database") === siblingDatabase).toBe(true);
      expect(
        installedDatabaseValue(
          siblingDatabase,
          sibling.desired.resources.service_accounts.worker
        ) === otherConnection
      ).toBe(true);
    };
    expectSiblingDatabase();
    const published = holdings(mock, environment);
    expect(published.services).toHaveLength(3);
    expect(published.queues).toHaveLength(previewQueueTopics.length);
    const image = desired.version.image_tag;
    const pushed = digestOf(suite.images[image].manifest);
    const row = structuredClone(
      suite.registryState.objects.get(journey.registryRow)
    );
    expect(row.body.status).toBe("created");
    const repository = journey.repository();
    const registryWrites = journey.registryWrites.length;
    expect(repository).toBeDefined();
    const records = journey.approvals();
    expect(records.approvals).toHaveLength(2);
    const ledgerVersions = structuredClone(ledger.versions);

    // The sibling's own publication, which no step may touch.
    const siblingState = () => ({
      ...holdings(mock, other),
      row: suite.registryState.objects.get(sibling.registryRow),
      repository: sibling.repository(),
      image: suite.images[sibling.desired.version.image_tag],
      deployment: world.deployments.get(sibling.deploymentId),
      branch: world.branches.get(`br-pr-${sibling.pr.number}`),
    });
    const before = structuredClone(siblingState());
    expect(before.services).toHaveLength(3);

    await closure.drain();
    expect(installedDatabaseValue(database, worker) === ownConnection).toBe(
      true
    );
    expectSiblingDatabase();
    expect(capture.uploads).toBe(1);
    expect(capture.confirmations).toBe(1);
    await closure.close();
    expect(journey.pr.merged).toBe(merged);
    expect(world.branches.has(closure.branchId)).toBe(true);
    const transport = observeClosureTransport(options.request);
    const plan = () =>
      planPreviewClosure(
        closureReaderInput(options, { request: transport.request })
      );
    expect(await plan()).toEqual({
      state: "verify-closed-drain",
      next: "verifyClosedPreviewDrain",
      pr_number: Number(desired.resources.pr_number),
      head_sha: desired.version.head_sha,
      merged,
      database: "present",
    });
    expect(transport.writes).toBeEmpty();
    expect(await verifyClosedPreviewDrain(options)).toEqual({
      state: "verified",
      merged,
      database: "present",
    });

    // Closure leaves the registry row as the journey wrote it.
    expect(suite.registryState.objects.get(journey.registryRow)).toEqual(row);

    // Queue removal runs over the journey's own queues and Alchemy rows.
    const cleanup = await closure.cleanup();
    expect(cleanup.current.mock).toBe(mock);
    expect(cleanup.journals).toBe(journey.journal);
    expect(cleanup.registry).toBe(original.registry);
    for (const topic of previewQueueTopics) {
      expect(mock.sandbox.queues.queues.has(queueName(desired, topic))).toBe(
        false
      );
    }
    expect(cleanup.current.removed).toEqual(previewQueueTopics);
    // A closure intake decision cannot be reused as cleanup progress.
    expect(await plan()).toEqual({
      state: "refused",
      reason: "stage-partly-retired",
    });
    expect(transport.writes).toBeEmpty();

    const input = cleanup.options;
    expect(await removeNextPreviewQueue(input)).toEqual({
      state: "queues-removed",
    });
    expect(cleanup.current.removed).toEqual(previewQueueTopics);

    // Delivery removes the very services, revisions, secret and accounts
    // the journey's provision created, in order.
    expect(
      [...cleanup.owned.values()].map(
        (live: { service: { name: string } }) => live.service.name
      )
    ).toEqual(published.services.map(([name]) => name));
    const pins = (lives: Live[]) =>
      lives.map(({ service, revision }) => [service.etag, revision.name]);
    expect(pins([...cleanup.owned.values()])).toEqual(
      pins(published.services.map(([, live]) => live))
    );
    const present = { merged, database: "present" };
    const record = journey.publication.provisioned.record;
    const siblingRecord = sibling.publication.provisioned.record;
    const siblingBinding = installed
      ? siblingRecord.runtime.frontend()
      : undefined;
    const retireRecord = async (step: string) => {
      expect(
        await retireNextPreviewDelivery({
          ...input,
          recordRetirementAccess: record.retirementAccess,
        })
      ).toEqual({ state: "delivery-retired", step });
    };
    if (installed) {
      expect((await inspectDeliveryReadOnly(input)).result).toEqual({
        state: "retire-delivery-step",
        step: "record-frontend",
        ...present,
      });
      expect(record.runtime.frontend()).toBeInstanceOf(Uint8Array);
      await retireRecord("record-frontend");
      expect(() => record.runtime.frontend()).toThrow();
    }
    for (const step of previewDeliverySteps) {
      if (installed && step.id === "database-access") {
        await retireRecord("record-services");
        await retireRecord("record-container");
        expect(record.secret()).toBeUndefined();
        expect(siblingRecord.runtime.frontend()).toEqual(siblingBinding);
      }
      expect(await retireNextPreviewDelivery(input)).toEqual({
        state: "delivery-retired",
        step: step.id,
      });
      if (step.id === "database-access") {
        expect(installedDatabaseValue(database, worker) === undefined).toBe(
          true
        );
        expectSiblingDatabase();
      }
    }
    const writes = cleanup.writes.length;
    expect((await retireNextPreviewDelivery(input)).state).toBe(
      "delivery-removed"
    );
    expect(cleanup.writes).toHaveLength(writes);
    expect(secretFor(environment, "database") === undefined).toBe(true);
    expect(installedDatabaseValue(database, api) === undefined).toBe(true);
    expect(secretFor(environment, "settings") === undefined).toBe(true);
    expect(
      installedSettingsValue(
        settings,
        desired.resources.service_accounts.api
      ) === undefined
    ).toBe(true);
    expect(holdings(mock, environment)).toEqual({
      services: [],
      state: [],
      resources: [],
      queues: [],
    });

    // The registry removes the repository the journey created and its
    // pushed image, then the Alchemy row it wrote.
    expect(cleanup.images).toEqual([{ tag: image, digest: pushed }]);
    if (installed) {
      expect((await inspectDeliveryReadOnly(input)).result).toEqual({
        state: "review-registry",
        ...present,
      });
      expect((await inspectRegistryReadOnly(input)).result).toEqual({
        state: "retire-registry",
        ...present,
      });
    }
    expect(await retirePreviewRegistry(input)).toEqual({
      state: "registry-retired",
    });
    expect(suite.repositories.has(`/v1/${repository.name}`)).toBe(false);
    expect(suite.images[image]).toBeUndefined();
    expect(suite.registryState.objects.has(journey.registryRow)).toBe(false);
    expect(journey.registryWrites.slice(registryWrites)).toEqual([
      "lease",
      "deleting",
      "delete",
      "release",
    ]);
    const registryDeletes = () =>
      cleanup.calls.filter(
        ({ method, url }: { method: string; url: URL }) =>
          method === "DELETE" &&
          url.hostname === "artifactregistry.googleapis.com"
      ).length;
    expect(registryDeletes()).toBe(1);
    const cloudRemoved = {
      state: "cloud-removed",
      merged,
      database: "present",
    };
    if (installed)
      expect((await inspectRegistryReadOnly(input)).result).toEqual(
        cloudRemoved
      );
    expect(await verifyPreviewCloudRemoval(input)).toEqual(cloudRemoved);
    expect((await retirePreviewRegistry(input)).state).toBe("unknown");
    expect(registryDeletes()).toBe(1);

    // The Vercel deployment the request created is the one removed.
    const frontend = frontendFor(cleanup, original);
    expect(frontend.entries).toBe(original.entries);
    expect(frontend.approved).toBe(deploymentId);
    expect([...frontend.entries.keys()]).toEqual([deploymentId]);
    const removal = [deploymentId];
    if (installed)
      expect(
        (await inspectDeploymentsReadOnly(frontend.options)).result
      ).toEqual({ state: "retire-deployment", ...present });
    expect(await retireNextPreviewDeployment(frontend.options)).toEqual({
      state: "deployment-removed",
      deployment_id: deploymentId,
    });
    expect(frontend.deleted).toEqual(removal);
    expect(world.deployments.has(deploymentId)).toBe(false);
    if (installed)
      expect(
        (await inspectDeploymentsReadOnly(frontend.options)).result
      ).toEqual({ state: "deployments-removed", ...present });
    expect(await verifyPreviewDeploymentsRemoved(frontend.options)).toEqual({
      state: "deployments-removed",
      merged,
      database: "present",
    });
    expect(
      (await retireNextPreviewDeployment(frontend.options)).state
    ).not.toBe("deployment-removed");
    expect(frontend.deleted).toEqual(removal);

    // The original approval stays until the integration removes the
    // database branch; automation never deletes it.
    const release = releaseFixture(frontend, original);
    expect(release.ledger).toBe(ledger);
    expect(ledger.versions).toEqual(ledgerVersions);
    if (installed)
      expect((await inspectReleaseReadOnly(release.options)).result).toEqual({
        state: "wait",
        reason: "integration-cleanup",
        ...present,
      });
    expect(await releasePreviewApproval(release.options)).toEqual({
      state: "wait",
      reason: "integration-cleanup",
      database: "present",
      merged,
    });
    expect(release.changes).toEqual([]);
    expect(world.branches.has(closure.branchId)).toBe(true);
    closure.removeIntegration();
    const terminal = { state: "cleanup-verified", merged, database: "absent" };
    if (installed)
      expect((await inspectReleaseReadOnly(release.options)).result).toEqual({
        ...terminal,
        state: "release-approval",
      });
    expect(await releasePreviewApproval(release.options)).toEqual(terminal);
    expect(release.changes).toEqual(["seal", "approval"]);
    expect(
      ledger.versions
        .slice(0, -1)
        .map(
          ({ generation, bytes }: { generation: string; bytes: string }) => ({
            generation,
            bytes,
          })
        )
    ).toEqual(
      ledgerVersions.map(
        ({ generation, bytes }: { generation: string; bytes: string }) => ({
          generation,
          bytes,
        })
      )
    );
    const released = journey.approvals();
    expect(released.generation).not.toBe(records.generation);
    expect(released.approvals).toEqual(
      records.approvals.filter(
        (item: Row) => item.pr_number !== approval.pr_number
      )
    );
    const readonly = {
      ...release.options,
      approvalRetirementAccessToken: undefined,
      authorizeApprovalRelease: undefined,
      vercelRemovalAccessToken: undefined,
    };
    if (installed)
      expect((await inspectReleaseReadOnly(readonly)).result).toEqual(terminal);
    expect(await verifyReleasedPreview(readonly)).toEqual(terminal);

    // Nothing replays after success, and the sibling is untouched.
    expect((await releasePreviewApproval(release.options)).state).toBe(
      "unknown"
    );
    expect(release.changes).toEqual(["seal", "approval"]);
    expect(journey.approvals()).toEqual(released);
    // Without its approval no earlier step can act on the environment.
    for (const step of [
      () => removeNextPreviewQueue(input),
      () => retireNextPreviewDelivery(input),
      () => retirePreviewRegistry(input),
      () => retireNextPreviewDeployment(frontend.options),
    ]) {
      expect((await step()).state).toBe("unknown");
    }
    expect(cleanup.current.removed).toEqual(previewQueueTopics);
    expect(cleanup.writes).toHaveLength(writes);
    expect(registryDeletes()).toBe(1);
    expect(frontend.deleted).toEqual(removal);
    expectSiblingDatabase();
    expect(secretFor(other, "settings") === siblingSigner).toBe(true);
    expect(
      installedSettingsValue(siblingSigner, siblingAccount) === originalSettings
    ).toBe(true);
    expect(siblingState()).toEqual(before);
    expect(await sibling.observe()).toEqual(siblingProof);
    if (installed) {
      expect(siblingRecord.runtime.frontend()).toEqual(siblingBinding);
      expect(record.rejected).toBeEmpty();
      expect(siblingRecord.rejected).toBeEmpty();
    }
    // Only the integration removed the database branch.
    const neon = closure.calls.filter(
      ({ url }: { url: URL }) => url.host === "console.neon.tech"
    );
    expect(neon.length).toBeGreaterThan(0);
    expect(
      neon.filter(
        ({ method }: { method?: string }) => (method ?? "GET") !== "GET"
      )
    ).toEqual([]);
  },
  300000
);

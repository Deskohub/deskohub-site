import { expect, test } from "bun:test";
import { previewQueueTopics } from "@deskohub/workspace-cloud-run/preview-environment";

const { queueRemovalFixture } = await import(
  new URL("./preview-queue-removal.test-utils.mjs", import.meta.url).href
);
const { releaseFixture } = await import(
  new URL("./approval-release.test-utils.mjs", import.meta.url).href
);
const { retireNextPreviewDelivery } = await import(
  new URL("./retire-preview-delivery.mjs", import.meta.url).href
);
const { retirePreviewRegistry, verifyPreviewCloudRemoval } = await import(
  new URL("./retire-preview-registry.mjs", import.meta.url).href
);
const { releasePreviewApproval } = await import(
  new URL(
    "../../../../.github/actions/workspace-backend-preview/approval-release-controller.mjs",
    import.meta.url
  ).href
);
const { sampleClosedDrain } = await import(
  new URL(
    "../../../../.github/actions/workspace-backend-preview/closure-controller.mjs",
    import.meta.url
  ).href
);

const alert = { state: "alert", reason: "database-retired-with-work" };

async function pendingWork() {
  const current = await queueRemovalFixture().closed();
  const options = {
    ...current.options,
    retirementAccessToken: "synthetic-retirement",
    authorizeRetirement: () => true,
    authorizeRegistryRemoval: () => true,
    verifyRegistryUnused: () => true,
  };
  const { scope } = await current.inspect();
  const snapshot = await sampleClosedDrain(options);
  current.cloud.tasks.set(current.name(previewQueueTopics[0]), { tasks: [{}] });
  return { current, options, scope, snapshot };
}

test("delivery and registry cleanup reject shared access before reading any provider", async () => {
  const { options } = await pendingWork();
  const credentials = [
    "approvalAccessToken",
    "sandboxAccessToken",
    "receiptAccessToken",
    "journalAccessToken",
    "retirementAccessToken",
  ];
  for (const [inspect, reason] of [
    [retireNextPreviewDelivery, "delivery-unverified"],
    [retirePreviewRegistry, "registry-retirement-unverified"],
    [verifyPreviewCloudRemoval, "registry-retirement-unverified"],
  ] as const) {
    expect(await inspect(options)).toEqual(alert);
    for (const [index, left] of credentials.entries()) {
      for (const right of credentials.slice(index + 1)) {
        let calls = 0;
        const shared = {
          ...options,
          [right]: options[left],
          request: () => {
            calls++;
            throw new Error("unexpected provider read");
          },
        };
        expect(await inspect(shared)).toEqual({ state: "unknown", reason });
        expect(calls).toBe(0);
      }
    }
  }
}, 30000);

test("stranded work stays urgent even when an earlier release seal blocks all further writes", async () => {
  const closed = await pendingWork();
  const { options, seal, changes, permissions } = releaseFixture({
    ...closed,
    options: {
      ...closed.options,
      deploymentJournalAccessToken: "synthetic-deployment-journal",
      verifyFrontendUnused: () => true,
    },
  });
  expect(await releasePreviewApproval(options)).toEqual(alert);
  seal.softDeleted.push("42");
  expect(await releasePreviewApproval(options)).toEqual(alert);
  expect(changes).toEqual([]);
  expect(permissions).toEqual([]);
}, 30000);

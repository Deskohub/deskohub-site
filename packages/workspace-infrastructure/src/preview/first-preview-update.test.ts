import { expect, test } from "bun:test";
import { previewDeploymentRecordName } from "@deskohub/workspace-cloud-run/preview-deployment-record";
import { previewRolloutOrder } from "@deskohub/workspace-cloud-run/preview-environment";

const { pushedFirstPreview } = await import(
  new URL("./first-preview-update.test-utils.mjs", import.meta.url).href
);
const { verifyUpdatedPreview } = await import(
  new URL("./reopen-updated-preview.mjs", import.meta.url).href
);
const { prepareFrontendRequest } = await import(
  new URL("./request-preview-deployment.mjs", import.meta.url).href
);
const { requestForPush } = await import(
  new URL("./request-preview-deployment.test-utils.mjs", import.meta.url).href
);

test("a push carries the first publication through every change controller while its same-commit sibling keeps serving", async () => {
  const update = await pushedFirstPreview();
  const { original, sibling, pushed, head, trace } = update;

  // Both PRs were published from nothing through one shared ledger, and
  // only the push moved PR 1 to its new head.
  expect(original.ledger).toBe(sibling.ledger);
  expect(original.sandbox).toBe(sibling.sandbox);
  expect(original.pr.head.sha).toBe(head);
  expect(sibling.pr.head.sha).not.toBe(head);
  expect(trace).toEqual([
    "published",
    "frontend-requested",
    "integrated",
    "change-prepared",
    "frontend-withdrawn",
    "api-closed",
    "queues-revoked",
    "change-approved",
    "build-published",
    ...previewRolloutOrder.map((role: string) => `service-updated:${role}`),
    "access-restored:api-access",
    "access-restored:frontend-access",
    "access-restored:publishing",
  ]);

  // The push requested exactly one new deployment through the reviewed
  // request; Vercel's record of the original deployment is still there.
  expect(pushed.request.posts).toHaveLength(1);
  expect(pushed.request.posts[0].gitSource.sha).toBe(head);
  expect(original.world.deployments.get(original.deploymentId)).toBeDefined();
  const deployment = original.world.deployments.get(pushed.deploymentId);
  expect(deployment).toBe(pushed.created);
  expect(deployment).toMatchObject({
    readyState: "READY",
    gitSource: { sha: head, prId: 1 },
  });

  // The approval ledger kept every earlier version and now names the new
  // head for PR 1 next to the untouched sibling row.
  const rows = original.approvals().approvals;
  const own = rows.find((row: { pr_number: string }) => row.pr_number === "1");
  const other = rows.find(
    (row: { pr_number: string }) => row.pr_number === "2"
  );
  expect(own).toMatchObject({
    head_sha: head,
    vercel_deployment_id: pushed.deploymentId,
  });
  expect(other).toEqual(update.siblingApproval);
  expect(original.ledger.versions.length).toBeGreaterThan(
    update.versionsBeforePush
  );

  // The change, build and rollout records went to the request's journal,
  // and only PR 1's services moved.
  expect(pushed.reopening.journals).toBe(original.journal);
  expect(pushed.reopening.journal.live).toBeDefined();
  expect(pushed.reopening.patches).toHaveLength(previewRolloutOrder.length);

  // A fresh probe sees the updated PR 1 and the unchanged sibling.
  expect(await verifyUpdatedPreview(pushed.reopening.readonly)).toEqual({
    state: "updated",
  });
  const next = pushed.reopening.runtime;
  const previous = original.publication.provisioned.runtime.record;
  expect(next.record).not.toEqual(previous);
  // The untrusted environment cannot supply a missing record. Keep the old
  // version available for drain and keep the sibling on its own version.
  const versions = original.sandbox.recordVersions;
  const incomingName = previewDeploymentRecordName(1, pushed.deploymentId);
  if (!incomingName) throw new Error("Missing incoming version name");
  expect(versions).toEqual(
    new Map([
      [previewDeploymentRecordName(1, original.deploymentId), previous],
      [
        previewDeploymentRecordName(2, sibling.deploymentId),
        sibling.publication.provisioned.runtime.record,
      ],
      [incomingName, next.record],
    ])
  );
  const saved = versions.get(incomingName);
  try {
    expect(versions.delete(incomingName)).toBe(true);
    expect((await verifyUpdatedPreview(pushed.reopening.readonly)).state).toBe(
      "unknown"
    );
    expect((await sibling.observe()).state).toBe("observed");
  } finally {
    versions.set(incomingName, saved);
  }
  for (const side of ["frontend", "api"] as const) {
    const read = next[side];
    try {
      next[side] = () => previous;
      expect(
        (await verifyUpdatedPreview(pushed.reopening.readonly)).state
      ).toBe("unknown");
    } finally {
      next[side] = read;
    }
  }
  expect(await verifyUpdatedPreview(pushed.reopening.readonly)).toEqual({
    state: "updated",
  });
  const current = await sibling.observe();
  expect(current).toMatchObject({
    state: "observed",
    pr_number: 2,
    head_sha: sibling.pr.head.sha,
  });
  expect(current.generation).toBe(update.siblingGeneration);

  // The original PR 1 publication cannot be observed as current anymore.
  const stale = await original.observe();
  expect(stale).toEqual({ state: "refused", reason: "head-moved" });
  // Nor can PR 1 request its retained original head again.
  const retained = sibling.pr.head.sha;
  const again = requestForPush(
    original.suite,
    pushed.reopening.options,
    retained,
    1,
    original.journal
  );
  expect(await prepareFrontendRequest(again.options)).toEqual({
    state: "unknown",
    reason: "deployment-request-unverified",
  });
  expect(again.posts).toEqual([]);
}, 240000);

const { approvalRecordBytes } = await import(
  new URL(
    "../../../../.github/actions/workspace-backend-preview/approval-record.mjs",
    import.meta.url
  ).href
);
const { migrationRequest } = await import(
  new URL("./migrate-requested-preview.test-utils.mjs", import.meta.url).href
);
const { migrateRequestedPreview, inspectRequestedMigration } = await import(
  new URL("./migrate-requested-preview.mjs", import.meta.url).href
);
const { migrationSample } = await import(
  new URL("./verify-preview-migration.test-utils.mjs", import.meta.url).href
);
const { publishPreviewPair } = await import(
  new URL("./first-preview-publication.test-utils.mjs", import.meta.url).href
);

test("only uninterrupted approval carries a verified migration across sibling ledger writes", async () => {
  const { sibling } = await publishPreviewPair();
  const { run, options } = migrationSample(
    sibling.publication.provisioned,
    sibling.pr,
    sibling.journal
  );
  const proof = migrationRequest(options, run.desired, sibling.journal);
  const result = await migrateRequestedPreview(proof.options);
  expect(result.state).toBe("migrated");
  const approved = sibling.approvals();
  const others = approved.approvals.filter(
    (r: { pr_number: string }) => r.pr_number !== "2"
  );
  const mine = approved.approvals.find(
    (r: { pr_number: string }) => r.pr_number === "2"
  );
  const replace = (rows: unknown[]) =>
    sibling.ledger.put(approvalRecordBytes(rows));
  expect(proof.entry("intent").approval_generation).toBe(approved.generation);
  replace([mine]);
  const expected = { ...result, state: "confirmed" };
  expect(sibling.approvals().generation).not.toBe(approved.generation);
  expect(await inspectRequestedMigration(proof.options)).toEqual(expected);
  replace(approved.approvals);
  expect(await inspectRequestedMigration(proof.options)).toEqual(expected);
  const refused = { state: "unknown", reason: "migration-unverified" };
  const current = proof.options.request;
  const incomplete = {
    ...proof.options,
    request: (url: string, init: RequestInit) => {
      const query = new URL(url).searchParams;
      if (
        query.get("prefix")?.includes("approval") &&
        query.get("versions") === "true"
      )
        return Response.json({ nextPageToken: "unreadable" });
      return current(url, init);
    },
  };
  expect(await inspectRequestedMigration(incomplete)).toEqual(refused);
  replace(others);
  replace(approved.approvals);
  expect(await inspectRequestedMigration(proof.options)).toEqual(refused);
  expect(await migrateRequestedPreview(proof.options)).toEqual(refused);
  expect(proof.uploads).toEqual(["intent", "confirmed"]);
  expect(proof.applied).toHaveLength(1);
}, 120000);

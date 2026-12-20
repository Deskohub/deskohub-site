import { expect, test } from "bun:test";
import { decodePreviewEnvironmentBinding } from "@deskohub/workspace-cloud-run/preview-environment-binding";
import { previewProofIdentity } from "@deskohub/workspace-cloud-run/preview-proof-target";

const { confirmedAfterInventory } = await import(
  new URL("./installed-preview.test-utils.mjs", import.meta.url).href
);
const { installedPublication } = await import(
  new URL("./installed-publication.test-utils.mjs", import.meta.url).href
);
const { verifyPreviewMigration } = await import(
  new URL("./verify-preview-migration.mjs", import.meta.url).href
);
const { readProbedPreview } = await import(
  new URL("./probed-preview.mjs", import.meta.url).href
);

const timeout = 120000;
type Sample = Awaited<
  ReturnType<ReturnType<typeof installedPublication>["publish"]>
>;
const unknown = { state: "unknown", reason: "migration-unverified" };
const verified = (sample: Sample) => {
  const binding = decodePreviewEnvironmentBinding(
    sample.record.runtime.frontend()
  );
  if (!binding) throw new Error("Missing test deployment");
  const { expected } = binding;
  return {
    state: "verified",
    pr_number: expected.prNumber,
    head_sha: expected.commitSha,
    deployment_id: expected.deploymentId,
    generation: previewProofIdentity(expected)?.generation,
    flows: "admin",
    run_e2e: true,
  };
};

test(
  "a later controller verifies the deployment's original record on both sides of the probe",
  async () => {
    const { publish, sandbox } = installedPublication();
    const a = await publish(1);
    const before = sandbox.writes.length;
    const attempts = a.record.calls.length;
    expect(await verifyPreviewMigration(a.options)).toEqual(verified(a));
    expect(a.probes).toEqual(["GET"]);
    expect(
      confirmedAfterInventory(a.record, "cloudtasks.googleapis.com", attempts)
    ).toBe(true);
    const proof = await readProbedPreview(a.options);
    expect(proof?.generation).toBe(verified(a).generation);
    expect(await proof.stillPublished()).toBe(true);
    expect(sandbox.writes).toHaveLength(before);
    const calls = a.record.calls.slice(attempts);
    expect(
      calls.every(
        (c: { method: string; host: string; path: string }) =>
          !c.path.endsWith(":access") &&
          (c.method === "GET" ||
            (c.method === "POST" &&
              ((c.host === "api.vercel.com" &&
                c.path === "/v2/oauth/access_token") ||
                (c.host.endsWith(".googleapis.com") &&
                  c.path.endsWith(":getIamPolicy")))))
      )
    ).toBe(true);
    expect(a.record.rejected).toBeEmpty();
  },
  timeout
);

test(
  "each same-commit publication requires its own separate record reader before the probe",
  async () => {
    const { publish } = installedPublication();
    const [a, b] = await Promise.all([publish(1), publish(2)]);
    const { bindingJournalToken, ...unconfigured } = a.options;
    expect(await verifyPreviewMigration(unconfigured)).toEqual(unknown);
    for (const wrong of [
      undefined,
      "",
      null,
      a.options.changeAccessToken,
      a.options.approvalAccessToken,
      a.options.progressAccessToken,
      a.options.sandboxAccessToken,
      b.options.bindingJournalToken,
    ]) {
      expect(
        await verifyPreviewMigration({
          ...a.options,
          bindingJournalToken: wrong,
        })
      ).toEqual(unknown);
    }
    expect(a.probes).toBeEmpty();
    expect(await verifyPreviewMigration(a.options)).toEqual(verified(a));
    expect(await verifyPreviewMigration(b.options)).toEqual(verified(b));
    a.secret().accessPolicy.bindings = [];
    expect(await verifyPreviewMigration(a.options)).toEqual(unknown);
    expect(await verifyPreviewMigration(b.options)).toEqual(verified(b));
    expect(a.probes).toEqual(["GET"]);
  },
  timeout
);

test(
  "a changed installation loses readiness at the probe or on any later reuse",
  async () => {
    const { publish } = installedPublication();
    const a = await publish(1);
    const entry = a.secret();
    const proof = await readProbedPreview(a.options);
    expect(proof?.state).toBe("probed");
    const version = entry.versions.versions[0];
    const etag = version.etag;
    a.hooks.probe = () => {
      version.etag = '"different"';
    };
    expect(await verifyPreviewMigration(a.options)).toEqual(unknown);
    expect(a.probes).toEqual(["GET", "GET"]);
    expect(await proof.stillPublished()).toBe(false);
    version.etag = etag;
    a.hooks.probe = () => {
      entry.accessPolicy.etag = '"changed-policy"';
    };
    expect(await verifyPreviewMigration(a.options)).toEqual(unknown);
    expect(a.probes).toHaveLength(3);
    expect(await proof.stillPublished()).toBe(false);
  },
  timeout
);

test("the approved installed record must survive migration, dispatch and both protected E2E jobs", async () => {
  const { activeRun } = await import(
    new URL("./verify-preview-e2e-run.test-utils.mjs", import.meta.url).href
  );
  const { publishedFlows } = await import(
    new URL("./plan-preview-e2e.test-utils.mjs", import.meta.url).href
  );
  const { verifyPreviewE2ERun } = await import(
    new URL("./verify-preview-e2e-run.mjs", import.meta.url).href
  );
  const { publish } = installedPublication();
  const a = await publish(1);
  const work = await activeRun(await publishedFlows(a));
  const { verify, expected } = work;
  for (const phase of ["before", "after"]) {
    const start = a.record.calls.length;
    expect(await verifyPreviewE2ERun(verify)).toEqual(expected());
    expect(
      confirmedAfterInventory(a.record, "cloudtasks.googleapis.com", start),
      phase
    ).toBe(true);
  }
  const refused = { state: "unknown", reason: "run-unverified" };
  const before = a.probes.length;
  const { bindingJournalToken, ...ordinary } = verify;
  expect(await verifyPreviewE2ERun(ordinary)).toEqual(refused);
  expect(
    await verifyPreviewE2ERun({
      ...verify,
      bindingJournalToken: verify.sandboxAccessToken,
    })
  ).toEqual(refused);
  expect(
    await verifyPreviewE2ERun({
      ...verify,
      bindingJournalToken: verify.migration.accessToken,
    })
  ).toEqual(refused);
  expect(a.probes).toHaveLength(before);
  // A different access policy generation still granting the exact members
  // must not satisfy the dispatch's earlier observation.
  a.secret().accessPolicy.etag = '"substituted"';
  expect(await verifyPreviewE2ERun(verify)).toEqual(refused);
  expect(a.probes).toHaveLength(before);
  expect(work.posts).toHaveLength(1);
  expect(work.starts.uploads()).toHaveLength(1);
}, 240000);

test(
  "losing the live secret and its reader never turns a partial installation into an ordinary probe",
  async () => {
    const { publish, sandbox } = installedPublication();
    const a = await publish(1);
    const { bindingJournalToken, ...unconfigured } = a.options;
    expect(sandbox.sandbox.secrets.delete(a.record.identity.name)).toBe(true);
    expect(await verifyPreviewMigration(unconfigured)).toEqual(unknown);
    expect(a.probes).toBeEmpty();
  },
  timeout
);

test("the verdict matches the dispatch's installation before and after the final approval", async () => {
  const { publishFixture } = await import(
    new URL("./publish-preview-e2e-status.test-utils.mjs", import.meta.url).href
  );
  const { publishedFlows } = await import(
    new URL("./plan-preview-e2e.test-utils.mjs", import.meta.url).href
  );
  const { publishPreviewE2EStatus } = await import(
    new URL("./plan-preview-e2e.mjs", import.meta.url).href
  );
  const { publish } = installedPublication();
  const a = await publish(1);
  const { writer, status, decisionsForStatus } = await publishFixture(
    "success",
    await publishedFlows(a)
  );
  const refused = { state: "unknown", reason: "status-unverified" };
  const policy = a.secret().accessPolicy;
  const pinned = policy.etag;
  policy.etag = '"substituted"';
  expect(await publishPreviewE2EStatus(writer)).toEqual(refused);
  expect(status.posts).toBeEmpty();
  policy.etag = pinned;
  decisionsForStatus.allow = () => {
    policy.etag = '"regranted"';
    return true;
  };
  expect(await publishPreviewE2EStatus(writer)).toEqual(refused);
  expect(status.posts).toBeEmpty();
  policy.etag = pinned;
  decisionsForStatus.allow = () => true;
  expect(await publishPreviewE2EStatus(writer)).toEqual({
    state: "published",
    kind: "passed",
    flows: "admin",
  });
  expect(status.posts).toHaveLength(1);
}, 240000);

test("no preview demand skips without reading a deployment credential or contacting a provider", async () => {
  const { installedSandbox } = await import(
    new URL("./installed-preview.test-utils.mjs", import.meta.url).href
  );
  const { suite, forPr } = installedSandbox();
  const { options, record } = forPr(1);
  const pr = suite.world.prs.get(1);
  pr.body = "## E2E flows\n- none\n";
  let reads = 0;
  const input = {
    ...options,
    get bindingJournalToken() {
      reads += 1;
      throw new Error("no credentials");
    },
  };
  expect(await verifyPreviewMigration(input)).toEqual({
    state: "skipped",
    reason: "no-demand",
  });
  expect(reads).toBe(0);
  expect(record.calls).toBeEmpty();
  pr.labels = [{ name: "workspace-preview" }];
  expect(await verifyPreviewMigration(input)).toEqual(unknown);
  expect(reads).toBe(0);
  expect(record.calls).toBeEmpty();
});

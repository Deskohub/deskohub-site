import { expect, test } from "bun:test";
import { previewRolloutOrder } from "@deskohub/workspace-cloud-run/preview-environment";
import {
  decodePreviewEnvironmentBinding,
  type PreviewEnvironmentBinding,
} from "@deskohub/workspace-cloud-run/preview-environment-binding";
import { previewAction } from "./preview-environment.test-utils";

const { setup, sha, host, writerFingerprint } = await previewAction(
  "provider-inventory.test-utils"
);
const { initialServiceSandbox } = await import(
  new URL("./initial-service-deploy.test-utils.mjs", import.meta.url).href
);
const { createRequestedInitialServices } = await import(
  new URL("./create-requested-foundation.mjs", import.meta.url).href
);
const { publishedChange } = await import(
  new URL("./move-preview-services.test-utils.mjs", import.meta.url).href
);
const { moveNextPreviewService } = await import(
  new URL("./move-preview-services.mjs", import.meta.url).href
);
const refused = { state: "refused", reason: "services-unconfirmed" };
const decode = (bytes: Uint8Array): PreviewEnvironmentBinding => {
  const binding = decodePreviewEnvironmentBinding(bytes);
  if (!binding) throw new Error("Missing controller binding");
  return binding;
};

test("a missing independent configuration channel stops even before foundation writes", async () => {
  const mock = initialServiceSandbox();
  const run = mock.forPr(setup(), 1);
  expect(
    await createRequestedInitialServices({
      ...run.options,
      acceptRuntimeBinding: undefined,
    })
  ).toEqual({ state: "refused", reason: "runtime-unconfigured" });
  expect(mock.writes).toHaveLength(0);
}, 30000);

test("only the approved record reaches the host and a refused handoff creates no service", async () => {
  const mock = initialServiceSandbox();
  const suite = setup();
  const run = mock.forPr(suite, 1);
  const records: Uint8Array[] = [];
  const outcome = await createRequestedInitialServices({
    ...run.options,
    expected: { prNumber: 2 },
    deployment: { id: "dpl_other", origin: "https://other.vercel.app" },
    acceptRuntimeBinding: (...args: [Uint8Array]) => {
      expect(args).toHaveLength(1);
      records.push(args[0]);
      return "yes";
    },
  });
  expect(outcome).toEqual(refused);
  expect(mock.running.size).toBe(0);
  expect(records).toHaveLength(1);
  const row = suite.approvals[0];
  const [first] = records;
  if (!first) throw new Error("Missing controller handoff");
  expect(decode(first)).toEqual({
    expected: {
      prNumber: 1,
      headRef: row.head_ref,
      commitSha: sha("a"),
      deploymentId: row.vercel_deployment_id,
      neonBranchId: row.neon_branch_id,
      databaseEndpoint: writerFingerprint(1),
    },
    deployment: {
      id: row.vercel_deployment_id,
      origin: `https://${host(1, sha("a"))}`,
    },
  });
  expect(run.probes).toHaveLength(0);
}, 30000);

test("the first rollout keeps both bindings apart even at the same commit", async () => {
  const mock = initialServiceSandbox();
  const suite = setup();
  const first = mock.forPr(suite, 1),
    second = mock.forPr(suite, 2);
  const answers = await Promise.all(
    [first, second].map((run) => createRequestedInitialServices(run.options))
  );
  expect(answers.map((answer) => answer.state)).toEqual([
    "services-created",
    "services-created",
  ]);
  const a = decode(first.runtime.record),
    b = decode(second.runtime.record);
  expect(a.expected.prNumber).toBe(1);
  expect(b.expected.prNumber).toBe(2);
  expect(a.expected.commitSha).toBe(b.expected.commitSha);
  expect(a.deployment.origin).not.toBe(b.deployment.origin);
  expect(a.expected.databaseEndpoint).not.toBe(b.expected.databaseEndpoint);
}, 60000);

test("a valid sibling record at either host cannot satisfy the first rollout", async () => {
  for (const side of ["frontend", "api"] as const) {
    const mock = initialServiceSandbox();
    const suite = setup();
    const own = mock.forPr(suite, 1),
      sibling = mock.forPr(suite, 2);
    expect((await createRequestedInitialServices(sibling.options)).state).toBe(
      "services-created"
    );
    own.runtime[side] = () => sibling.runtime.record;
    expect(await createRequestedInitialServices(own.options)).toEqual(refused);
    expect(own.probes).toHaveLength(1);
  }
}, 60000);

test("all moved roles receive the same incoming binding before their individual patch", async () => {
  const { options, patches } = await publishedChange();
  const records: Uint8Array[] = [];
  for (const role of previewRolloutOrder) {
    const answer = await moveNextPreviewService({
      ...options,
      acceptRuntimeBinding: (record: Uint8Array) => {
        expect(patches).toHaveLength(records.length);
        records.push(record);
        return options.acceptRuntimeBinding(record);
      },
    });
    expect(answer).toEqual({ state: "service-updated", role });
  }
  expect(records).toHaveLength(previewRolloutOrder.length);
  const [first] = records;
  if (!first) throw new Error("Missing initial service handoff");
  for (const record of records) {
    expect(record).toEqual(first);
    const { expected, deployment } = decode(record);
    expect(expected.commitSha).toBe(sha("b"));
    expect(deployment.id).toBe(expected.deploymentId);
    expect(deployment.origin).toBe(
      `https://${host(expected.prNumber, expected.commitSha)}`
    );
  }
}, 120000);

test("refusing the next binding leaves the service and progress untouched", async () => {
  const { options, patches, mutations } = await publishedChange();
  const count = mutations.length;
  for (const acceptRuntimeBinding of [
    undefined,
    () => false,
    () => {
      throw new Error("refused");
    },
  ]) {
    const result = await moveNextPreviewService({
      ...options,
      acceptRuntimeBinding,
    });
    expect(result.state).not.toBe("service-updated");
    expect(mutations).toHaveLength(count);
    expect(patches).toHaveLength(0);
  }
}, 120000);

test("a push during the initial configuration handoff stops before any service is created", async () => {
  const mock = initialServiceSandbox();
  const suite = setup();
  const run = mock.forPr(suite, 1);
  let accepted = false;
  const result = await createRequestedInitialServices({
    ...run.options,
    acceptRuntimeBinding: async (record: Uint8Array) => {
      accepted = run.options.acceptRuntimeBinding(record);
      suite.world.prs.get(1).head.sha = sha("d");
      return accepted;
    },
  });
  expect(accepted).toBe(true);
  expect(result).toEqual({
    state: "refused",
    reason: "request-stale-after-create",
  });
  expect(run.probes).toHaveLength(0);
  expect(mock.running.size).toBe(0);
}, 30000);

test("a moved head during configuration cannot open the next service transaction", async () => {
  const { options, prior, mutations, patches, progress } =
    await publishedChange();
  const before = mutations.length;
  let accepted = false;
  const result = await moveNextPreviewService({
    ...options,
    acceptRuntimeBinding: async (record: Uint8Array) => {
      accepted = options.acceptRuntimeBinding(record);
      prior.pr.head.sha = sha("c");
      return accepted;
    },
  });
  expect(accepted).toBe(true);
  expect(result).toEqual({
    state: "unknown",
    reason: "service-change-unverified",
  });
  expect(patches).toHaveLength(0);
  expect(progress("tasks-worker").live).toBeUndefined();
  expect(mutations).toHaveLength(before);
}, 120000);

test("every service resolves the immutable record named by its revision", async () => {
  const { revisionEnvironment } = await import("./preview-frontend.test-utils");
  const { previewDeploymentRecordName } = await import(
    "@deskohub/workspace-cloud-run/preview-deployment-record"
  );
  const suite = setup();
  const mock = initialServiceSandbox();
  const first = mock.forPr(suite, 1);
  const sibling = mock.forPr(suite, 2);
  for (const run of [first, sibling]) {
    expect((await createRequestedInitialServices(run.options)).state).toBe(
      "services-created"
    );
  }
  for (const run of [first, sibling]) {
    const expected = decode(run.runtime.record).expected;
    const name = previewDeploymentRecordName(
      expected.prNumber,
      expected.deploymentId
    );
    if (!name) throw new Error("Missing test version");
    expect(mock.recordVersions.get(name)).toEqual(run.runtime.record);
    for (const role of ["api", "scheduler-worker", "tasks-worker"]) {
      const service = run.desired.resources.services[role];
      type Revision = Parameters<typeof revisionEnvironment>[0];
      const live = Array.from<{ revision: Revision }>(
        mock.running.values()
      ).find((item) => item.revision.service.endsWith(`/${service}`));
      if (!live) throw new Error("Missing service");
      const reads: string[] = [];
      const read = (key: string) => {
        reads.push(key);
        return mock.recordVersions.get(key);
      };
      const env = revisionEnvironment(live.revision, read);
      expect(reads).toEqual([name]);
      expect(
        new TextEncoder().encode(env.WORKSPACE_PREVIEW_RUNTIME_BINDING)
      ).toEqual(run.runtime.record);
      expect(() =>
        revisionEnvironment(live.revision, () => undefined)
      ).toThrow();
      const copy = structuredClone(live.revision);
      const pin = copy.containers[0].env.find(
        (entry) => entry.name === "WORKSPACE_PREVIEW_RUNTIME_BINDING"
      );
      if (!pin?.valueSource?.secretKeyRef) throw new Error("Missing test pin");
      pin.valueSource.secretKeyRef.version = "latest";
      expect(() => revisionEnvironment(copy, read)).toThrow();
      expect(reads).toEqual([name]);
    }
  }
}, 60000);

import { expect, test } from "bun:test";
import { crc32c } from "@deskohub/workspace-cloud-run/crc32c";
import { previewDeploymentRecordName } from "@deskohub/workspace-cloud-run/preview-deployment-record";
import {
  previewEnvironmentState,
  previewSandboxProjectNumber,
} from "@deskohub/workspace-cloud-run/preview-environment";
import * as Redacted from "effect/Redacted";
import { previewAction } from "./preview-environment.test-utils";

const { setup } = await previewAction("provider-inventory.test-utils");
const { readPreviewRecordStage } = await previewAction("deployment-stage");
const { deploymentBindingKey } = await previewAction(
  "deployment-binding-journal"
);
const load = (path: string) => import(new URL(path, import.meta.url).href);
const { initialServiceSandbox } = await load(
  "./initial-service-deploy.test-utils.mjs"
);
const { runtimeRecordSandbox } = await load(
  "./runtime-record-sandbox.test-utils.mjs"
);
const { bindingFixture } = await load(
  "./install-preview-binding.test-utils.mjs"
);
const { createRequestedFoundation } = await load(
  "./create-requested-foundation.mjs"
);
const { provisionPreviewRecord, admitPreviewRecord } = await load(
  "./provision-preview-record.mjs"
);
const { applyPreviewRecord } = await load("./preview-record-deploy.ts");

type Deployment = { deploymentId: string; phase: string };
// The synthetic sandbox and its runs are untyped JavaScript fixtures.
type Sandbox = ReturnType<typeof initialServiceSandbox>;
type Run = ReturnType<Sandbox["forPr"]>;
type Suite = ReturnType<typeof setup>;
const storageObject = `https://storage.googleapis.com/storage/v1/b/${previewEnvironmentState.bucket}/o/`;
const bearer = (token: string) => ({ Authorization: `Bearer ${token}` });
// The storage readers' own request shape.
const read = (token: string) => ({
  method: "GET",
  headers: bearer(token),
  redirect: "error" as const,
  signal: AbortSignal.timeout(15_000),
});
const phases = (deploymentId: string) =>
  [
    { deploymentId, phase: "empty" },
    { deploymentId, phase: "services" },
    { deploymentId, phase: "frontend" },
  ] as const;

// One synthetic sandbox for every PR in a test. Each deployment gets its
// own record extension, created before anything exists in the sandbox.
const deploymentOf = (sandbox: Sandbox, run: Run, deploymentId: string) => {
  const record = runtimeRecordSandbox(sandbox, run, deploymentId);
  const { desired } = run;
  const prNumber = Number(desired.resources.pr_number);
  const reader = run.options.sandboxAccessToken;
  const inspect = (deployments: Deployment[]) =>
    readPreviewRecordStage({
      desired,
      deployments,
      accessToken: reader,
      request: record.request,
    });
  // Only the record stack's Alchemy transport writes. No installer.
  const apply = async (before: Deployment[], after: Deployment[]) => {
    const stage = await inspect(before);
    expect(stage).toBeDefined();
    const creating = after.at(-1)?.phase === "empty";
    const { credentials } = record;
    const proposal = {
      prNumber,
      deployments: after,
      generations: stage.generations,
      accessToken: creating
        ? credentials.containerAccessToken
        : credentials.grantAccessToken,
      stateAccessToken: credentials.stateAccessToken,
      request: record.request,
      authorize: async () => true,
    };
    const { policyEtag } = stage.records.at(-1)?.secret ?? {};
    const result = await applyPreviewRecord(
      creating ? proposal : { ...proposal, policyEtag }
    );
    expect(result).toBeDefined();
    return inspect(after);
  };
  const installation = async (prior: Deployment[]) => {
    const stage = await inspect(prior);
    expect(stage).toBeDefined();
    const sample = await bindingFixture(prNumber, undefined, {
      generation: undefined,
      desired,
      deploymentId,
      reader,
      input: { request: record.request },
    });
    const { owned: _owned, ...write } = sample.write;
    const { credentials } = record;
    const install = {
      installation: {
        ...write,
        request: record.request,
        versionAccessToken: credentials.versionAccessToken,
        bindingJournalToken: credentials.bindingJournalToken,
      },
      deployments: prior,
      stage,
      stateAccessToken: credentials.stateAccessToken,
      containerAccessToken: credentials.containerAccessToken,
      grantAccessToken: credentials.grantAccessToken,
    };
    const admission = (prepared: { stage: unknown }) => {
      const { versionAccessToken: _write, ...read } = install.installation;
      return {
        installation: read,
        stage: prepared.stage,
        deployments: [...prior, { deploymentId, phase: "services" }],
        stateAccessToken: credentials.stateAccessToken,
        grantAccessToken: credentials.grantAccessToken,
      };
    };
    return { sample, install, admission };
  };
  return { record, run, inspect, apply, installation, prNumber, deploymentId };
};

const foundationFor = async (
  sandbox: Sandbox,
  suite: Suite,
  pr: number,
  id: string
) => {
  const run = sandbox.forPr(suite, pr);
  // Callable before the foundation: the extension creates nothing itself.
  const deployment = deploymentOf(sandbox, run, id);
  expect(deployment.record.secret()).toBeUndefined();
  expect(() => deployment.record.runtime.frontend()).toThrow();
  const created = await createRequestedFoundation({
    ...run.options,
    request: deployment.record.request,
  });
  expect(created.state).toBe("foundation-created");
  return deployment;
};

const databaseOf = (sandbox: Sandbox, run: Run) =>
  structuredClone(
    sandbox.sandbox.secrets.get(
      `projects/${previewSandboxProjectNumber}/secrets/${run.desired.environment_id}-database`
    )
  );

test("distinct synthetic credentials wrap the run's own transport", () => {
  const sandbox = initialServiceSandbox();
  const run = sandbox.forPr(setup(), 1);
  const record = runtimeRecordSandbox(sandbox, run, "dpl_Credentials1");
  const { stateAccessToken, containerAccessToken, grantAccessToken } =
    record.credentials;
  for (const token of [
    stateAccessToken,
    containerAccessToken,
    grantAccessToken,
  ])
    expect(Redacted.isRedacted(token)).toBe(true);
  const values = [
    Redacted.value(stateAccessToken),
    Redacted.value(containerAccessToken),
    Redacted.value(grantAccessToken),
    record.credentials.versionAccessToken,
    record.credentials.bindingJournalToken,
    run.options.sandboxAccessToken,
  ];
  expect(new Set(values).size).toBe(values.length);
  expect(record.request).not.toBe(run.options.request);
  expect(Object.isFrozen(record.runtime)).toBe(true);
  expect(record.runtime.api(record.identity.version)).toBeUndefined();
  expect(() => record.runtime.record).toThrow();
});

test("unrelated requests reach the original transport unchanged", async () => {
  const sandbox = initialServiceSandbox();
  const run = sandbox.forPr(setup(), 1);
  const seen: unknown[][] = [];
  const answer = new Response("original");
  const spied = {
    ...run,
    options: {
      ...run.options,
      request: async (...args: unknown[]) => {
        seen.push(args);
        return answer;
      },
    },
  };
  const record = runtimeRecordSandbox(sandbox, spied, "dpl_Passthrough1");
  const init = { method: "GET", headers: bearer("unrelated-token") };
  expect(await record.request("https://example.invalid/anything", init)).toBe(
    answer
  );
  expect(seen).toEqual([["https://example.invalid/anything", init]]);
  expect(seen[0]?.[1]).toBe(init);
});

test("two PRs share one sandbox, one version each, readable only once granted", async () => {
  const sandbox = initialServiceSandbox();
  const suite = setup();
  const first = await foundationFor(sandbox, suite, 1, "dpl_Approved1");
  const second = await foundationFor(sandbox, suite, 2, "dpl_Approved2");
  const database = [
    databaseOf(sandbox, first.run),
    databaseOf(sandbox, second.run),
  ];
  const events = [first.run.db.events.length, second.run.db.events.length];
  const wrong = runtimeRecordSandbox(sandbox, first.run, "dpl_Wrong1");
  const one = await first.installation([]);
  const two = await second.installation([]);

  const prepared = await provisionPreviewRecord(one.install);
  expect(prepared.state).toBe("record-prepared");
  const { record } = first;
  const name = record.identity.version;
  expect(name).toBe(previewDeploymentRecordName(1, "dpl_Approved1"));
  // Exactly one stored version, visible through the shared sandbox.
  const secret = record.secret();
  expect(secret.versions.versions.map((v: { name: string }) => v.name)).toEqual(
    [name]
  );
  expect(record.version()?.name).toBe(name);
  expect(record.runtime.record).toEqual(one.sample.record);
  // Services granted, frontend not yet.
  expect(record.runtime.api(name)).toEqual(one.sample.record);
  expect(() => record.runtime.frontend()).toThrow();
  expect(wrong.runtime.api(name)).toBeUndefined();
  expect(() => wrong.runtime.frontend()).toThrow();
  expect(second.record.runtime.api(name)).toBeUndefined();

  const other = await provisionPreviewRecord(two.install);
  expect(other.state).toBe("record-prepared");
  expect(second.record.runtime.api(second.record.identity.version)).toEqual(
    two.sample.record
  );
  expect(record.runtime.api(name)).toEqual(one.sample.record);

  const admitted = await admitPreviewRecord(one.admission(prepared));
  expect(admitted).toEqual({
    ...prepared,
    state: "record-admitted",
    stage: await first.inspect([phases("dpl_Approved1")[2]]),
  });
  const served = record.runtime.frontend();
  expect(served).toEqual(one.sample.record);
  served.fill(0);
  expect(record.runtime.frontend()).toEqual(one.sample.record);
  expect(() => second.record.runtime.frontend()).toThrow();
  expect(() => wrong.runtime.frontend()).toThrow();
  expect(record.secret().accessPolicy.bindings).toEqual([
    {
      role: "roles/secretmanager.secretAccessor",
      members: expect.arrayContaining([record.identity.principal]),
    },
  ]);

  // The original empty container row stays readable at its generation.
  const key = deploymentBindingKey(
    first.run.desired.environment_id,
    first.run.desired.version.head_sha,
    "intent"
  );
  const object = `${storageObject}${encodeURIComponent(key)}`;
  const metadata = await record.request(
    object,
    read(record.credentials.bindingJournalToken)
  );
  expect(metadata.status).toBe(200);
  const { generation: journalGeneration } = await metadata.json();
  const intent = await record.request(
    `${object}?alt=media&ifGenerationMatch=${journalGeneration}`,
    read(record.credentials.bindingJournalToken)
  );
  expect(intent.status).toBe(200);
  const generation = JSON.parse(await intent.text()).secret_generation;
  const rowKey = `${record.stackPrefix}${record.identity.logicalIds.secret}.json`;
  expect(sandbox.storage.objects.get(rowKey).generation).not.toBe(generation);
  const original = await record.request(
    `${storageObject}${encodeURIComponent(rowKey)}?alt=media&generation=${generation}`,
    read(first.run.options.sandboxAccessToken)
  );
  expect(original.status).toBe(200);
  expect(original.headers.get("x-goog-generation")).toBe(generation);
  const row = JSON.parse(await original.text());
  expect(row.status).toBe("created");
  expect(row.downstream).toEqual([]);
  // The journal is scoped to its own PR.
  const foreign = await second.record.request(
    `${object}?alt=media&ifGenerationMatch=${journalGeneration}`,
    read(second.record.credentials.bindingJournalToken)
  );
  expect(foreign.status).toBe(403);

  expect([
    databaseOf(sandbox, first.run),
    databaseOf(sandbox, second.run),
  ]).toEqual(database);
  expect([first.run.db.events.length, second.run.db.events.length]).toEqual(
    events
  );
  const log = JSON.stringify([record.calls, second.record.calls]);
  expect(log).not.toMatch(/payload|Bearer|dataCrc32c/);
  for (const token of [
    record.credentials.versionAccessToken,
    record.credentials.bindingJournalToken,
  ])
    expect(log).not.toContain(token);
}, 120000);

test("a later deployment of the same PR keeps the earlier record intact", async () => {
  const sandbox = initialServiceSandbox();
  const suite = setup();
  const earlier = await foundationFor(sandbox, suite, 1, "dpl_PreviousRecord");
  const [empty, services] = phases("dpl_PreviousRecord");
  await earlier.apply([], [empty]);
  const prior = [services];
  const before = await earlier.apply([empty], prior);
  const kept = structuredClone(earlier.record.secret());
  const later = deploymentOf(sandbox, earlier.run, "dpl_Approved1");
  const { install, admission, sample } = await later.installation(prior);
  const prepared = await provisionPreviewRecord(install);
  expect(prepared.state).toBe("record-prepared");
  const admitted = await admitPreviewRecord(admission(prepared));
  expect(admitted.state).toBe("record-admitted");
  expect(later.record.runtime.frontend()).toEqual(sample.record);
  expect(admitted.stage.records[0]).toEqual(before.records[0]);
  expect(earlier.record.secret()).toEqual(kept);
  expect(earlier.record.version()).toBeUndefined();
  expect(() => earlier.record.runtime.frontend()).toThrow();
}, 120000);

test("only one exact, canonical, in-scope addVersion is stored", async () => {
  const sandbox = initialServiceSandbox();
  const suite = setup();
  const first = await foundationFor(sandbox, suite, 1, "dpl_Approved1");
  const { record } = first;
  const { sample } = await first.installation([]);
  await first.apply([], [phases("dpl_Approved1")[0]]);
  const url = `https://secretmanager.googleapis.com/v1/${record.identity.name}:addVersion`;
  const body = (bytes: Uint8Array, checksum = String(crc32c(bytes))) =>
    new TextEncoder().encode(
      JSON.stringify({
        payload: {
          data: Buffer.from(bytes).toString("base64"),
          dataCrc32c: checksum,
        },
      })
    );
  const post = (token: string, bytes: Uint8Array, target = url) =>
    record.request(target, {
      method: "POST",
      headers: bearer(token),
      body: bytes,
    });
  const { versionAccessToken, stateAccessToken } = record.credentials;
  expect(
    (await post(Redacted.value(stateAccessToken), body(sample.record))).status
  ).toBe(403);
  expect((await post(versionAccessToken, body(sample.record, "1"))).ok).toBe(
    false
  );
  const spaced = new TextEncoder().encode(
    ` ${new TextDecoder().decode(sample.record)}`
  );
  expect((await post(versionAccessToken, body(spaced))).ok).toBe(false);
  const foreign = await bindingFixture(2);
  expect((await post(versionAccessToken, body(foreign.record))).ok).toBe(false);
  const otherSecret = runtimeRecordSandbox(sandbox, first.run, "dpl_Other1");
  expect(
    (
      await post(
        versionAccessToken,
        body(sample.record),
        `https://secretmanager.googleapis.com/v1/${otherSecret.identity.name}:addVersion`
      )
    ).ok
  ).toBe(false);
  expect(record.version()).toBeUndefined();
  const created = await post(versionAccessToken, body(sample.record));
  expect(created.status).toBe(200);
  expect((await created.json()).name).toBe(record.identity.version);
  expect((await post(versionAccessToken, body(sample.record))).status).toBe(
    409
  );
  expect(record.secret().versions.versions).toHaveLength(1);
  // Not granted to anyone yet.
  expect(record.runtime.api(record.identity.version)).toBeUndefined();
  expect(() => record.runtime.frontend()).toThrow();
  const copy = record.runtime.record;
  copy.fill(0);
  expect(record.runtime.record).toEqual(sample.record);
  const grant = await record.request(
    `https://secretmanager.googleapis.com/v1/${record.identity.name}:setIamPolicy`,
    {
      method: "POST",
      headers: bearer(Redacted.value(record.credentials.containerAccessToken)),
      body: JSON.stringify({ policy: { bindings: [] } }),
    }
  );
  expect(grant.status).toBe(403);
  expect(JSON.stringify(record.calls)).not.toMatch(/payload|Bearer|dataCrc32c/);
  expect(record.rejected.length).toBeGreaterThan(0);
}, 120000);

import { expect, test } from "bun:test";
import { testEmailAddress } from "@deskohub/test-email";
import { previewEnvironmentState } from "@deskohub/workspace-cloud-run/preview-environment";
import * as Redacted from "effect/Redacted";
import { previewAction } from "./preview-environment.test-utils";
import { applyPreviewRecordRemoval } from "./preview-record-retirement";

const { setup } = await previewAction("provider-inventory.test-utils");
const { readDeploymentBinding, deploymentBindingKey } = await previewAction(
  "deployment-binding-journal"
);
const load = (path: string) => import(new URL(path, import.meta.url).href);
const { initialServiceSandbox } = await load(
  "./initial-service-deploy.test-utils.mjs"
);
const { runtimeRecordSandbox } = await load(
  "./runtime-record-sandbox.test-utils.mjs"
);
const { recordDeployment, recordFoundation, recordPhases, databaseOf } =
  await load("./runtime-record-sandbox-retirement.test-utils.mjs");

type Token = Redacted.Redacted<string>;
type Access = {
  stateAccessToken: Token;
  grantAccessToken: Token;
  deleteAccessToken: Token;
};
type Policy = {
  etag: string;
  version?: number;
  bindings: {
    role: string;
    members: string[];
    condition?: { expression: string };
  }[];
};
type Call = { role: string; method: string; host: string; path: string };
// The synthetic sandbox and its deployments are untyped fixtures.
type Deployment = Awaited<ReturnType<typeof recordFoundation>>;

const secretApi = "https://secretmanager.googleapis.com/v1/";
const storageApi = `https://storage.googleapis.com/storage/v1/b/${previewEnvironmentState.bucket}/o`;
const uploadApi = `https://storage.googleapis.com/upload/storage/v1/b/${previewEnvironmentState.bucket}/o`;
const send = (
  deployment: Deployment,
  url: string,
  token: string,
  init: { method?: string; body?: string } = {}
) =>
  deployment.record.request(url, {
    method: init.method ?? "GET",
    headers: { Authorization: `Bearer ${token}` },
    body: init.body,
    redirect: "error",
    signal: AbortSignal.timeout(15_000),
  });
const plain = (access: Access) => [
  Redacted.value<string>(access.stateAccessToken),
  Redacted.value<string>(access.grantAccessToken),
  Redacted.value<string>(access.deleteAccessToken),
];
const deletes = (deployment: Deployment) =>
  deployment.record.calls.filter(
    ({ method, host }: Call) =>
      method === "DELETE" && host === "secretmanager.googleapis.com"
  ).length;
const policyOf = (deployment: Deployment) =>
  deployment.record.secret()?.accessPolicy;
const binding = (deployment: Deployment, phase: "intent" | "confirmed") =>
  readDeploymentBinding({
    desired: deployment.run.desired,
    phase,
    accessToken: deployment.record.viewerToken,
    request: deployment.record.request,
  });
const evidence = (deployment: Deployment) =>
  Promise.all([
    binding(deployment, "intent"),
    binding(deployment, "confirmed"),
  ]);
const projectForms = (
  deployment: Deployment,
  suffix = ""
): readonly [string, string] => {
  const { project } = deployment.run.desired.resources;
  const { secretId, name } = deployment.record.identity;
  return [
    `${secretApi}${name}${suffix}`,
    `${secretApi}projects/${project}/secrets/${secretId}${suffix}`,
  ];
};

// Two PRs share one sandbox. PR 1's retired record is admitted first; a
// sibling deployment of PR 1 and PR 2's own record stay live throughout.
const lifecycle = async () => {
  const sandbox = initialServiceSandbox();
  const suite = setup();
  const retired = await recordFoundation(sandbox, suite, 1, "dpl_Retired1");
  const other = await recordFoundation(sandbox, suite, 2, "dpl_Other2");
  const sibling = recordDeployment(sandbox, retired.run, "dpl_Sibling1");
  const first = await retired.admitted([]);
  const foreign = await other.admitted([]);
  return { sandbox, retired, other, sibling, first, foreign };
};

// A same-head sibling joins through the record stack's own transport: one
// head's binding journal admits a single installation.
type Phase = { deploymentId: string; phase: string };
const join = async (sibling: Deployment, prior: Phase[]) => {
  let before = prior;
  for (const entry of recordPhases(sibling.deploymentId)) {
    const after = [...prior, entry];
    await sibling.apply(before, after);
    before = after;
  }
  return { deployments: before, secret: sibling.record.secret() };
};

test("retirement access is redacted, distinct and scoped to its own record", async () => {
  const sandbox = initialServiceSandbox();
  const suite = setup();
  const run = sandbox.forPr(suite, 1);
  const record = runtimeRecordSandbox(sandbox, run, "dpl_Credentials1");
  const sibling = runtimeRecordSandbox(sandbox, run, "dpl_Credentials2");
  const other = runtimeRecordSandbox(
    sandbox,
    sandbox.forPr(suite, 2),
    "dpl_Credentials1"
  );
  const access: Access = record.retirementAccess;
  expect(Object.keys(access).sort()).toEqual([
    "deleteAccessToken",
    "grantAccessToken",
    "stateAccessToken",
  ]);
  expect(Object.isFrozen(access)).toBe(true);
  for (const token of Object.values(access))
    expect(Redacted.isRedacted(token)).toBe(true);
  expect(record.viewerToken).toEqual(expect.any(String));
  const { credentials } = record;
  const values = [
    ...plain(access),
    record.viewerToken,
    Redacted.value<string>(credentials.stateAccessToken),
    Redacted.value<string>(credentials.containerAccessToken),
    Redacted.value<string>(credentials.grantAccessToken),
    credentials.versionAccessToken,
    credentials.bindingJournalToken,
    run.options.sandboxAccessToken,
    ...plain(sibling.retirementAccess),
    sibling.viewerToken,
    ...plain(other.retirementAccess),
    other.viewerToken,
  ];
  expect(new Set(values).size).toBe(values.length);
  expect(JSON.stringify(access)).not.toContain(
    Redacted.value<string>(access.stateAccessToken)
  );
});

test("the viewer reads only its own PR and head's journal", async () => {
  const { retired, other, sibling } = await lifecycle();
  const [intent, confirmed] = await evidence(retired);
  expect(intent?.generation).toMatch(/^[1-9][0-9]*$/);
  expect(confirmed?.generation).toMatch(/^[1-9][0-9]*$/);
  expect((await evidence(other)).every(Boolean)).toBe(true);
  const viewer = retired.record.viewerToken;
  const rejected = retired.record.rejected.length;
  // Its own journal through another record's transport, or another
  // record's viewer on this PR's journal, is refused.
  for (const [deployment, token] of [
    [other, viewer],
    [retired, other.record.viewerToken],
  ] as const) {
    expect(
      await readDeploymentBinding({
        desired: retired.run.desired,
        phase: "intent",
        accessToken: token,
        request: deployment.record.request,
      })
    ).toBeUndefined();
  }
  // Never passed on to the original transport by another record.
  const intentKey = deploymentBindingKey(
    retired.run.desired.environment_id,
    retired.run.desired.version.head_sha,
    "intent"
  );
  const journalObject = `${storageApi}/${encodeURIComponent(intentKey)}`;
  expect((await send(retired, journalObject, viewer)).status).toBe(200);
  for (const deployment of [other, sibling]) {
    expect((await send(deployment, journalObject, viewer)).status).toBe(403);
    expect(deployment.record.rejected.at(-1)?.role).toBe("foreign");
  }
  // A same-PR sibling at the same head shares the journal, not the token.
  expect(sibling.record.viewerToken).not.toBe(viewer);
  // Nothing but a journal GET.
  const { stackPrefix, identity } = retired.record;
  const row = `${stackPrefix}${identity.logicalIds.secret}.json`;
  const denied: [string, string][] = [
    [`${storageApi}/${encodeURIComponent(row)}`, "GET"],
    [`${storageApi}?prefix=${encodeURIComponent(stackPrefix)}`, "GET"],
    [`${uploadApi}?uploadType=media&name=${encodeURIComponent(row)}`, "POST"],
    ...projectForms(retired).map((url): [string, string] => [url, "GET"]),
    ...projectForms(retired, ":getIamPolicy").map((url): [string, string] => [
      url,
      "GET",
    ]),
    ...projectForms(retired, "/versions/1").map((url): [string, string] => [
      url,
      "GET",
    ]),
  ];
  for (const [url, method] of denied)
    expect(
      (await send(retired, url, viewer, { method, body: "{}" })).status
    ).toBe(403);
  expect(retired.record.rejected.length).toBeGreaterThan(rejected);
  expect((await evidence(retired)).map((entry) => entry?.generation)).toEqual([
    intent?.generation,
    confirmed?.generation,
  ]);
}, 120000);

test("the real retirement steps remove only this deployment's record", async () => {
  const { sandbox, retired, other, sibling, first } = await lifecycle();
  const database = [
    databaseOf(sandbox, retired.run),
    databaseOf(sandbox, other.run),
  ];
  const journal = await evidence(retired);
  const foreignRecord = other.record.runtime.frontend();
  const foreignSecret = other.record.secret();

  // Another record's access leaves the record untouched.
  const initial = policyOf(retired);
  for (const access of [
    other.record.retirementAccess,
    sibling.record.retirementAccess,
  ])
    expect(
      await applyPreviewRecordRemoval(
        await retired.removal(first.deployments, "frontend", access)
      )
    ).toBeUndefined();
  expect(policyOf(retired)).toEqual(initial);
  expect(retired.record.runtime.frontend()).toEqual(first.sample.record);

  const [, services] = recordPhases("dpl_Retired1");
  expect(
    await applyPreviewRecordRemoval(
      await retired.removal(first.deployments, "frontend")
    )
  ).toBeDefined();
  expect(() => retired.record.runtime.frontend()).toThrow();
  expect(retired.record.runtime.api(retired.record.identity.version)).toEqual(
    first.sample.record
  );

  // A sibling deployment of the same PR joins the record stack.
  const later = await join(sibling, [services]);
  expect(later.secret.accessPolicy.bindings[0].members).toContain(
    sibling.record.identity.principal
  );
  expect(
    await applyPreviewRecordRemoval(
      await retired.removal(later.deployments, "services")
    )
  ).toBeDefined();
  expect(
    retired.record.runtime.api(retired.record.identity.version)
  ).toBeUndefined();
  expect(policyOf(retired).bindings ?? []).toEqual([]);
  const [empty] = recordPhases("dpl_Retired1");
  const drained = [empty, later.deployments[1]];
  const stage = await retired.inspect(drained);
  expect(stage).toBeDefined();
  const [{ secret }] = stage.records;
  const rowKey = `${retired.record.stackPrefix}${retired.record.identity.logicalIds.secret}.json`;
  const generations = retired.record.history(rowKey);
  expect(generations.size).toBeGreaterThan(1);

  // No credential deletes without a deleting marker on the held lease, and
  // only the delete access of this record may delete at all.
  const tokens = [
    ...plain(other.record.retirementAccess),
    ...plain(sibling.record.retirementAccess),
    Redacted.value<string>(retired.record.retirementAccess.stateAccessToken),
    Redacted.value<string>(retired.record.retirementAccess.grantAccessToken),
    Redacted.value<string>(retired.record.credentials.containerAccessToken),
    Redacted.value<string>(retired.record.credentials.stateAccessToken),
    Redacted.value<string>(retired.record.credentials.grantAccessToken),
    retired.record.credentials.versionAccessToken,
    retired.record.credentials.bindingJournalToken,
    retired.record.viewerToken,
    retired.run.options.sandboxAccessToken,
    Redacted.value<string>(retired.record.retirementAccess.deleteAccessToken),
  ];
  const deleteToken = Redacted.value<string>(
    retired.record.retirementAccess.deleteAccessToken
  );
  for (const token of tokens)
    for (const url of projectForms(
      retired,
      `?etag=${encodeURIComponent(secret.etag)}`
    ))
      expect((await send(retired, url, token, { method: "DELETE" })).ok).toBe(
        false
      );
  // Not another deployment's container, a wrong etag or an alias.
  for (const url of [
    ...projectForms(sibling, `?etag=${encodeURIComponent(secret.etag)}`),
    ...projectForms(other, `?etag=${encodeURIComponent(secret.etag)}`),
    ...projectForms(retired, "?etag=%22stale%22"),
    ...projectForms(retired, ""),
    `${secretApi}projects/-/secrets/${retired.record.identity.secretId}?etag=${encodeURIComponent(secret.etag)}`,
  ])
    expect(
      (await send(retired, url, deleteToken, { method: "DELETE" })).ok
    ).toBe(false);
  expect(retired.record.secret()).toBeDefined();
  expect(retired.record.version()).toBeDefined();

  // Even under a held lease, a row that is not deleting keeps it.
  const state = Redacted.value<string>(
    retired.record.retirementAccess.stateAccessToken
  );
  const leaseKey = `${retired.record.stackPrefix}__lease__.json`;
  const lease = await send(
    retired,
    `${uploadApi}?uploadType=media&name=${encodeURIComponent(leaseKey)}&ifGenerationMatch=0`,
    state,
    {
      method: "POST",
      body: JSON.stringify({ token: "held", expiresAt: Date.now() + 60_000 }),
    }
  );
  expect(lease.status).toBe(200);
  const [url] = projectForms(
    retired,
    `?etag=${encodeURIComponent(secret.etag)}`
  );
  expect(
    (await send(retired, url, deleteToken, { method: "DELETE" })).status
  ).toBe(400);
  const { generation: held } = await lease.json();
  expect(
    (
      await send(
        retired,
        `${storageApi}/${encodeURIComponent(leaseKey)}?ifGenerationMatch=${held}`,
        state,
        { method: "DELETE" }
      )
    ).ok
  ).toBe(true);
  expect(retired.record.secret()).toBeDefined();

  // A wrong etag reaches the real deletion and leaves everything.
  expect(
    await applyPreviewRecordRemoval(
      await retired.removal(drained, "container", undefined, {
        secretEtag: '"stale"',
      })
    )
  ).toBeUndefined();
  expect(retired.record.secret()).toBeDefined();
  const before = deletes(retired);
  const markers: unknown[] = [];
  const removal = await retired.removal(drained, "container", undefined, {
    markers,
  });
  expect(await applyPreviewRecordRemoval(removal)).toBeDefined();
  expect(deletes(retired) - before).toBe(1);
  // Both readers saw the same deleting marker.
  expect(markers).toHaveLength(2);
  expect(markers[0]).toEqual(markers[1]);

  // The retired bytes and readers are gone.
  expect(retired.record.secret()).toBeUndefined();
  expect(retired.record.version()).toBeUndefined();
  expect(() => retired.record.runtime.record).toThrow();
  expect(() => retired.record.runtime.frontend()).toThrow();
  expect(
    retired.record.runtime.api(retired.record.identity.version)
  ).toBeUndefined();
  const reader = retired.run.options.sandboxAccessToken;
  for (const url of [
    ...projectForms(retired),
    ...projectForms(retired, "/versions/1"),
    ...projectForms(retired, ":getIamPolicy"),
  ])
    expect((await send(retired, url, reader)).ok).toBe(false);
  for (const url of projectForms(
    retired,
    `?etag=${encodeURIComponent(secret.etag)}`
  ))
    expect(
      (await send(retired, url, deleteToken, { method: "DELETE" })).ok
    ).toBe(false);

  // Evidence, earlier generations and everything else survive.
  expect(await evidence(retired)).toEqual(journal);
  for (const [generation, text] of retired.record.history(rowKey)) {
    const answer = await send(
      retired,
      `${storageApi}/${encodeURIComponent(rowKey)}?alt=media&generation=${generation}`,
      reader
    );
    expect(answer.status).toBe(200);
    expect(await answer.text()).toBe(text);
  }
  expect(await retired.inspect([later.deployments[1]])).toBeDefined();
  expect(sibling.record.secret()).toEqual(later.secret);
  expect(other.record.runtime.frontend()).toEqual(foreignRecord);
  expect(other.record.secret()).toEqual(foreignSecret);
  expect([
    databaseOf(sandbox, retired.run),
    databaseOf(sandbox, other.run),
  ]).toEqual(database);
  expect(JSON.stringify(retired.record.calls)).not.toMatch(/Bearer|payload/);
  for (const token of tokens)
    expect(JSON.stringify(retired.record.calls)).not.toContain(token);
}, 240000);

test("a stale policy etag or the delete access withdraws no reader", async () => {
  for (const options of [{ policyEtag: "AAAA" }, { swap: true }] as const) {
    const { retired, first } = await lifecycle();
    const initial = policyOf(retired);
    const access = retired.record.retirementAccess;
    expect(
      await applyPreviewRecordRemoval(
        await retired.removal(
          first.deployments,
          "frontend",
          "swap" in options
            ? { ...access, grantAccessToken: access.deleteAccessToken }
            : access,
          options
        )
      )
    ).toBeUndefined();
    expect(policyOf(retired)).toEqual(initial);
    expect(retired.record.runtime.frontend()).toEqual(first.sample.record);
  }
}, 120000);

test("grant access only reduces its own policy one exact step at the current etag", async () => {
  const { retired, other, first } = await lifecycle();
  const grant = Redacted.value<string>(
    retired.record.retirementAccess.grantAccessToken
  );
  const policy = policyOf(retired);
  const [binding] = policy.bindings;
  const runtimes = binding.members.filter(
    (member: string) => member !== retired.record.identity.principal
  );
  const write = (url: string, next: Policy, token = grant) =>
    send(retired, url, token, {
      method: "POST",
      body: JSON.stringify({ policy: next }),
    });
  const [numbered, named] = projectForms(retired, ":setIamPolicy");
  const role = binding.role;
  for (const next of [
    // An addition, a different member set, a wrong etag or no step at all.
    {
      ...policy,
      bindings: [
        {
          role,
          members: [
            ...binding.members,
            `user:${testEmailAddress("another-reader")}`,
          ],
        },
      ],
    },
    { ...policy, bindings: [{ role, members: [runtimes[0]] }] },
    { ...policy, bindings: [] },
    { ...policy, etag: "AAAA", bindings: [{ role, members: runtimes }] },
    policy,
    { ...policy, bindings: [{ role: "roles/owner", members: runtimes }] },
    {
      ...policy,
      bindings: [
        { role, members: runtimes, condition: { expression: "true" } },
      ],
    },
  ])
    for (const url of [numbered, named])
      expect((await write(url, next)).ok).toBe(false);
  // Another record's or the database secret's policy, or a read of either.
  const [foreign] = projectForms(other, ":setIamPolicy");
  expect((await write(foreign, { ...policyOf(other), bindings: [] })).ok).toBe(
    false
  );
  const database = `${secretApi}projects/${retired.run.desired.resources.project}/secrets/${retired.run.desired.environment_id}-database`;
  for (const url of [
    `${database}:getIamPolicy`,
    ...projectForms(other, ":getIamPolicy"),
  ])
    expect((await send(retired, url, grant)).status).toBe(403);
  // Not with any other credential.
  for (const token of [
    Redacted.value<string>(retired.record.retirementAccess.stateAccessToken),
    Redacted.value<string>(retired.record.retirementAccess.deleteAccessToken),
    Redacted.value<string>(other.record.retirementAccess.grantAccessToken),
    retired.record.viewerToken,
  ])
    expect(
      (
        await write(
          numbered,
          { ...policy, bindings: [{ role, members: runtimes }] },
          token
        )
      ).ok
    ).toBe(false);
  expect(policyOf(retired)).toEqual(policy);
  expect(retired.record.runtime.frontend()).toEqual(first.sample.record);

  // The exact frontend step at the current etag, in the project ID form.
  for (const url of projectForms(retired, ":getIamPolicy"))
    expect((await send(retired, url, grant)).status).toBe(200);
  const reduced = await write(named, {
    ...policy,
    bindings: [{ role, members: runtimes }],
  });
  expect(reduced.status).toBe(200);
  const next = policyOf(retired);
  expect(next.etag).not.toBe(policy.etag);
  expect(() => retired.record.runtime.frontend()).toThrow();
  // The stale etag cannot also take the services step.
  expect((await write(numbered, { ...policy, bindings: [] })).ok).toBe(false);
  expect((await write(numbered, { ...next, bindings: [] })).status).toBe(200);
  expect(
    retired.record.runtime.api(retired.record.identity.version)
  ).toBeUndefined();
  // Nothing left to reduce, and nothing to add back.
  const empty = policyOf(retired);
  expect((await write(numbered, { ...empty, bindings: [] })).ok).toBe(false);
  expect(
    (
      await write(numbered, {
        ...empty,
        bindings: [{ role, members: runtimes }],
      })
    ).ok
  ).toBe(false);
}, 120000);

test("state access writes only this deployment's rows of the record stack", async () => {
  const { retired, other, sibling, first } = await lifecycle();
  const [, services] = recordPhases("dpl_Retired1");
  expect(
    await applyPreviewRecordRemoval(
      await retired.removal(first.deployments, "frontend")
    )
  ).toBeDefined();
  const later = await join(sibling, [services]);
  const state = Redacted.value<string>(
    retired.record.retirementAccess.stateAccessToken
  );
  const { stackPrefix } = retired.record;
  const rowOf = (deployment: Deployment) =>
    `${stackPrefix}${deployment.record.identity.logicalIds.secret}.json`;
  const own = rowOf(retired);
  // It reads the record stack.
  expect(
    (
      await send(
        retired,
        `${storageApi}?prefix=${encodeURIComponent(stackPrefix)}`,
        state
      )
    ).status
  ).toBe(200);
  expect(
    (await send(retired, `${storageApi}/${encodeURIComponent(own)}`, state))
      .status
  ).toBe(200);
  // Never a sibling's row, a new row or another PR's stack.
  const body = JSON.stringify({ status: "deleting" });
  const writes: [string, string][] = [
    [rowOf(sibling), "&ifGenerationMatch=1"],
    [`${stackPrefix}PreviewRecordForeign.json`, "&ifGenerationMatch=0"],
    [own, "&ifGenerationMatch=0"],
    [
      `${other.record.stackPrefix}${other.record.identity.logicalIds.secret}.json`,
      "",
    ],
  ];
  for (const [key, query] of writes)
    expect(
      (
        await send(
          retired,
          `${uploadApi}?uploadType=media&name=${encodeURIComponent(key)}${query}`,
          state,
          {
            method: "POST",
            body,
          }
        )
      ).status
    ).toBe(403);
  expect(
    (
      await send(
        retired,
        `${storageApi}/${encodeURIComponent(rowOf(sibling))}`,
        state,
        { method: "DELETE" }
      )
    ).status
  ).toBe(403);
  expect(
    (
      await send(
        retired,
        `${storageApi}?prefix=${encodeURIComponent(other.record.stackPrefix)}`,
        state
      )
    ).status
  ).toBe(403);
  for (const url of [
    ...projectForms(retired),
    ...projectForms(retired, ":getIamPolicy"),
  ])
    expect((await send(retired, url, state)).status).toBe(403);
  expect(await retired.inspect(later.deployments)).toBeDefined();
  // Another deployment's state access cannot retire this record.
  expect(
    await applyPreviewRecordRemoval(
      await retired.removal(later.deployments, "services", {
        ...retired.record.retirementAccess,
        stateAccessToken: sibling.record.retirementAccess.stateAccessToken,
      })
    )
  ).toBeUndefined();
  expect(retired.record.runtime.api(retired.record.identity.version)).toEqual(
    first.sample.record
  );
  expect(await retired.inspect(later.deployments)).toBeDefined();
}, 180000);

test("a lost delete reply is not retried and leaves the record removed", async () => {
  const { retired, first } = await lifecycle();
  const [empty, services] = recordPhases("dpl_Retired1");
  expect(
    await applyPreviewRecordRemoval(
      await retired.removal(first.deployments, "frontend")
    )
  ).toBeDefined();
  expect(
    await applyPreviewRecordRemoval(
      await retired.removal([services], "services")
    )
  ).toBeDefined();
  const removal = await retired.removal([empty], "container");
  const before = deletes(retired);
  retired.record.loseNextDeleteReply();
  expect(await applyPreviewRecordRemoval(removal)).toBeUndefined();
  expect(deletes(retired) - before).toBe(1);
  expect(retired.record.secret()).toBeUndefined();
  expect(() => retired.record.runtime.record).toThrow();
  expect(
    retired.record.runtime.api(retired.record.identity.version)
  ).toBeUndefined();
  // The same removal again does not reach a second deletion.
  expect(await applyPreviewRecordRemoval(removal)).toBeUndefined();
  expect(deletes(retired) - before).toBe(1);
  expect(await evidence(retired)).toEqual([
    expect.objectContaining({ generation: expect.any(String) }),
    expect.objectContaining({ generation: expect.any(String) }),
  ]);
}, 180000);

import { expect, test } from "bun:test";
import { testEmailAddress } from "@deskohub/test-email";
import { sha256Hex } from "@deskohub/workspace-cloud-run/sha256";
import * as Redacted from "effect/Redacted";

const { provisionWorld } = await import(
  new URL("./provision-preview-record.test-utils.mjs", import.meta.url).href
);
const { provisionPreviewRecord, admitPreviewRecord } = await import(
  new URL("./provision-preview-record.mjs", import.meta.url).href
);
const blocked = { state: "unknown", reason: "deployment-binding-unverified" };

for (const previous of [false, true])
  test(`admit the exact frontend separately on ${previous ? "a push" : "first provision"}`, async () => {
    const {
      first,
      other,
      prior,
      services,
      frontend,
      install,
      admittedFrom,
      sample,
      identity,
      mock,
    } = await provisionWorld(previous);
    const initial = [first.accounts(), other.accounts(), other.records()];
    const prepared = await provisionPreviewRecord(install);
    expect(prepared.state).toBe("record-prepared");
    const stage = await first.inspect([...prior, services]);
    expect(stage).toBeDefined();
    expect(prepared).toEqual({
      state: "record-prepared",
      stage,
      binding_digest: sha256Hex(sample.record),
      version: "1",
    });
    expect(stage.records.slice(0, -1)).toEqual(install.stage.records);
    expect(first.rows.has(first.lease)).toBe(false);
    expect(sample.writes).toEqual(["intent", "version", "confirmed"]);
    expect(mock.writes).toHaveLength(3);
    expect(await provisionPreviewRecord(install)).toEqual(blocked);
    expect(mock.writes).toHaveLength(3);
    const input = admittedFrom(prepared);
    const admitted = await admitPreviewRecord(input);
    expect(admitted).toEqual({
      ...prepared,
      state: "record-admitted",
      stage: await first.inspect([...prior, frontend]),
    });
    expect(await admitPreviewRecord(input)).toEqual(blocked);
    expect(mock.writes).toHaveLength(4);
    expect([first.accounts(), other.accounts(), other.records()]).toEqual(
      initial
    );
    const decisions = sample.decisions.map(
      (value: { operation: string }) => value.operation
    );
    expect(decisions.slice(0, 4)).toEqual([
      "container",
      "intent",
      "version",
      "confirmed",
    ]);
    expect(decisions.slice(4, 6).sort()).toEqual(["api", "worker"]);
    expect(decisions[6]).toBe("frontend");
    expect(decisions).toHaveLength(7);
    for (const permission of sample.decisions) {
      expect(Object.isFrozen(permission)).toBe(true);
      expect(permission.binding_digest).toBe(sha256Hex(sample.record));
      expect(permission.vercel_deployment_id).toBe(first.id);
      expect(permission.workflow_sha).toBe(
        install.installation.claim.workflow_sha
      );
      expect(permission.approval_generation).toBe(
        install.installation.approvalGeneration
      );
      if (
        ["container", "api", "worker", "frontend"].includes(
          permission.operation
        )
      ) {
        const role =
          permission.operation === "container"
            ? "secret"
            : permission.operation;
        expect(permission.logical_id).toBe(identity.logicalIds[role]);
        expect(permission.stage_digest).toMatch(/^[a-f0-9]{64}$/);
      }
    }
    expect(
      JSON.stringify({ admitted, prepared, decisions: sample.decisions })
    ).not.toMatch(
      /https:|synthetic-|secretmanager.googleapis|payload|accessToken|Bearer/
    );
  }, 60000);

test("refuse a forged record cursor, mixed authorities or caller-injected targets before I/O", async () => {
  const { install, calls, sample, services, frontend } = await provisionWorld();
  const { installation } = install;
  for (const invalid of [
    { ...install, deployments: Object.assign([], { metadata: "smuggled" }) },
    { ...install, deployments: "" },
    { ...install, stage: [] },
    { ...install, stage: undefined },
    { ...install, stage: { ...install.stage, slots: [] } },
    { ...install, stage: { ...install.stage, records: [frontend] } },
    { ...install, stage: { ...install.stage, generations: { extra: "123" } } },
    { ...install, stage: { ...install.stage, accounts: {} } },
    {
      ...install,
      stage: { ...install.stage, records: Object.assign([], { other: [] }) },
    },
    {
      ...install,
      stage: {
        ...install.stage,
        accounts: {
          ...install.stage.accounts,
          api: { generation: "000", uniqueId: "invalid" },
        },
      },
    },
    { ...install, installation: { ...installation, owned: async () => true } },
    { ...install, installation: { ...installation, authorize: undefined } },
    { ...install, deployments: [frontend] },
    { ...install, deployments: [services] },
    { ...install, deployments: [services, frontend] },
    { ...install, grantAccessToken: install.containerAccessToken },
    { ...install, stateAccessToken: install.grantAccessToken },
    { ...install, stateAccessToken: install.containerAccessToken },
    { ...install, containerAccessToken: "ordinary" },
    { ...install, role: "frontend" },
    { ...install, target: { phase: "frontend" } },
    Object.create(install),
    Object.defineProperty({ ...install }, "stage", {
      get() {
        throw new Error("never");
      },
    }),
  ]) {
    expect(await provisionPreviewRecord(invalid)).toEqual(blocked);
  }
  for (const secret of [
    installation.versionAccessToken,
    installation.sandboxAccessToken,
    installation.bindingJournalToken,
  ]) {
    for (const key of [
      "containerAccessToken",
      "stateAccessToken",
      "grantAccessToken",
    ])
      expect(
        await provisionPreviewRecord({
          ...install,
          [key]: Redacted.make(secret),
        })
      ).toEqual(blocked);
  }
  expect(calls).toEqual([]);
  expect(sample.decisions).toEqual([]);
}, 30000);

for (const { step, providerWrites, installationWrites } of [
  { step: "container", providerWrites: 0, installationWrites: 0 },
  { step: "intent", providerWrites: 1, installationWrites: 0 },
  { step: "version", providerWrites: 1, installationWrites: 1 },
  { step: "confirmed", providerWrites: 1, installationWrites: 2 },
  { step: "reader", providerWrites: 1, installationWrites: 3 },
  { step: "frontend", providerWrites: 3, installationWrites: 3 },
])
  test(`stop before an unauthorized ${step} operation and never recover a partial apply`, async () => {
    const { install, admittedFrom, sample, mock } = await provisionWorld();
    sample.hooks.approve = async ({ operation }: { operation: string }) =>
      operation === step ||
      (step === "reader" && ["api", "worker"].includes(operation))
        ? "true"
        : true;
    const prepared = await provisionPreviewRecord(install);
    if (step === "frontend") {
      expect(prepared.state).toBe("record-prepared");
      expect(await admitPreviewRecord(admittedFrom(prepared))).toEqual(blocked);
    } else expect(prepared).toEqual(blocked);
    expect(mock.writes).toHaveLength(providerWrites);
    expect(sample.writes).toHaveLength(installationWrites);
    expect(await provisionPreviewRecord(install)).toEqual(blocked);
    expect(mock.writes).toHaveLength(providerWrites);
    expect(sample.writes).toHaveLength(installationWrites);
  }, 60000);

for (const fault of [
  "claim",
  "version",
  "journal",
  "identity",
  "earlier",
  "account",
  "lease",
  "approval",
  "container",
])
  test("recheck the whole installation after the reader decision on " +
    fault, async () => {
    const { first, install, prior, sample, mock, identity, history } =
      await provisionWorld(true);
    let exercised = false;
    let permitted = true;
    sample.hooks.current = () => permitted;
    sample.hooks.approve = ({ operation }: { operation: string }) => {
      if (!["api", "worker"].includes(operation)) return true;
      if (fault === "claim") permitted = false;
      if (fault === "version") sample.provider.versions[0].etag = '"changed"';
      if (fault === "journal")
        sample.alter("confirmed", { workflow_sha: "a".repeat(40) });
      if (fault === "identity") history.original = undefined;
      if (fault === "earlier") {
        const id = Object.keys(install.stage.records[0].secret.grants)[0];
        const key = `${first.prefix}${id}.json`;
        first.rows.set(key, { ...first.rows.get(key), generation: "548396" });
      }
      if (fault === "account") {
        const [name, row] = first
          .accounts()
          .find(([key]: [string]) => key.includes("AccountApi"));
        first.rows.set(name, { ...row, generation: "658828" });
      }
      if (fault === "lease") first.rows.delete(first.lease);
      if (fault === "approval")
        sample.alter("intent", { approval_generation: "439881" });
      if (fault === "container")
        mock.sandbox.secrets.get(identity.name).secret.live.createTime =
          "2026-02-01T04:00:00Z";
      exercised = true;
      return true;
    };
    expect(prior).toHaveLength(1);
    expect(await provisionPreviewRecord(install)).toEqual(blocked);
    expect(sample.decisions).toHaveLength(5);
    expect(exercised).toBe(true);
    expect(mock.writes).toHaveLength(1);
    expect(await provisionPreviewRecord(install)).toEqual(blocked);
    expect(mock.writes).toHaveLength(1);
  }, 60000);

test("no grant can cross an unconfirmed version or be resumed after a lost reply", async () => {
  const { install, sample, first, mock } = await provisionWorld();
  const original = install.installation.request;
  let lost = false;
  install.installation.request = async (url: string, init: RequestInit) => {
    const reply = await original(url, init);
    if (init.method === "POST" && url.endsWith(":setIamPolicy")) {
      lost = true;
      throw new Error("reply lost");
    }
    return reply;
  };
  expect(await provisionPreviewRecord(install)).toEqual(blocked);
  expect(lost).toBe(true);
  expect(sample.writes).toEqual(["intent", "version", "confirmed"]);
  expect(mock.writes).toHaveLength(2);
  expect(first.rows.has(first.lease)).toBe(false);
  expect(await provisionPreviewRecord(install)).toEqual(blocked);
  expect(mock.writes).toHaveLength(2);
  expect(sample.writes).toEqual(["intent", "version", "confirmed"]);
}, 60000);

test("the frontend decision cannot reuse a stale record, mutated provider policy or expired authority", async () => {
  const {
    install,
    prior,
    sample,
    first,
    admittedFrom,
    identity,
    mock,
    services,
  } = await provisionWorld(true);
  const prepared = await provisionPreviewRecord(install);
  expect(prepared.state).toBe("record-prepared");
  const input = admittedFrom(prepared);
  for (const invalid of [
    { ...input, deployments: [services] },
    { ...input, deployments: [services, ...prior] },
    {
      ...input,
      deployments: Object.assign([...prior, services], { origin: "elsewhere" }),
    },
    {
      ...input,
      installation: {
        ...input.installation,
        versionAccessToken: install.installation.versionAccessToken,
      },
    },
    { ...input, stateAccessToken: input.grantAccessToken },
    { ...input, installation: { ...input.installation, authorize: undefined } },
    {
      ...input,
      installation: {
        ...input.installation,
        claim: { ...input.installation.claim, run_id: "12345" },
      },
    },
    {
      ...input,
      installation: { ...input.installation, approvalGeneration: "888" },
    },
    { ...input, stage: { ...prepared.stage, generations: {} } },
    { ...input, containerAccessToken: install.containerAccessToken },
  ])
    expect(await admitPreviewRecord(invalid)).toEqual(blocked);
  expect(sample.decisions).toHaveLength(6);
  let changed = false;
  sample.hooks.approve = ({ operation }: { operation: string }) => {
    if (operation === "frontend") {
      const secret = mock.sandbox.secrets.get(identity.name);
      secret.accessPolicy.etag = "new-policy";
      changed = true;
    }
    return true;
  };
  expect(await admitPreviewRecord(input)).toEqual(blocked);
  expect(changed).toBe(true);
  expect(first.rows.has(first.lease)).toBe(false);
  expect(mock.writes).toHaveLength(3);
}, 90000);

test("a stale controller decision cannot create a container, and its arguments are captured before any await", async () => {
  const { install, first, sample, services, mock } = await provisionWorld();
  let live = true;
  sample.hooks.current = () => live;
  sample.hooks.approve = () => {
    live = false;
    return true;
  };
  expect(await provisionPreviewRecord(install)).toEqual(blocked);
  expect(sample.decisions).toHaveLength(1);
  expect(sample.decisions[0].operation).toBe("container");
  expect(sample.writes).toEqual([]);
  expect(mock.writes).toEqual([]);
  const fresh = await provisionWorld();
  const run = provisionPreviewRecord(fresh.install);
  fresh.install.installation.bindings.approval.head_sha = "e".repeat(40);
  fresh.install.installation.claim.run_id = "876";
  fresh.install.installation.authorize = async () => false;
  fresh.install.installation.request = async () => {
    throw new Error("changed");
  };
  fresh.install.stage = undefined;
  fresh.install.deployments.push(services);
  const result = await run;
  expect(result.state).toBe("record-prepared");
  expect(result.stage).toEqual(await fresh.first.inspect([services]));
  expect(fresh.sample.writes).toEqual(["intent", "version", "confirmed"]);
  expect(first.records().length).toBeGreaterThan(0);
}, 60000);

for (const offset of [0, 1]) {
  for (const field of ["etag", "members"]) {
    test(`recheck the exact reader policy after decision ${offset + 1} on ${field} drift`, async () => {
      const { install, sample, mock, identity } = await provisionWorld();
      let decisions = 0;
      sample.hooks.approve = ({ operation }: { operation: string }) => {
        if (["api", "worker"].includes(operation) && decisions++ === offset) {
          const { accessPolicy } = mock.sandbox.secrets.get(identity.name);
          if (field === "etag") accessPolicy.etag = "YWJjZA==";
          else
            accessPolicy.bindings = [
              {
                role: "roles/secretmanager.secretAccessor",
                members: [`user:${testEmailAddress("other")}`],
              },
            ];
        }
        return true;
      };
      expect(await provisionPreviewRecord(install)).toEqual(blocked);
      expect(decisions).toBe(offset + 1);
      expect(mock.writes).toHaveLength(1 + offset);
      expect(sample.writes).toEqual(["intent", "version", "confirmed"]);
    }, 60000);
  }
}

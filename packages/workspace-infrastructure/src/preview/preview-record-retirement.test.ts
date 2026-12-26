import { expect, test } from "bun:test";
import { previewRecordPlan } from "@deskohub/workspace-cloud-run/preview-environment";
import { applyPreviewRecord } from "./preview-record-deploy";
import { applyPreviewRecordRemoval } from "./preview-record-retirement";

const { publishedRecord } = await import(
  new URL("./preview-record-retirement.test-utils.mjs", import.meta.url).href
);

for (const replacement of [false, true])
  test("remove the oldest record after its readers, keeping the replacement intact " +
    String(replacement), async () => {
    const { first, other, receipts, actions, deleted, identity, retire } =
      await publishedRecord();
    const initial = [first.accounts(), other.accounts(), other.records()];
    const old = await retire("frontend");
    expect(receipts.stage.records[0].phase).toBe("services");
    expect(await applyPreviewRecordRemoval(old)).toBeUndefined();
    if (replacement) {
      const [ungranted, services, frontend] = first.phases("dpl_Superseding");
      const prior = receipts.deployments;
      let before = prior;
      for (const entry of [ungranted, services, frontend]) {
        const after = [...prior, entry];
        receipts.stage = await first.create(before, after);
        before = after;
      }
      receipts.deployments = before;
    }
    const current = receipts.stage.records[1];
    await retire("services");
    expect(receipts.stage.records[0].phase).toBe("empty");
    expect(receipts.stage.records[1]).toEqual(current);
    expect(deleted).toEqual([]);
    const deletion = await retire("container");
    expect(receipts.stage.records).toEqual(current ? [current] : []);
    expect(await applyPreviewRecordRemoval(deletion)).toBeUndefined();
    expect(deleted).toEqual([identity.secretId]);
    expect(actions).toEqual(["frontend", "services", "container"]);
    expect([first.accounts(), other.accounts(), other.records()]).toEqual(
      initial
    );
  }, 60000);

test("only an exact stage and separate state and policy credentials may reach a retirement", async () => {
  const { first, proposal, actions, deleted } = await publishedRecord();
  const original = proposal("frontend");
  const before = first.calls.length;
  for (const invalid of [
    { ...original, remove: "services" },
    { ...original, remove: "container" },
    { ...original, remove: "all" },
    { ...original, deployments: [] },
    {
      ...original,
      deployments: [...original.deployments, ...original.deployments],
    },
    { ...original, generations: {} },
    { ...original, secretId: "wrong" },
    { ...original, stateAccessToken: original.accessToken },
    { ...original, accessToken: "plaintext" },
    { ...original, authorize: false },
    { ...original, request: undefined },
    Object.create(original),
  ]) {
    expect(await applyPreviewRecordRemoval(invalid)).toBeUndefined();
  }
  expect(first.calls.length).toBe(before);
  expect(actions).toEqual([]);
  expect(deleted).toEqual([]);
}, 30000);

for (const fault of [
  "lease",
  "denied",
  "lost",
  "uncertain",
  "readback",
  "late",
  "version",
  "delete",
])
  test("an uncertain or unauthorized record retirement stops after " +
    fault, async () => {
    const { first, mock, hooks, proposal, retire, actions, deleted, sample } =
      await publishedRecord();
    const container = fault === "version" || fault === "delete";
    if (container) {
      await retire("frontend");
      await retire("services");
      if (fault === "version") sample.provider.versions[0].etag = '"changed"';
      if (fault === "delete") hooks.lostDelete = true;
    }
    const input = proposal(container ? "container" : "frontend");
    const initial = mock.writes.length;
    hooks.authorize = () => {
      if (fault === "lease") first.rows.delete(first.lease);
      if (fault === "denied") return false;
      if (fault === "late") return "true";
      return true;
    };
    first.hooks.after = ({ url, method }: { url: URL; method: string }) => {
      if (url.hostname !== "secretmanager.googleapis.com") return;
      if (method === "POST" && fault === "lost")
        throw new Error("response lost");
      if (method === "POST" && fault === "uncertain") return Response.json({});
      if (
        fault === "readback" &&
        mock.writes.length > initial &&
        method === "GET"
      )
        return Response.json({}, { status: 503 });
    };
    expect(await applyPreviewRecordRemoval(input), fault).toBeUndefined();
    expect(first.rows.has(first.lease)).toBe(false);
    const expected = mock.writes.length;
    const decided = [...actions];
    expect(expected - initial).toBe(
      ["lost", "uncertain", "readback"].includes(fault) ? 1 : 0
    );
    expect(await applyPreviewRecordRemoval(input), fault).toBeUndefined();
    expect(mock.writes.length).toBe(expected);
    expect(actions).toEqual(decided);
    expect(deleted.length).toBe(fault === "delete" ? 1 : 0);
  }, 60000);

test("do not grant incoming access between removing old service readers and removing their container", async () => {
  const { first, receipts, retire } = await publishedRecord();
  await retire("frontend");
  const [empty, services, frontend] = first.phases("dpl_Superseding");
  const prior = receipts.deployments;
  await first.create(prior, [...prior, empty]);
  receipts.stage = await first.create([...prior, empty], [...prior, services]);
  receipts.deployments = [...prior, services];
  await retire("services");
  const before = first.calls.length;
  const pending = first.proposal(
    [receipts.deployments[0], frontend],
    receipts.stage
  );
  expect(await applyPreviewRecord(pending)).toBeUndefined();
  expect(first.calls.length).toBe(before);
  await retire("container");
  expect((await first.create([services], [frontend])).records[0].phase).toBe(
    "frontend"
  );
}, 60000);

test("the permission ends with the decision even while the old frontend marker and lease still exist", async () => {
  const { first, hooks, retire } = await publishedRecord();
  let available: (() => Promise<boolean>) | undefined;
  let duringWrite: boolean | undefined;
  hooks.authorize = (owned: () => Promise<boolean>) => {
    available = owned;
    return true;
  };
  first.hooks.before = async ({
    url,
    method,
  }: {
    url: URL;
    method: string;
  }) => {
    if (method === "POST" && url.pathname.endsWith(":setIamPolicy")) {
      expect(first.rows.has(first.lease)).toBe(true);
      duringWrite = await available?.();
    }
  };
  await retire("frontend");
  expect(duringWrite).toBe(false);
  expect(await available?.()).toBe(false);
}, 30000);

type Call = { url: URL; method: string };

const replacing = async () => {
  const operation = await publishedRecord();
  const { first, receipts, retire } = operation;
  await retire("frontend");
  const [empty, services] = first.phases("dpl_Superseding");
  const prior = receipts.deployments;
  await first.create(prior, [...prior, empty]);
  receipts.stage = await first.create([...prior, empty], [...prior, services]);
  receipts.deployments = [...prior, services];
  const [, next] = previewRecordPlan(
    first.prNumber,
    receipts.deployments
  ).records;
  if (!next) throw new Error("Missing replacement");
  return { ...operation, incoming: next.identity };
};

test("a replacement requires its own live receipt and a separate reader before any write", async () => {
  const { first, actions, mock, proposal } = await replacing();
  const original = proposal("services");
  const pin = original.replacement;
  const before = first.calls.length;
  let reads = 0;
  for (const replacement of [
    undefined,
    null,
    { ...pin, deploymentId: first.id },
    { ...pin, accessToken: original.accessToken },
    { ...pin, accessToken: original.stateAccessToken },
    { ...pin, extra: "unexpected" },
    {
      ...pin,
      get etag() {
        reads++;
        return pin.etag;
      },
    },
  ]) {
    expect(
      await applyPreviewRecordRemoval({ ...original, replacement })
    ).toBeUndefined();
  }
  expect(reads).toBe(0);
  expect(first.calls.length).toBe(before);
  const writes = mock.writes.length;
  for (const replacement of [
    { ...pin, createTime: "2024-01-02T03:04:05Z" },
    { ...pin, etag: '"other"' },
    { ...pin, policyEtag: btoa("changed") },
  ])
    expect(
      await applyPreviewRecordRemoval({ ...original, replacement })
    ).toBeUndefined();
  expect(actions).toEqual(["frontend"]);
  expect(mock.writes.length).toBe(writes);
  expect(
    first.calls.slice(before).every(({ method }: Call) => method === "GET")
  ).toBe(true);
}, 30000);

for (const fault of [
  "row",
  "missing",
  "recreated",
  "policy",
  "reader",
] as const) {
  test("replacement drift during authorization prevents revocation of the outgoing readers on " +
    fault, async () => {
    const { first, hooks, proposal, mock, actions, incoming } =
      await replacing();
    const key = `${first.prefix}${incoming.logicalIds.api}.json`;
    const before = mock.writes.length;
    let changed = false;
    hooks.authorize = () => {
      const row = first.rows.get(key);
      const container = mock.sandbox.secrets.get(incoming.name);
      switch (fault) {
        case "row":
          first.rows.set(key, { ...row, generation: "984837" });
          break;
        case "missing":
          mock.sandbox.secrets.delete(incoming.name);
          mock.resources.delete(incoming.name);
          break;
        case "recreated":
          container.secret.live.createTime = "2024-01-02T03:04:05Z";
          break;
        case "policy":
          container.accessPolicy.etag = btoa("changed");
          break;
        case "reader":
          container.accessPolicy.bindings[0].members.pop();
          break;
      }
      changed = true;
      return true;
    };
    expect(
      await applyPreviewRecordRemoval(proposal("services"))
    ).toBeUndefined();
    expect(changed).toBe(true);
    expect(actions).toEqual(["frontend", "services"]);
    expect(mock.writes.length).toBe(before);
    if (fault === "row") expect(first.rows.get(key).generation).toBe("984837");
  }, 30000);
}

test("losing the record lease during a dependency upload prevents the deleting marker", async () => {
  const { first, identity, proposal, actions } = await publishedRecord();
  const key = (id: string) => `${first.prefix}${id}.json`;
  let lost = false;
  first.hooks.after = ({ url, method }: Call) => {
    if (
      method === "POST" &&
      url.searchParams.get("name") === key(identity.logicalIds.secret)
    ) {
      lost = first.rows.delete(first.lease);
    }
  };
  expect(await applyPreviewRecordRemoval(proposal("frontend"))).toBeUndefined();
  expect(lost).toBe(true);
  expect(
    JSON.parse(first.rows.get(key(identity.logicalIds.frontend)).text).status
  ).toBe("created");
  expect(actions).toEqual([]);
}, 30000);

for (const fault of ["lease", "marker"] as const) {
  test("refuse container deletion after the final empty policy read changes the " +
    fault, async () => {
    const { first, identity, hooks, retire, proposal, deleted } =
      await publishedRecord();
    await retire("frontend");
    await retire("services");
    let changed = false;
    const key = `${first.prefix}${identity.logicalIds.secret}.json`;
    hooks.authorize = () => {
      first.hooks.after = ({ url, method }: Call) => {
        if (
          changed ||
          method !== "GET" ||
          !url.pathname.endsWith(":getIamPolicy")
        )
          return;
        if (fault === "lease") first.rows.delete(first.lease);
        else
          first.rows.set(key, { ...first.rows.get(key), generation: "984617" });
        changed = true;
      };
      return true;
    };
    expect(
      await applyPreviewRecordRemoval(proposal("container"))
    ).toBeUndefined();
    expect(changed).toBe(true);
    expect(deleted).toEqual([]);
  }, 30000);
}

for (const fault of ["lease", "row"] as const) {
  test("withhold the retirement receipt when the final marker DELETE changes the " +
    fault, async () => {
    const { first, identity, receipts, retire, proposal, deleted } =
      await replacing();
    await retire("services");
    const survivor = Object.keys(receipts.stage.records[1].secret.grants)[0];
    const key = `${first.prefix}${survivor}.json`;
    const marker = `${first.prefix}${identity.logicalIds.secret}.json`;
    let changed = false;
    first.hooks.after = ({ url, method }: Call) => {
      if (
        method !== "DELETE" ||
        decodeURIComponent(url.pathname.split("/o/")[1] ?? "") !== marker
      )
        return;
      if (fault === "lease") first.rows.delete(first.lease);
      else
        first.rows.set(key, { ...first.rows.get(key), generation: "984838" });
      changed = true;
    };
    expect(
      await applyPreviewRecordRemoval(proposal("container"))
    ).toBeUndefined();
    expect(changed).toBe(true);
    expect(deleted).toEqual([identity.secretId]);
  }, 30000);
}

test("keep the outgoing container when the replacement loses a reader during deletion approval", async () => {
  const { mock, hooks, retire, incoming, deleted, proposal, actions } =
    await replacing();
  await retire("services");
  const { accessPolicy } = mock.sandbox.secrets.get(incoming.name);
  hooks.authorize = () => {
    accessPolicy.bindings[0].members.pop();
    return true;
  };
  expect(
    await applyPreviewRecordRemoval(proposal("container"))
  ).toBeUndefined();
  expect(actions).toEqual(["frontend", "services", "container"]);
  expect(deleted).toEqual([]);
}, 30000);

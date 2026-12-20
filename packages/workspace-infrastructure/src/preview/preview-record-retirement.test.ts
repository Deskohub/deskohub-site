import { expect, test } from "bun:test";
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

test("a surviving replacement row that changes during revocation stops the policy write", async () => {
  const { first, receipts, retire, proposal, hooks, mock } =
    await publishedRecord();
  await retire("frontend");
  const [empty, services] = first.phases("dpl_Superseding");
  const prior = receipts.deployments;
  await first.create(prior, [...prior, empty]);
  receipts.stage = await first.create([...prior, empty], [...prior, services]);
  receipts.deployments = [...prior, services];
  const id = Object.keys(receipts.stage.records[1].secret.grants)[0];
  const key = first.prefix + id + ".json";
  const writes = mock.writes.length;
  hooks.authorize = () => {
    const row = first.rows.get(key);
    first.rows.set(key, { ...row, generation: "984837" });
    return true;
  };
  expect(await applyPreviewRecordRemoval(proposal("services"))).toBeUndefined();
  expect(mock.writes.length).toBe(writes);
  expect(first.rows.get(key).generation).toBe("984837");
}, 30000);

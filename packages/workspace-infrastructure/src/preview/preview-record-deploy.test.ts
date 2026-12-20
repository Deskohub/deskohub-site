import { expect, test } from "bun:test";
import { previewRecordPlan } from "@deskohub/workspace-cloud-run/preview-environment";
import { applyPreviewRecord } from "./preview-record-deploy";

const { recordDeploymentWorld } = await import(
  new URL("./preview-record-deploy.test-utils.mjs", import.meta.url).href
);

test("Alchemy creates only each reviewed PR's regional container, then the service readers and its one frontend", async () => {
  const { mock, worlds } = await recordDeploymentWorld();
  const [first, second] = worlds;
  const starting = [first.accounts(), second.accounts()];
  const [empty, services, frontend] = first.phases();
  const [other] = second.phases();
  await Promise.all([first.create([], [empty]), second.create([], [other])]);
  const sibling = second.records();
  await first.create([empty], [services]);
  await first.create([services], [frontend]);
  const plan = previewRecordPlan(1, [frontend]);
  expect(first.approvals.toSorted()).toEqual([...plan.logicalIds].sort());
  expect([first.accounts(), second.accounts()]).toEqual(starting);
  expect(second.records()).toEqual(sibling);
  expect(await second.inspect([other])).toBeDefined();
  expect(mock.writes).toHaveLength(5);
  for (const write of mock.writes) {
    expect(write.url.host).toEqual("secretmanager.googleapis.com");
    expect(write.method).toBe("POST");
    expect(write.url.href + write.body).not.toMatch(
      /versions|payload|:access|:addVersion|DATABASE_URL|synthetic-record-/
    );
  }
}, 30000);

test("the outgoing deployment's service readers and its account generations survive every step of the push", async () => {
  const {
    mock,
    worlds: [first, second],
  } = await recordDeploymentWorld();
  const [empty, older] = first.phases();
  const [fresh, services, frontend] = first.phases("dpl_FollowingPush");
  await first.create([], [empty]);
  const previous = await first.create([empty], [older]);
  const starting = [first.accounts(), second.accounts()];
  const initial = first.records();
  const writes = mock.writes.length;
  await first.create([older], [older, fresh]);
  await first.create([older, fresh], [older, services]);
  const complete = await first.create([older, services], [older, frontend]);
  expect(complete.records[0]).toEqual(previous.records[0]);
  for (const [name, row] of initial) expect(first.rows.get(name)).toEqual(row);
  expect([first.accounts(), second.accounts()]).toEqual(starting);
  expect(mock.writes.slice(writes)).toHaveLength(4);
  expect(first.records()).toHaveLength(7);
  expect(await first.inspect([frontend])).toBeUndefined();
  expect(await second.inspect([])).toBeDefined();
}, 30000);

test("malformed declarations and overlapping state and provider credentials stop before any read", async () => {
  const {
    worlds: [first],
  } = await recordDeploymentWorld();
  const [empty, services, frontend] = first.phases();
  const original = first.proposal([empty], await first.inspect([]));
  const calls = first.calls.length;
  for (const invalid of [
    { ...original, prNumber: "1" },
    { ...original, prNumber: 2.1 },
    { ...original, deployments: [] },
    { ...original, deployments: [frontend, empty] },
    { ...original, deployments: [services, empty] },
    { ...original, deployments: [empty, services] },
    {
      ...original,
      deployments: [{ ...empty, origin: "https://preview.invalid" }],
    },
    { ...original, policyEtag: "AQI=" },
    { ...original, policyEtag: undefined },
    { ...original, accessToken: original.stateAccessToken },
    { ...original, stateAccessToken: "not-redacted" },
    { ...original, accessToken: "not-redacted" },
    { ...original, generations: { sibling: "123" } },
    { ...original, request: null },
    { ...original, authorize: false },
    { ...original, role: "roles/owner" },
    Object.create(original),
    Object.defineProperty({ ...original }, "authorize", {
      get: () => original.authorize,
    }),
    { ...original, [Symbol()]: true },
  ])
    expect(await applyPreviewRecord(invalid)).toBeUndefined();
  expect(first.calls).toHaveLength(calls);
}, 30000);

test("a missing or stale receipt cannot grant any reader, skip services or remove the other deployment", async () => {
  const {
    mock,
    worlds: [first],
  } = await recordDeploymentWorld();
  const [empty, services, frontend] = first.phases();
  const [other] = first.phases("dpl_Unapproved");
  const stage = await first.create([], [empty]);
  const prior = first.records();
  const [id] = Object.keys(stage.generations);
  if (!id) throw new Error("Missing container generation");
  const next = first.proposal([services], stage);
  const attempts = [
    { ...next, generations: {} },
    { ...next, generations: { [id]: "900723" } },
    { ...next, policyEtag: "AgM=" },
    { ...next, policyEtag: undefined },
    { ...next, deployments: [frontend] },
    first.proposal([other], { generations: {}, records: [] }),
    first.proposal([empty], { generations: {}, records: [] }),
  ];
  for (const attempt of attempts) {
    expect(await applyPreviewRecord(attempt)).toBeUndefined();
    expect(first.approvals).toHaveLength(1);
    expect(mock.writes).toHaveLength(1);
    expect(first.records()).toEqual(prior);
  }
}, 30000);

for (const fault of [
  "denied",
  "truthy",
  "threw",
  "lease",
  "generation",
  "lost-reply",
  "lost-lease-after-post",
  "replaced-lease-after-post",
  "missing-readback",
]) {
  test(`an uncertain creation stops on ${fault} and cannot be submitted again`, async () => {
    const {
      mock,
      worlds: [first],
    } = await recordDeploymentWorld();
    const [empty] = first.phases();
    const input = first.proposal([empty], await first.inspect([]));
    let owns: (() => Promise<boolean>) | undefined;
    first.hooks.authorize = (id: string, owned: () => Promise<boolean>) => {
      owns = owned;
      if (fault === "denied") return false;
      if (fault === "truthy") return "yes";
      if (fault === "threw") throw new Error("failed decision");
      if (fault === "lease") first.rows.delete(first.lease);
      if (fault === "generation") {
        const key = first.prefix + id + ".json";
        mock.storage.put(key, first.rows.get(key).text);
      }
      return true;
    };
    let posted = false;
    let readbacks = 0;
    first.hooks.after = ({ url, method }: { url: URL; method: string }) => {
      if (url.hostname !== "secretmanager.googleapis.com") return;
      if (method === "POST") {
        posted = true;
        if (fault === "lost-reply") throw new Error("response lost");
        if (fault === "lost-lease-after-post") first.rows.delete(first.lease);
        if (fault === "replaced-lease-after-post")
          mock.storage.put(
            first.lease,
            JSON.stringify({
              token: "other",
              expiresAt: Date.now() + 60_000,
            })
          );
      } else if (posted && fault === "missing-readback") {
        readbacks++;
        return Response.json(
          { error: { code: 404, status: "NOT_FOUND" } },
          { status: 404 }
        );
      }
    };
    const expectedPost = ![
      "denied",
      "truthy",
      "threw",
      "lease",
      "generation",
    ].includes(fault);
    expect(await applyPreviewRecord(input)).toBeUndefined();
    expect(first.approvals).toHaveLength(1);
    expect(await owns?.()).toBe(false);
    expect(posted).toBe(expectedPost);
    expect(readbacks).toBe(fault === "missing-readback" ? 1 : 0);
    const key = first.prefix + first.approvals[0] + ".json";
    expect(JSON.parse(first.rows.get(key).text).status).toBe("creating");
    if (fault === "replaced-lease-after-post")
      expect(first.rows.has(first.lease)).toBe(true);
    expect(mock.writes).toHaveLength(expectedPost ? 1 : 0);
    delete first.hooks.authorize;
    delete first.hooks.after;
    expect(await applyPreviewRecord(input)).toBeUndefined();
    expect(first.approvals).toHaveLength(1);
    expect(mock.writes).toHaveLength(expectedPost ? 1 : 0);
    expect(await first.inspect([empty])).toBeUndefined();
  }, 30000);
}

test("losing the lease as the last row lands withholds the receipt", async () => {
  const {
    mock,
    worlds: [first],
  } = await recordDeploymentWorld();
  const [empty] = first.phases();
  const input = first.proposal([empty], await first.inspect([]));
  let lost = false;
  first.hooks.after = ({ url, method }: { url: URL; method: string }) => {
    const key = url.searchParams.get("name");
    if (
      method !== "POST" ||
      !key ||
      key === first.lease ||
      !key.startsWith(first.prefix)
    )
      return;
    if (JSON.parse(first.rows.get(key).text).status !== "created") return;
    lost = first.rows.delete(first.lease);
  };
  expect(await applyPreviewRecord(input)).toBeUndefined();
  expect(lost).toBe(true);
  expect(mock.writes).toHaveLength(1);
  expect(first.approvals).toHaveLength(1);
}, 30000);

test("a lease lost during a direct grant leaves its creating marker and stops the next grant", async () => {
  const {
    mock,
    worlds: [first],
  } = await recordDeploymentWorld();
  const [empty, services] = first.phases();
  const input = first.proposal([services], await first.create([], [empty]));
  let grants = 0;
  first.hooks.after = ({ url, method }: { url: URL; method: string }) => {
    if (method === "POST" && url.pathname.endsWith(":setIamPolicy")) {
      grants++;
      first.rows.delete(first.lease);
    }
  };
  expect(await applyPreviewRecord(input)).toBeUndefined();
  expect(grants).toBe(1);
  expect(mock.writes).toHaveLength(2);
  expect(first.approvals).toHaveLength(2);
  const marker = first.prefix + first.approvals.at(-1) + ".json";
  expect(JSON.parse(first.rows.get(marker).text).status).toBe("creating");
  expect(await first.inspect([services])).toBeUndefined();
}, 30000);

test("no reader is replayed after the second permission is lost, and the frontend stays out", async () => {
  const {
    mock,
    worlds: [first],
  } = await recordDeploymentWorld();
  const [empty, services, frontend] = first.phases();
  const stage = await first.create([], [empty]);
  const next = first.proposal([services], stage);
  const plan = previewRecordPlan(1, [frontend]);
  let grants = 0;
  first.hooks.authorize = () => ++grants === 1;
  expect(await applyPreviewRecord(next)).toBeUndefined();
  expect(grants).toBe(2);
  expect(mock.writes).toHaveLength(2);
  delete first.hooks.authorize;
  expect(await applyPreviewRecord(next)).toBeUndefined();
  expect(
    await applyPreviewRecord(first.proposal([frontend], stage))
  ).toBeUndefined();
  expect(await first.inspect([services])).toBeUndefined();
  expect(mock.writes).toHaveLength(2);
  const [record] = plan.records;
  if (!record) throw new Error("Missing frontend deployment");
  expect(JSON.stringify(mock.writes)).not.toContain(record.identity.principal);
}, 30000);

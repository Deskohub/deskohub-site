import { expect, test } from "bun:test";

const { closedFrontend, registrySuite } = await import(
  new URL("./preview-deployment-retirement.test-utils.mjs", import.meta.url)
    .href
);
const { retireNextPreviewDeployment, verifyPreviewDeploymentsRemoved } =
  await import(
    new URL(
      "../../../../.github/actions/workspace-backend-preview/deployment-retirement-controller.mjs",
      import.meta.url
    ).href
  );

const refused = {
  state: "unknown",
  reason: "deployment-retirement-unverified",
};
const gone = { state: "deployments-removed", database: "absent", merged: true };
const removed = (id: string) => ({
  state: "deployment-removed",
  deployment_id: id,
});

test("record the exact terminal deployments and retire only one immutable ID at a time", async () => {
  const ready = await registrySuite([1, 2]);
  const {
    options,
    entries,
    deleted,
    permissions,
    approved,
    earlier,
    record,
    writes,
  } = await closedFrontend({ ready });
  // Neither the deployment journal nor the Vercel remover can borrow
  // access from an earlier step, or share access with each other.
  const credentials = [
    "approvalAccessToken",
    "sandboxAccessToken",
    "receiptAccessToken",
    "journalAccessToken",
    "retirementAccessToken",
  ];
  for (const key of [
    "deploymentJournalAccessToken",
    "vercelRemovalAccessToken",
  ]) {
    for (const earlierKey of credentials) {
      let calls = 0;
      const shared = {
        ...options,
        [key]: options[earlierKey],
        request: () => {
          calls++;
          throw new Error("unexpected provider read");
        },
      };
      expect(await retireNextPreviewDeployment(shared)).toEqual(refused);
      if (key !== "vercelRemovalAccessToken")
        expect(await verifyPreviewDeploymentsRemoved(shared)).toEqual(refused);
      expect(calls, key + " = " + earlierKey).toBe(0);
    }
    credentials.push(key);
  }
  expect((await verifyPreviewDeploymentsRemoved(options)).state).toBe(
    "unknown"
  );
  expect(writes).toEqual([]);
  expect(permissions).toEqual([]);
  expect(await retireNextPreviewDeployment(options)).toEqual(removed(earlier));
  expect(writes).toHaveLength(2);
  expect(deleted).toEqual([earlier]);
  expect(Array.from(entries.keys())).toEqual([approved]);
  const plan = JSON.parse(new TextDecoder().decode(record().live.bytes));
  expect(plan.deployments.map(({ id }: { id: string }) => id)).toEqual([
    earlier,
    approved,
  ]);
  expect(JSON.stringify(plan)).not.toMatch(
    /https:|vercel\.app|synthetic-|credentials|token/i
  );
  expect(record(earlier).live).toBeDefined();
  expect(record(approved).live).toBeUndefined();
  expect(await verifyPreviewDeploymentsRemoved(options)).toEqual(refused);
  expect(await retireNextPreviewDeployment(options)).toEqual(removed(approved));
  expect(deleted).toEqual([earlier, approved]);
  expect(record(approved).live).toBeDefined();
  expect(writes).toHaveLength(3);
  const readonly = {
    ...options,
    authorizeDeploymentRemoval: undefined,
    vercelRemovalAccessToken: undefined,
  };
  const calls = permissions.length;
  expect(await verifyPreviewDeploymentsRemoved(readonly)).toEqual(gone);
  expect(permissions).toHaveLength(calls);
  expect(await retireNextPreviewDeployment(options)).toEqual(gone);
  expect(writes).toHaveLength(3);
  expect(deleted).toEqual([earlier, approved]);
}, 60000);

test("without a confirmed cloud removal there is no frontend plan or delete", async () => {
  const { options, reads, writes, deleted, permissions } = await closedFrontend(
    { retireImages: false }
  );
  expect(await retireNextPreviewDeployment(options)).toEqual(refused);
  expect(await verifyPreviewDeploymentsRemoved(options)).toEqual(refused);
  expect({ reads, writes, deleted, permissions }).toEqual({
    reads: [],
    writes: [],
    deleted: [],
    permissions: [],
  });
}, 60000);

test("only an authorized, current and independently idle target may reach a delete", async () => {
  const { frontend } = await closedFrontend();
  for (const reason of [
    "permission",
    "truthy",
    "stop",
    "reopened",
    "late",
    "intent-lost",
    "late-stop",
    "new-preview",
    "changed-preview",
    "late-approval",
    "during-last-inventory",
    "reappeared",
  ]) {
    const {
      options,
      events,
      entries,
      earlier,
      approved,
      record,
      writes,
      deleted,
      current,
      add,
    } = frontend();
    const pr = structuredClone(current.pr);
    if (reason === "during-last-inventory") {
      let stop = false;
      events.authorize = () => !stop;
      events.read = (url: URL) => {
        if (record(earlier).live && url.pathname === "/v7/deployments")
          stop = true;
      };
    }
    if (reason === "permission") events.authorize = () => false;
    if (reason === "truthy") events.authorize = () => "true";
    if (reason === "stop") events.idle = () => 1;
    if (reason === "late-approval")
      events.authorize = () => !record(earlier).live;
    if (reason === "late-stop") events.idle = () => !record(earlier).live;
    if (reason === "late") add("dpl_tooLate", "7".repeat(40), -1);
    if (reason === "reopened") current.pr.state = "open";
    events.record = (url: URL, init: RequestInit) => {
      if (init.method !== "POST") return;
      if (url.searchParams.get("name")?.endsWith("/plan.json")) {
        if (reason === "new-preview") add("dpl_sibling", "7".repeat(40), 1000);
        if (reason === "changed-preview")
          entries.get(approved).deployment.gitSource.prId = 2;
        return;
      }
      if (reason === "intent-lost")
        throw new Error("Unconfirmed journal upload");
      if (reason === "reappeared")
        entries.get(earlier).deployment.readyState = "BUILDING";
    };
    const result = await retireNextPreviewDeployment(options);
    expect(result.state, reason).toBe("unknown");
    expect(deleted, reason).toEqual([]);
    if (["permission", "truthy", "stop", "reopened", "late"].includes(reason))
      expect(writes, reason).toEqual([]);
    if (
      [
        "intent-lost",
        "late-stop",
        "late-approval",
        "during-last-inventory",
      ].includes(reason)
    ) {
      expect(record(earlier).live, reason).toBeDefined();
      events.authorize = () => true;
      events.idle = () => true;
      expect(await retireNextPreviewDeployment(options)).toEqual(refused);
      expect(writes).toHaveLength(2);
      expect(deleted).toEqual([]);
    }
    Object.assign(current.pr, pr);
  }
}, 120000);

test("unconfirmed deletions never retry and cannot be inferred from just a branch list", async () => {
  const { frontend } = await closedFrontend();
  for (const failure of [
    "no-response",
    "conflict",
    "foreign",
    "partial",
    "redirect",
    "oversized",
    "empty",
    "provider-failure",
    "not-removed",
    "moved",
  ]) {
    const { events, options, earlier, approved, entries, writes, deleted } =
      frontend();
    const saved = entries.get(earlier).deployment;
    events.beforeDelete = () => {
      if (failure === "no-response") throw new Error("unconfirmed");
      if (failure === "conflict") return new Response(null, { status: 409 });
      if (failure === "foreign")
        return Response.json({ state: "DELETED", uid: "dpl_foreign" });
      if (failure === "partial") return Response.json({ uid: earlier });
      if (failure === "redirect")
        return Response.redirect("https://example.invalid/blocked");
      if (failure === "oversized")
        return new Response(
          " ".repeat(2048) + JSON.stringify({ state: "DELETED", uid: earlier })
        );
      if (failure === "empty") return new Response(null, { status: 204 });
      if (failure === "provider-failure")
        return Response.json({
          error: "opaque",
          state: "DELETED",
          uid: earlier,
        });
      if (failure === "not-removed")
        return Response.json({ state: "DELETED", uid: earlier });
    };
    if (failure === "moved")
      events.afterDelete = () => {
        events.read = (url: URL) =>
          url.pathname.endsWith(`/${earlier}`)
            ? Response.json(saved)
            : undefined;
      };
    expect(await retireNextPreviewDeployment(options), failure).toEqual(
      refused
    );
    expect(deleted).toEqual([earlier]);
    expect(await retireNextPreviewDeployment(options), failure).toEqual(
      refused
    );
    expect(deleted).toEqual([earlier]);
    expect(writes).toHaveLength(2);
    expect(entries.has(approved)).toBe(true);
  }
}, 120000);

test("on lost reply the next observation needs direct absence and the same ordered evidence", async () => {
  const {
    options,
    events,
    record,
    earlier,
    approved,
    deleted,
    entries,
    add,
    writes,
  } = await closedFrontend();
  events.afterDelete = () => {
    throw new Error("lost reply after deletion");
  };
  expect(await retireNextPreviewDeployment(options)).toEqual(refused);
  expect(deleted).toEqual([earlier]);
  expect(entries.has(earlier)).toBe(false);
  events.afterDelete = undefined;
  const plan = record().live;
  const intent = record(earlier).live;
  const original = JSON.parse(new TextDecoder().decode(intent.bytes));
  const changed = (fields: Record<string, string>) => {
    record(earlier).live = {
      ...intent,
      bytes: new TextEncoder().encode(
        JSON.stringify({ ...original, ...fields })
      ),
    };
  };
  const corruptions: ReadonlyArray<Record<string, string>> = [
    { plan_generation: "888" },
    { plan_digest: "e".repeat(64) },
    { approval_digest: "6".repeat(64) },
    { cloud_generation: "1234" },
    { cloud_digest: "7".repeat(64) },
    { workflow_id: "991" },
    { observed_at: new Date(Date.now() + 100000).toISOString() },
  ];
  for (const fields of corruptions) {
    changed(fields);
    expect(await retireNextPreviewDeployment(options)).toEqual(refused);
  }
  record(earlier).live = undefined;
  expect(await retireNextPreviewDeployment(options)).toEqual(refused);
  record(earlier).live = intent;
  record().live = { ...plan, generation: "3125" };
  expect(await retireNextPreviewDeployment(options)).toEqual(refused);
  record().live = plan;
  record().softDeleted.push({ generation: "900" });
  expect(await retireNextPreviewDeployment(options)).toEqual(refused);
  record().softDeleted.length = 0;
  add("dpl_reuse", "8".repeat(40), 1000);
  expect(await retireNextPreviewDeployment(options)).toEqual(refused);
  entries.delete("dpl_reuse");
  expect(deleted).toEqual([earlier]);
  expect(writes).toHaveLength(2);
  expect(await retireNextPreviewDeployment(options)).toEqual(removed(approved));
  expect(deleted).toEqual([earlier, approved]);
  expect(await verifyPreviewDeploymentsRemoved(options)).toEqual(gone);
}, 120000);

test("same-head deployments and retirement histories stay independent on merge and close", async () => {
  const ready = await registrySuite([1, 2]);
  const [first, second] = await Promise.all([
    closedFrontend({ number: 1, ready }),
    closedFrontend({ number: 2, ready, merged: false }),
  ]);
  expect(first.scope.approval.head_sha).toBe(second.scope.approval.head_sha);
  expect(first.approved).not.toBe(second.approved);
  expect(
    await Promise.all([
      retireNextPreviewDeployment(first.options),
      retireNextPreviewDeployment(second.options),
    ])
  ).toEqual([removed(first.earlier), removed(second.earlier)]);
  first.record(first.earlier).live.generation = "failure";
  expect(await retireNextPreviewDeployment(first.options)).toEqual(refused);
  expect(await retireNextPreviewDeployment(second.options)).toEqual(
    removed(second.approved)
  );
  expect(await verifyPreviewDeploymentsRemoved(second.options)).toEqual({
    state: "deployments-removed",
    merged: false,
    database: "present",
  });
  expect(first.deleted).toEqual([first.earlier]);
  expect(first.entries.has(first.approved)).toBe(true);
  expect(second.deleted).toEqual([second.earlier, second.approved]);
}, 120000);

test("an empty terminal inventory needs independent proof, a sealed plan and unchanged history", async () => {
  const {
    options,
    entries,
    approved,
    events,
    writes,
    reads,
    permissions,
    deleted,
    record,
  } = await closedFrontend();
  const deployment = entries.get(approved).deployment;
  entries.clear();
  expect(await verifyPreviewDeploymentsRemoved(options)).toEqual(refused);
  expect(writes).toEqual([]);
  expect(await retireNextPreviewDeployment(options)).toEqual(gone);
  expect(await verifyPreviewDeploymentsRemoved(options)).toEqual(gone);
  expect(
    permissions.every((p: { target_id: string | null }) => p.target_id === null)
  ).toBe(true);
  expect(reads).toContain(`/v13/deployments/${approved}`);
  expect(writes).toHaveLength(1);
  events.read = (url: URL) =>
    url.pathname.endsWith(`/${approved}`)
      ? Response.json(deployment)
      : undefined;
  expect(await verifyPreviewDeploymentsRemoved(options)).toEqual(refused);
  events.read = undefined;
  record().softDeleted.push({ generation: "900" });
  expect(await verifyPreviewDeploymentsRemoved(options)).toEqual(refused);
  expect(deleted).toEqual([]);
  expect(writes).toHaveLength(1);
}, 60000);

test("a change after deployment intent blocks deletion and never permits a replay", async () => {
  const { frontend } = await closedFrontend();
  for (const drift of ["lease", "branch", "deployment"]) {
    const { options, events, earlier, record, deleted, writes, current, add } =
      frontend();
    const lease = structuredClone(current.run.lease);
    const retired = current.capture.retired;
    let changed = false;
    events.idle = () => {
      if (record(earlier).live && !changed) {
        changed = true;
        if (drift === "lease") current.run.lease.run_id = "77";
        if (drift === "branch") current.capture.retired = !retired;
        if (drift === "deployment") add("dpl_surprise", "7".repeat(40), 1000);
      }
      return true;
    };
    try {
      expect(await retireNextPreviewDeployment(options), drift).toEqual(
        refused
      );
      expect(changed).toBe(true);
      expect(deleted).toEqual([]);
      expect(record(earlier).live).toBeDefined();
    } finally {
      Object.assign(current.run.lease, lease);
      current.capture.retired = retired;
    }
    expect(await retireNextPreviewDeployment(options)).toEqual(refused);
    expect(writes).toHaveLength(2);
    expect(deleted).toEqual([]);
  }
}, 120000);

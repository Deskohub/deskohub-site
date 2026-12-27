import { expect, test } from "bun:test";
import {
  previewAccountLogicalIds,
  previewFoundationLogicalIds,
  previewInitialServiceLogicalIds,
  previewQueueEnqueuerLogicalId,
  previewQueueEnqueuers,
  previewQueueLogicalIds,
  previewQueueTopics,
} from "@deskohub/workspace-cloud-run/preview-environment";
import { previewAction } from "./preview-environment.test-utils";
import { databaseFor } from "./preview-frontend.test-utils";

const { createRequestedPublishingPreview, createRequestedInitialServices } =
  await import(
    new URL("./create-requested-foundation.mjs", import.meta.url).href
  );
const { initialServiceSandbox } = await import(
  new URL("./initial-service-deploy.test-utils.mjs", import.meta.url).href
);
const { inspectRequestedPreview } = await import(
  new URL("./inspect-requested-preview.mjs", import.meta.url).href
);
const { setup, sha } = await previewAction("provider-inventory.test-utils");
const { queueName, member } = await previewAction("queue.test-utils");

const publishers = previewQueueTopics.flatMap((topic) =>
  previewQueueEnqueuers[topic].map((account) => ({
    topic,
    account,
    logicalId: previewQueueEnqueuerLogicalId(
      previewQueueLogicalIds[topic],
      account
    ),
  }))
);
const ids = [
  ...previewFoundationLogicalIds,
  ...previewInitialServiceLogicalIds,
  ...publishers.map(({ logicalId }) => logicalId),
];
const publishing = (pr: number) => ({
  state: "publishing-configured",
  pr_number: pr,
  head_sha: sha("a"),
});
interface Call {
  url: URL;
  method: string;
  number: number;
  body?: string;
}
const isGrant = (call: Call) =>
  call.url.hostname === "cloudtasks.googleapis.com" &&
  call.url.pathname.endsWith(":setIamPolicy");
const isRead = (call: Call) =>
  call.url.hostname === "cloudtasks.googleapis.com" &&
  call.url.pathname.endsWith(":getIamPolicy");
const isRelease = (call: Call) =>
  call.url.hostname === "storage.googleapis.com" && call.method === "DELETE";
const granted = (mock: ReturnType<typeof initialServiceSandbox>) =>
  mock.writes.filter(isGrant);
const refused = { state: "refused", reason: "publishing-unconfirmed" };
const stale = { state: "refused", reason: "request-stale-after-create" };

test("only a proved deployment receives the declared queue grants, then proves the same generation for reuse", async () => {
  const mock = initialServiceSandbox();
  const suite = setup();
  const run = mock.forPr(suite, 1);
  const current = suite.world.prs.get(1);
  current.body = "## E2E flows\n- none\n";
  current.labels = [{ name: "workspace-preview" }];
  expect(await createRequestedPublishingPreview(run.options)).toEqual(
    publishing(1)
  );
  const grants = granted(mock);
  expect(grants).toHaveLength(8);
  expect(run.probes).toHaveLength(2);
  expect(mock.calls.filter(isRelease)).toHaveLength(3);
  const [before, after] = run.probes;
  const first = mock.calls.indexOf(grants[0]);
  const last = mock.calls.indexOf(grants.at(-1));
  expect(first).toBeGreaterThan(before.observedAt);
  expect(last).toBeLessThan(after.observedAt);
  expect(
    mock.calls.slice(last + 1, after.observedAt).filter(isRelease)
  ).toHaveLength(1);
  expect(mock.calls.slice(after.observedAt).filter(isRead)).not.toBeEmpty();
  expect(
    mock.calls.slice(before.observedAt, first).filter(isRead)
  ).not.toBeEmpty();
  expect(after.url).toBe(before.url);
  expect(mock.writes.slice(-8)).toEqual(grants);
  for (const topic of previewQueueTopics) {
    const name = queueName(run.desired, topic);
    const members = previewQueueEnqueuers[topic].map((role) =>
      member(run.desired, role)
    );
    const policy = mock.sandbox.queues.queuePolicies.get(name);
    expect(policy.bindings).toEqual([
      {
        role: "roles/cloudtasks.enqueuer",
        members: expect.arrayContaining(members),
      },
    ]);
    expect(policy.bindings[0].members).toHaveLength(members.length);
    const writes = grants.filter(
      (call: Call) => call.url.pathname === `/v2/${name}:setIamPolicy`
    );
    expect(writes).toHaveLength(members.length);
    for (const [index, call] of writes.entries()) {
      expect(call.method).toBe("POST");
      const { policy } = JSON.parse(call.body);
      expect(policy.bindings).toHaveLength(1);
      expect(policy.bindings[0].members).toHaveLength(index + 1);
    }
  }
  expect([...mock.storage.objects.keys()].sort()).toEqual(
    ids.map((id) => `${run.prefix + id}.json`).sort()
  );
  for (const { logicalId, account, topic } of publishers) {
    const { text } = mock.storage.objects.get(`${run.prefix + logicalId}.json`);
    const { status, props } = JSON.parse(text);
    expect(status).toBe("created");
    expect(props).toEqual({
      kind: "cloudtasks.queue",
      name: queueName(run.desired, topic),
      role: "roles/cloudtasks.enqueuer",
      member: member(run.desired, account),
    });
    for (const parent of [
      previewAccountLogicalIds[account],
      previewQueueLogicalIds[topic],
    ]) {
      const row = mock.storage.objects.get(`${run.prefix + parent}.json`);
      expect(JSON.parse(row.text).downstream).toContain(logicalId);
    }
  }
  const writes = mock.writes.length;
  expect((await createRequestedPublishingPreview(run.options)).state).toBe(
    "refused"
  );
  expect(mock.writes).toHaveLength(writes);
  const observed = await inspectRequestedPreview({
    ...run.options,
    database: { ...databaseFor(1, run.desired.environment_id), version: "1" },
  });
  expect(observed.state).toBe("observed");
  expect(observed.run_e2e).toBe(false);
  expect(mock.writes).toHaveLength(writes);
}, 30_000);

test("neither an extra input switch nor a supplied receipt can opt an ordinary service create into publishing", async () => {
  const mock = initialServiceSandbox({ recordCalls: false });
  const run = mock.forPr(setup(), 1);
  const result = await createRequestedInitialServices({
    ...run.options,
    publishing: true,
    receipt: {},
  });
  expect(result.state).toBe("services-created");
  expect(granted(mock)).toBeEmpty();
  expect(run.probes).toHaveLength(1);
});

for (const why of [
  "failed proof",
  "lease lost",
  "withdrawn",
  "unexpected grant",
  "pending task",
  "queue policy changed",
]) {
  test(`does not grant a publisher after the first probe if ${why}`, async () => {
    const mock = initialServiceSandbox({ recordCalls: false });
    const suite = setup();
    const run = mock.forPr(suite, 1);
    const sendFrontend = async (url: string, init: RequestInit) => {
      const response = await run.options.sendFrontend(url, init);
      const topic = previewQueueTopics[0];
      const name = queueName(run.desired, topic);
      const queues = mock.sandbox.queues;
      if (why === "failed proof") return Response.json({});
      if (why === "lease lost") run.lease.acquired = false;
      if (why === "withdrawn")
        suite.world.prs.get(1).body = "## E2E flows\n- none\n";
      if (why === "unexpected grant")
        queues.queuePolicies.get(name).bindings = [
          {
            role: "roles/cloudtasks.enqueuer",
            members: [member(run.desired, "api")],
          },
        ];
      if (why === "pending task") queues.tasks.set(name, { tasks: [{}] });
      if (why === "queue policy changed")
        queues.queuePolicies.get(name).etag = "AQM=";
      return response;
    };
    expect(
      await createRequestedPublishingPreview({ ...run.options, sendFrontend })
    ).toEqual(
      why === "withdrawn"
        ? stale
        : { state: "refused", reason: "services-unconfirmed" }
    );
    expect(run.probes).toHaveLength(1);
    expect(granted(mock)).toBeEmpty();
  });
}

for (const failure of [
  "conflict",
  "lost reply",
  "wrong reply",
  "withdrawn",
  "pending task",
  "service disappeared",
  "changed deployment grant",
  "moved policy",
  "lost approval",
  "changed row",
]) {
  test(
    "stops after the first direct grant on " +
      failure +
      " with no retry or repair",
    async () => {
      const mock = initialServiceSandbox({ recordCalls: false });
      const suite = setup();
      let interrupted = false;
      const run = mock.forPr(
        suite,
        1,
        (call: Call) => {
          if (isGrant(call) && failure === "conflict") {
            interrupted = true;
            return Response.json(
              { error: { code: 409, status: "ABORTED" } },
              { status: 409 }
            );
          }
        },
        (call: Call) => {
          if (!isGrant(call) || interrupted) return;
          interrupted = true;
          if (failure === "lost reply")
            throw new Error("private provider text");
          if (failure === "wrong reply")
            return Response.json({ etag: "AQI=", bindings: [] });
          if (failure === "withdrawn")
            suite.world.prs.get(1).body = "## E2E flows\n- none\n";
          const other = [...mock.sandbox.queues.queuePolicies.keys()].find(
            (key) => !call.url.pathname.includes(key)
          );
          if (failure === "pending task")
            mock.sandbox.queues.tasks.set(other, { tasks: [{}] });
          if (failure === "service disappeared") mock.running.clear();
          if (failure === "changed deployment grant") {
            const email =
              run.desired.resources.service_accounts["frontend-invoker"];
            mock.sandbox.queues.invokerPolicies.get(email).etag = "Agk=";
          }
          if (failure === "moved policy")
            mock.sandbox.queues.queuePolicies.get(other).etag = "AQM=";
          if (failure === "lost approval") suite.approvals.length = 0;
          if (failure === "changed row") {
            const key =
              run.prefix +
              previewAccountLogicalIds["scheduler-invoker"] +
              ".json";
            mock.storage.put(key, mock.storage.objects.get(key).text);
          }
        }
      );
      expect(await createRequestedPublishingPreview(run.options)).toEqual(
        failure === "withdrawn" ? stale : refused
      );
      expect(interrupted).toBe(true);
      expect(granted(mock)).toHaveLength(1);
      const writes = mock.writes.length;
      expect(
        (await createRequestedPublishingPreview(run.options)).state
      ).not.toBe("publishing-configured");
      expect(mock.writes).toHaveLength(writes);
    }
  );
}

test("no label and no selected flows cannot create any preview resources", async () => {
  const mock = initialServiceSandbox();
  const suite = setup();
  const run = mock.forPr(suite, 1);
  const pr = suite.world.prs.get(1);
  pr.body = "## E2E flows\n- none\n";
  pr.labels = [];
  const result = await createRequestedPublishingPreview(run.options);
  expect(result).toEqual({ state: "skipped", reason: "no-demand" });
  expect(mock.calls).toBeEmpty();
  expect(mock.writes).toBeEmpty();
  expect(run.probes).toBeEmpty();
});

for (const failure of [
  "failed proof",
  "withdrawn",
  "expired lease",
  "added task",
  "rewritten grant",
  "unrelated state",
  "changed service",
  "new policy revision",
  "revoked grant",
  "removed frontend access",
  "disappeared secret",
  "lost approval",
]) {
  test(`rechecks the whole published environment after the last frontend exchange on ${failure}`, async () => {
    const mock = initialServiceSandbox({ recordCalls: false });
    const suite = setup();
    const run = mock.forPr(suite, 1);
    const sendFrontend = async (url: string, init: RequestInit) => {
      const response = await run.options.sendFrontend(url, init);
      if (run.probes.length !== 2) return response;
      const topic = previewQueueTopics[0];
      const key = queueName(run.desired, topic);
      const queues = mock.sandbox.queues;
      const policy = queues.queuePolicies.get(key);
      if (failure === "failed proof") return Response.json({});
      if (failure === "withdrawn")
        suite.world.prs.get(1).body = "## E2E flows\n- none\n";
      if (failure === "expired lease") run.lease.acquired = false;
      if (failure === "added task") queues.tasks.set(key, { tasks: [{}] });
      if (failure === "rewritten grant") {
        const name = `${run.prefix}${publishers[0]?.logicalId}.json`;
        const original = mock.storage.objects.get(name);
        mock.storage.put(name, original.text);
      }
      if (failure === "unrelated state")
        mock.storage.put(`${run.prefix}Extra.json`, "{}");
      if (failure === "changed service") mock.running.clear();
      if (failure === "new policy revision") policy.etag = "AQU=";
      if (failure === "revoked grant") policy.bindings = [];
      if (failure === "removed frontend access")
        queues.invokerPolicies.get(
          run.desired.resources.service_accounts["frontend-invoker"]
        ).bindings = [];
      if (failure === "disappeared secret") mock.sandbox.secrets.clear();
      if (failure === "lost approval") suite.approvals.length = 0;
      return response;
    };
    expect(
      await createRequestedPublishingPreview({ ...run.options, sendFrontend })
    ).toEqual(failure === "withdrawn" ? stale : refused);
    expect(run.probes).toHaveLength(2);
    expect(granted(mock)).toHaveLength(publishers.length);
    expect(mock.writes).toHaveLength(ids.length);
  });
}

test("one same-head deployment can finish when the other's first grant loses its reply", async () => {
  const suite = setup();
  const mock = initialServiceSandbox({ recordCalls: false });
  const first = mock.forPr(suite, 1, undefined, (call: Call) => {
    if (isGrant(call)) throw new Error("Uncertain write");
  });
  const second = mock.forPr(suite, 2);
  expect(
    await Promise.all(
      [first, second].map((run) =>
        createRequestedPublishingPreview(run.options)
      )
    )
  ).toEqual([refused, publishing(2)]);
  expect(granted(mock).filter((call: Call) => call.number === 1)).toHaveLength(
    1
  );
  expect(granted(mock).filter((call: Call) => call.number === 2)).toHaveLength(
    publishers.length
  );
  expect(first.probes).toHaveLength(1);
  expect(second.probes).toHaveLength(2);
  const database = {
    ...databaseFor(2, second.desired.environment_id),
    version: "1",
  };
  expect(
    (await inspectRequestedPreview({ ...second.options, database })).state
  ).toBe("observed");
  expect(
    (await inspectRequestedPreview({ ...first.options, database })).state
  ).toBe("refused");
}, 30_000);

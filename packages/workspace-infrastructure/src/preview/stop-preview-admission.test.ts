import { expect, jest, test } from "bun:test";
import {
  previewAccountLogicalIds,
  previewFrontendGrantLogicalId,
  previewQueueTopics,
  previewServiceInvokerLogicalIds,
  previewServiceLogicalIds,
} from "@deskohub/workspace-cloud-run/preview-environment";
import { previewAction } from "./preview-environment.test-utils";

const { initialServiceSandbox } = await import(
  new URL("./initial-service-deploy.test-utils.mjs", import.meta.url).href
);
const { closingOptions, publishForDrain } = await import(
  new URL("./preview-shutdown.test-utils.mjs", import.meta.url).href
);
const { withdrawPreviewFrontend, closePreviewApi } = await import(
  new URL("./stop-preview-admission.mjs", import.meta.url).href
);
const { retirePreviewQueue } = await import(
  new URL("./retire-preview-queue.mjs", import.meta.url).href
);
const { setup } = await previewAction("provider-inventory.test-utils");
const { inspectPreviewDrain } = await previewAction("closure-controller");
const { queueName } = await previewAction("queue.test-utils");
const frontendAccount = previewAccountLogicalIds["frontend-invoker"];
const frontendRows = [
  frontendAccount,
  ...Object.values(previewServiceInvokerLogicalIds),
];
const apiRows = [frontendAccount, previewServiceLogicalIds.api];
const stages = [
  {
    id: previewFrontendGrantLogicalId,
    parents: frontendRows,
    operation: withdrawPreviewFrontend,
    result: "frontend-withdrawn",
    grant: "frontend",
  },
  {
    id: previewServiceInvokerLogicalIds.api,
    parents: apiRows,
    operation: closePreviewApi,
    result: "api-closed",
    grant: "api",
  },
] as const;
type Call = { url: URL; method: string; body?: string };
type Row = { generation: string; text: string };
const mutation = (call: Call) => call.url.pathname.endsWith(":setIamPolicy");
const exactChange = (
  before: Map<string, Row>,
  after: Map<string, Row>,
  prefix: string,
  removed: string,
  affected: readonly string[]
) => {
  const key = (id: string) => prefix + id + ".json";
  expect(after.size).toBe(before.size - 1);
  expect(before.has(key(removed))).toBe(true);
  expect(after.has(key(removed))).toBe(false);
  const changed = new Set(affected.map(key));
  for (const [path, previous] of before) {
    if (path === key(removed)) continue;
    const now = after.get(path);
    if (!now) throw new Error("Missing retained row");
    if (!changed.has(path)) {
      expect(now).toEqual(previous);
      continue;
    }
    expect(now.generation).not.toBe(previous.generation);
    const original = JSON.parse(previous.text);
    expect(original.downstream).toContain(removed);
    original.downstream = original.downstream
      .filter((id: string) => id !== removed)
      .sort();
    const current = JSON.parse(now.text);
    current.downstream.sort();
    expect(current).toEqual(original);
  }
};
test("stop only this PR's frontend and API while scheduled tasks still need both workers and their publishers", async () => {
  const mock = initialServiceSandbox();
  const suite = setup();
  const run = mock.forPr(suite, 1);
  const sibling = mock.forPr(suite, 2);
  await Promise.all([publishForDrain(run), publishForDrain(sibling)]);
  const options = closingOptions(run);
  const {
    project,
    region,
    services,
    service_accounts: accounts,
  } = run.desired.resources;
  const apiName = `projects/${project}/locations/${region}/services/${services.api}`;
  const frontendName = `projects/${project}/serviceAccounts/${accounts["frontend-invoker"]}`;
  const frontend = mock.sandbox.queues.invokerPolicies.get(
    accounts["frontend-invoker"]
  );
  const api = mock.running.get(apiName).policy;
  const workers = [...mock.running].filter(([name]) => name !== apiName);
  const original = structuredClone(workers);
  const tasks = mock.sandbox.queues.tasks;
  const queue = queueName(run.desired, previewQueueTopics[0]);
  const policies = structuredClone(mock.sandbox.queues.queuePolicies);
  const before = mock.writes.length;
  expect((await retirePreviewQueue(options)).state).toBe("unknown");
  expect((await closePreviewApi(options)).state).toBe("unknown");
  expect(mock.writes).toHaveLength(before);
  tasks.set(queue, { tasks: [{}] });
  const approved: string[] = [];
  for (const step of stages) {
    const beforeRows = new Map<string, Row>(mock.storage.objects);
    const grant = step.grant === "frontend" ? frontend : api;
    const etag = grant.etag;
    expect(grant.bindings).toHaveLength(1);
    const start = mock.writes.length;
    const checkpoints = approved.length;
    const response = await step.operation({
      ...options,
      authorizeShutdown: async (target: {
        action: string;
        environment_id: string;
        head_sha: string;
        deployment_id: string;
      }) => {
        expect(target.environment_id).toBe(run.desired.environment_id);
        expect(target.head_sha).toBe(run.desired.version.head_sha);
        expect(target.deployment_id).toBe(
          suite.world.deployments.values().next().value.id
        );
        expect(Object.isFrozen(target)).toBe(true);
        approved.push(target.action);
        return target.action === step.grant;
      },
    });
    expect(response).toEqual({ state: step.result });
    expect(approved.length - checkpoints).toBeGreaterThanOrEqual(3);
    const mutations: Call[] = mock.writes.slice(start);
    expect(mutations).toHaveLength(1);
    const [change] = mutations;
    if (!change) throw new Error("missing revocation");
    const resource =
      step.grant === "frontend"
        ? "https://iam.googleapis.com/v1/" + frontendName
        : "https://run.googleapis.com/v2/" + apiName;
    expect(change.url.href).toBe(resource + ":setIamPolicy");
    expect(JSON.parse(change.body ?? "")).toEqual({
      policy: { version: 1, etag, bindings: [] },
    });
    expect(grant.bindings).toEqual([]);
    expect(grant.etag).not.toBe(etag);
    expect(api.bindings).toHaveLength(step.grant === "frontend" ? 1 : 0);
    exactChange(
      beforeRows,
      mock.storage.objects,
      run.prefix,
      step.id,
      step.parents
    );
    expect((await step.operation(options)).state).toBe("unknown");
    expect(mock.writes).toHaveLength(start + 1);
  }
  expect(await inspectPreviewDrain(options)).toMatchObject({
    state: "wait",
    reason: "queue-draining",
  });
  expect(await retirePreviewQueue(options)).toMatchObject({
    state: "wait",
    reason: "queue-draining",
  });
  expect(mock.sandbox.queues.queuePolicies).toEqual(policies);
  expect(workers).toEqual(original);
  expect(tasks.has(queue)).toBe(true);
  expect(mock.writes).toHaveLength(before + 2);
  tasks.delete(queue);
  expect(
    (
      await retirePreviewQueue({
        ...options,
        verifyPublishersStopped: async () => false,
      })
    ).state
  ).toBe("unknown");
  expect(mock.writes).toHaveLength(before + 2);
  expect((await retirePreviewQueue(options)).state).toBe("enqueue-revoked");
}, 30000);

for (const step of stages) {
  test(step.grant +
    " withdrawal must have explicit authority and an intact stage before any write", async () => {
    const mock = initialServiceSandbox();
    const suite = setup();
    const run = mock.forPr(suite, 1);
    await publishForDrain(run);
    const options = closingOptions(run);
    if (step.grant === "api")
      expect(await withdrawPreviewFrontend(options)).toEqual({
        state: "frontend-withdrawn",
      });
    const from = mock.calls.length;
    const start = mock.writes.length;
    for (const authorizeShutdown of [
      undefined,
      true,
      async () => false,
      async () => "ok",
      async () => {
        throw new Error("private");
      },
    ]) {
      const result = await step.operation({ ...options, authorizeShutdown });
      expect(result.state).toBe("unknown");
      expect(JSON.stringify(result)).not.toContain("private");
    }
    const key = run.prefix + step.id + ".json";
    const value = mock.storage.objects.get(key);
    const row = JSON.parse(value.text);
    for (const change of [
      { adoptionBlocked: false },
      { removalPolicy: "retain" },
      { status: "deleting" },
    ]) {
      mock.storage.put(key, JSON.stringify({ ...row, ...change }));
      expect((await step.operation(options)).state).toBe("unknown");
    }
    expect(mock.writes).toHaveLength(start);
    expect(
      mock.calls
        .slice(from)
        .some(
          (call: Call) =>
            call.url.hostname === "storage.googleapis.com" &&
            call.method !== "GET"
        )
    ).toBe(false);
  }, 20000);
  test(step.grant +
    " admission stops when a stage reply takes just under its limit", async () => {
    const mock = initialServiceSandbox();
    const suite = setup();
    let draining = false;
    let replies = 0;
    const run = mock.forPr(suite, 1, undefined, (call: Call) => {
      if (
        draining &&
        call.url.hostname === "storage.googleapis.com" &&
        call.method === "POST" &&
        call.url.searchParams.get("name") === run.prefix + step.id + ".json"
      ) {
        jest.advanceTimersByTime(14_999);
        replies += 1;
      }
    });
    await publishForDrain(run);
    const options = closingOptions(run);
    if (step.grant === "api")
      expect(await withdrawPreviewFrontend(options)).toEqual({
        state: "frontend-withdrawn",
      });
    const start = mock.writes.length;
    draining = true;
    expect(await step.operation(options)).toEqual({ state: step.result });
    expect(replies).toBeGreaterThan(0);
    expect(mock.writes).toHaveLength(start + 1);
  }, 20000);
  for (const fault of [
    "revoked",
    "lease",
    "conflict",
    "lost reply",
    "changed head",
    "late drift",
    "slow reply",
  ]) {
    test(step.grant +
      " admission cannot mask, retry or repair " +
      fault, async () => {
      const mock = initialServiceSandbox();
      const suite = setup();
      let draining = false;
      let blocked = false;
      let trigger = false;
      const run = mock.forPr(
        suite,
        1,
        (call: Call) => {
          if (!draining) return;
          if (mutation(call) && fault === "conflict") {
            trigger = true;
            return new Response(null, { status: 409 });
          }
        },
        (call: Call) => {
          if (!draining) return;
          if (mutation(call) && fault === "lost reply") {
            trigger = true;
            throw new Error("private provider reply");
          }
          if (call.url.hostname !== "storage.googleapis.com") return;
          if (
            call.method === "POST" &&
            call.url.searchParams.get("name") === run.prefix + step.id + ".json"
          ) {
            if (fault === "revoked") {
              trigger = true;
              blocked = true;
            }
            // A stage request may take 15 seconds, reply included.
            if (fault === "slow reply") {
              jest.advanceTimersByTime(15_000);
              trigger = true;
            }
            if (fault === "lease") {
              trigger = true;
              run.lease.acquired = false;
            }
            if (fault === "changed head") {
              trigger = true;
              suite.world.prs.get(1).head.sha = "f".repeat(40);
            }
          }
          if (
            fault === "late drift" &&
            call.method === "DELETE" &&
            call.url.pathname.includes("__lease__")
          ) {
            trigger = true;
            mock.sandbox.queues.queuePolicies.get(
              queueName(run.desired, previewQueueTopics[0])
            ).etag = "BQY=";
          }
        }
      );
      await publishForDrain(run);
      const options = {
        ...closingOptions(run),
        authorizeShutdown: async () => !blocked,
      };
      if (step.grant === "api")
        expect(await withdrawPreviewFrontend(options)).toEqual({
          state: "frontend-withdrawn",
        });
      const start = mock.writes.length;
      draining = true;
      const result = await step.operation(options);
      expect(trigger).toBe(true);
      expect(result.state).toBe("unknown");
      expect(JSON.stringify(result)).not.toContain("private");
      const expected = ["lost reply", "late drift", "conflict"].includes(fault)
        ? 1
        : 0;
      expect(mock.writes).toHaveLength(start + expected);
      expect((await step.operation(options)).state).toBe("unknown");
      expect(mock.writes).toHaveLength(start + expected);
    }, 20000);
  }
}

test("late work with a retired managed branch raises an alert even when the policy reply is lost", async () => {
  const mock = initialServiceSandbox();
  const suite = setup();
  let active = false;
  let gone = false;
  const run = mock.forPr(suite, 1, undefined, (call: Call) => {
    if (!active || !mutation(call)) return;
    gone = true;
    mock.sandbox.queues.tasks.set(
      queueName(run.desired, previewQueueTopics[0]),
      { tasks: [{}] }
    );
    throw new Error("ambiguous response");
  });
  await publishForDrain(run);
  const options = closingOptions(run);
  const from = mock.writes.length;
  active = true;
  const result = await withdrawPreviewFrontend({
    ...options,
    request: (input: string, init: RequestInit) => {
      const url = new URL(input);
      if (gone && url.hostname === "console.neon.tech") {
        if (url.pathname.endsWith("/branches"))
          return Response.json({ branches: [], pagination: {} });
        return Response.json(
          { code: "BRANCH_NOT_FOUND", message: "branch not found" },
          { status: 404 }
        );
      }
      return options.request(input, init);
    },
  });
  expect(gone).toBe(true);
  expect(result).toEqual({
    state: "alert",
    reason: "database-retired-with-work",
  });
  expect(mock.writes).toHaveLength(from + 1);
}, 15000);

test("two simultaneous requests to withdraw one frontend cannot perform a second write", async () => {
  const mock = initialServiceSandbox();
  const suite = setup();
  const run = mock.forPr(suite, 1);
  await publishForDrain(run);
  const from = mock.writes.length;
  const options = closingOptions(run);
  const answers = await Promise.all([
    withdrawPreviewFrontend(options),
    withdrawPreviewFrontend(options),
  ]);
  expect(answers.map((answer) => answer.state).sort()).toEqual([
    "frontend-withdrawn",
    "unknown",
  ]);
  expect(mock.writes).toHaveLength(from + 1);
  expect(
    mock.storage.objects.has(
      run.prefix + previewFrontendGrantLogicalId + ".json"
    )
  ).toBe(false);
  expect(
    mock.storage.objects.has(
      run.prefix + previewServiceInvokerLogicalIds.api + ".json"
    )
  ).toBe(true);
}, 15000);

test("a quiet sample cannot skip API withdrawal, even if the operator reports publishers stopped", async () => {
  const mock = initialServiceSandbox();
  const suite = setup();
  const run = mock.forPr(suite, 1);
  await publishForDrain(run);
  const options = closingOptions(run);
  expect(await withdrawPreviewFrontend(options)).toEqual({
    state: "frontend-withdrawn",
  });
  const from = mock.calls.length;
  const count = mock.writes.length;
  expect(
    (
      await retirePreviewQueue({
        ...options,
        admission: "api-closed",
        action: "queue",
      })
    ).state
  ).toBe("unknown");
  const closed = await closePreviewApi({
    ...options,
    authorizeShutdown: async () => false,
  });
  expect(closed.state).toBe("unknown");
  expect(
    mock.calls
      .slice(from)
      .every(
        (call: Call) =>
          call.url.hostname !== "storage.googleapis.com" ||
          call.method === "GET"
      )
  ).toBe(true);
  expect(mock.writes).toHaveLength(count);
}, 15000);

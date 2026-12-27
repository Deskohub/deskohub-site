import { expect, test } from "bun:test";
import { testEmailAddress } from "@deskohub/test-email";
import {
  previewFoundationLogicalIds,
  previewQueueTopics,
} from "@deskohub/workspace-cloud-run/preview-environment";
import { previewAction } from "./preview-environment.test-utils";

const { createRequestedFoundation } = await import(
  new URL("./create-requested-foundation.mjs", import.meta.url).href
);
const { foundationProvider } = await import(
  new URL("./foundation-deploy.test-utils.mjs", import.meta.url).href
);
const { concurrentPreviews, setup, sha } = await previewAction(
  "provider-inventory.test-utils"
);
const { setupResponse } = await previewAction("sandbox-setup.test-utils");

const created = (pr: number) => ({
  state: "foundation-created",
  pr_number: pr,
  head_sha: sha("a"),
});
const refused = { state: "refused", reason: "foundation-unconfirmed" };
const storageHost = "storage.googleapis.com";
const iamHost = "iam.googleapis.com";
interface Call {
  url: URL;
  method: string;
  number: number;
  body?: string;
}
interface Run {
  lease: { acquired: boolean };
}
const grant = (call: Call) => call.url.pathname.endsWith(":setIamPolicy");
const account = (call: Call) =>
  call.method === "POST" && call.url.pathname.endsWith("/serviceAccounts");
const secret = (call: Call) =>
  call.method === "POST" && call.url.pathname.endsWith("/secrets");
const queue = (call: Call) =>
  call.method === "POST" && call.url.pathname.endsWith("/queues");
const isLeaseRelease = (call: Call) =>
  call.method === "DELETE" && call.url.hostname === storageHost;
const lost = () => {
  throw new Error("synthetic private provider detail");
};

test("concurrent same-head PRs create only their own draining foundations and both stages match actual Alchemy state", async () => {
  const mock = foundationProvider();
  const suite = setup();
  const runs = [mock.forPr(suite, 1), mock.forPr(suite, 2)];
  const deploy = () =>
    Promise.all(runs.map((run) => createRequestedFoundation(run.options)));
  expect(await deploy()).toEqual([created(1), created(2)]);
  for (const run of runs) {
    const number = Number(run.desired.resources.pr_number);
    const rows = [...mock.storage.objects.keys()].filter((name: string) =>
      name.startsWith(run.prefix)
    );
    expect(rows.sort()).toEqual(
      previewFoundationLogicalIds.map((id) => `${run.prefix + id}.json`).sort()
    );
    for (const key of rows) {
      const { text } = mock.storage.objects.get(key);
      const row = JSON.parse(text);
      expect(row.status).toBe("created");
      expect(key).toBe(`${run.prefix + row.logicalId}.json`);
      expect(text).not.toContain(run.options.sandboxAccessToken);
      expect(text).not.toContain(`${runs[2 - number].desired.environment_id}-`);
    }
    const writes = mock.writes.filter((call: Call) => call.number === number);
    expect(writes).toHaveLength(previewFoundationLogicalIds.length);
    expect(writes.filter(account)).toHaveLength(5);
    expect(
      writes
        .filter(secret)
        .map((call: Call) => call.url.searchParams.get("secretId"))
        .sort()
    ).toEqual(
      ["database", "settings"].map(
        (purpose) => `${run.desired.environment_id}-${purpose}`
      )
    );
    expect(writes.filter(queue)).toHaveLength(previewQueueTopics.length);
    expect(writes.filter(grant)).toHaveLength(7);
    for (const call of writes) {
      expect(call.method).toBe("POST");
      expect(call.url.href + call.body).toContain(
        `${run.desired.environment_id}-`
      );
      expect(call.body).not.toMatch(
        /roles\/cloudtasks.enqueuer|roles\/iam.workloadIdentityUser|:access/
      );
    }
    const calls = mock.calls.filter((call: Call) => call.number === number);
    const release = calls.findIndex(isLeaseRelease);
    expect(release).toBeGreaterThan(calls.lastIndexOf(writes.at(-1)));
    const after = calls.slice(release + 1);
    expect(
      after.filter((call: Call) => call.url.pathname.endsWith("/versions"))
    ).toHaveLength(4);
    expect(
      after.filter((call: Call) => call.url.pathname.endsWith("/tasks"))
    ).toHaveLength(previewQueueTopics.length * 2);
  }
  expect(
    mock.calls.some((call: Call) => call.url.pathname.endsWith(":access"))
  ).toBe(false);
  expect(suite.writes).toEqual([]);
  const mutations = mock.storage.calls.filter(
    (call: Call) => call.method !== "GET"
  ).length;
  for (const response of await deploy()) expect(response.state).toBe("refused");
  expect(
    mock.storage.calls.filter((call: Call) => call.method !== "GET")
  ).toHaveLength(mutations);
  expect(mock.writes).toHaveLength(previewFoundationLogicalIds.length * 2);
});

test("neither an update nor a matching serving preview can enter first creation", async () => {
  const { suite, runs } = concurrentPreviews(undefined, true, [
    sha("a"),
    sha("a"),
  ]);
  const writes: string[] = [];
  const results = [];
  for (const { options } of runs) {
    const request = (input: string, init: RequestInit = {}) => {
      const url = new URL(input);
      const method = init.method ?? "GET";
      const policyRead =
        method === "POST" && url.pathname.endsWith(":getIamPolicy");
      const identityRead =
        method === "POST" &&
        url.href === "https://api.vercel.com/v2/oauth/access_token";
      if (method !== "GET" && !policyRead && !identityRead) {
        writes.push(`${method} ${url.pathname}`);
      }
      return setupResponse(url, method) ?? options.request(input, init);
    };
    results.push(await createRequestedFoundation({ ...options, request }));
  }
  expect(results).toEqual([
    { state: "refused", reason: "initial-provision-required" },
    { state: "refused", reason: "provision-not-required" },
  ]);
  expect(writes).toEqual([]);
  expect(suite.writes).toEqual([]);
});

test("two controllers racing for the same PR cannot both apply", async () => {
  const mock = foundationProvider();
  const { options } = mock.forPr(setup(), 1);
  const responses = await Promise.all([
    createRequestedFoundation(options),
    createRequestedFoundation(options),
  ]);
  expect(responses.map((r) => r.state).sort()).toEqual([
    "foundation-created",
    "refused",
  ]);
  expect(mock.writes).toHaveLength(previewFoundationLogicalIds.length);
});

for (const fault of [
  "none",
  "approval",
  "head",
  "lease",
  "bucket",
  "grant",
  "residue",
]) {
  test(`decline ${fault} before any state or provider writes`, async () => {
    const mock = foundationProvider();
    const suite = setup();
    const run = mock.forPr(suite, 1, (call: Call) => {
      if (fault === "bucket" && call.url.pathname.endsWith("/iam"))
        return new Response(null, { status: 403 });
    });
    const pr = suite.world.prs.get(1);
    if (fault === "none") {
      pr.body = "## E2E flows\n- none\n";
      pr.labels = [];
    }
    if (fault === "head") pr.head.sha = sha("b");
    if (fault === "approval") suite.approvals.length = 0;
    if (fault === "lease") run.lease.acquired = false;
    if (fault === "grant")
      suite.projectPolicy.bindings = [
        {
          role: "roles/cloudtasks.enqueuer",
          members: [`group:${testEmailAddress("queue")}`],
        },
      ];
    if (fault === "residue")
      mock.storage.put(`${run.prefix}unexpected.json`, "{}");
    const result = await createRequestedFoundation(run.options);
    expect(result.state).toBe(fault === "none" ? "skipped" : "refused");
    if (fault === "none") expect(mock.calls).toHaveLength(0);
    expect(mock.writes).toEqual([]);
    expect(
      mock.storage.calls.every((call: Call) => call.method === "GET")
    ).toBe(true);
  });
}

for (const [kind, matches] of [
  ["account", account],
  ["secret", secret],
  ["queue", queue],
  ["grant", grant],
] as const) {
  for (const outcome of ["conflict", "lost reply"]) {
    test(`${kind} creation with a ${outcome} stops the provider without adoption, cleanup or a second write`, async () => {
      const mock = foundationProvider();
      let target: Call | undefined;
      const interfere = (call: Call) => {
        if (target || !matches(call)) return;
        target = call;
        if (outcome === "conflict")
          return Response.json(
            { error: { code: 409, status: "ALREADY_EXISTS" } },
            { status: 409 }
          );
        return lost();
      };
      const run = mock.forPr(
        setup(),
        1,
        outcome === "conflict" ? interfere : undefined,
        outcome === "lost reply" ? interfere : undefined
      );
      expect(await createRequestedFoundation(run.options)).toEqual(refused);
      expect(target).toBeDefined();
      const writes = mock.writes.length;
      expect(
        mock.writes.filter(
          (call: Call) =>
            call.url.href === target?.url.href && call.body === target?.body
        )
      ).toHaveLength(1);
      expect((await createRequestedFoundation(run.options)).state).toBe(
        "refused"
      );
      expect(mock.writes).toHaveLength(writes);
      expect(mock.writes.every((call: Call) => call.method === "POST")).toBe(
        true
      );
    });
  }
}

test("checks live demand again between the authority decision and the next grant", async () => {
  const mock = foundationProvider();
  const suite = setup();
  const run = mock.forPr(suite, 1);
  let demandReads = 0;
  const result = await createRequestedFoundation({
    ...run.options,
    readPr: (number: string) => {
      const current = structuredClone(run.options.readPr(number));
      if (mock.writes.some(grant) && ++demandReads === 2) {
        // readStable has both matching PR observations for the controller.
        // Withdraw demand before the operator authorizes the next grant.
        suite.world.prs.get(1).labels = [];
        suite.world.prs.get(1).body = "## E2E flows\n- none\n";
      }
      return current;
    },
  });
  expect(demandReads).toBeGreaterThan(2);
  expect(result).toEqual(refused);
  expect(mock.writes.filter(grant)).toHaveLength(1);
});

for (const fault of [
  "lease",
  "approval",
  "flows",
  "setup",
  "state",
  "policy",
  "readback",
]) {
  test(`a change to ${fault} in the middle of granting stops later grants`, async () => {
    const mock = foundationProvider();
    const suite = setup();
    let changed = false;
    const run = mock.forPr(
      suite,
      1,
      (call: Call) => {
        if (changed && fault === "setup" && call.url.pathname.endsWith("/iam"))
          return new Response(null, { status: 403 });
        if (
          changed &&
          fault === "readback" &&
          call.url.pathname.endsWith(":getIamPolicy")
        )
          return Response.json({ etag: "AgME" });
      },
      (call: Call, current: Run) => {
        if (changed || !grant(call)) return;
        changed = true;
        if (fault === "lease") current.lease.acquired = false;
        if (fault === "approval") suite.approvals.length = 0;
        if (fault === "flows")
          suite.world.prs.get(1).body = "## E2E flows\n- payments\n";
        if (fault === "state")
          mock.storage.put(`${run.prefix}__lease__.json`, "{}");
        if (fault === "policy")
          suite.projectPolicy.bindings = [
            {
              role: "roles/cloudtasks.enqueuer",
              members: [`group:${testEmailAddress("tasks")}`],
            },
          ];
      }
    );
    expect(await createRequestedFoundation(run.options)).toEqual(refused);
    expect(changed).toBe(true);
    expect(mock.writes.filter(grant)).toHaveLength(1);
    if (fault === "state")
      expect(mock.storage.objects.get(`${run.prefix}__lease__.json`).text).toBe(
        "{}"
      );
  });
}

for (const fault of [
  "tasks",
  "secret",
  "grant",
  "queue",
  "controller",
  "foreign row",
  "demand",
]) {
  test(`require clean evidence after releasing the lease despite changed ${fault}`, async () => {
    const mock = foundationProvider();
    const suite = setup();
    let released = false;
    const run = mock.forPr(suite, 1, (call: Call) => {
      if (isLeaseRelease(call)) {
        released = true;
        if (fault === "foreign row")
          mock.storage.put(`${run.prefix}Unexpected.json`, "{}");
        if (fault === "demand")
          suite.world.prs.get(1).body = "## E2E flows\n- payments\n";
        if (fault === "controller") suite.approvals.length = 0;
      }
      if (!released) return;
      if (fault === "tasks" && call.url.pathname.endsWith("/tasks"))
        return Response.json({ tasks: [{}] });
      if (fault === "secret" && call.url.pathname.endsWith("/versions"))
        return Response.json({ versions: [{ name: "new-version" }] });
      if (
        fault === "grant" &&
        call.url.hostname === iamHost &&
        decodeURIComponent(call.url.pathname).endsWith(
          `${run.desired.resources.service_accounts["tasks-invoker"]}:getIamPolicy`
        )
      )
        return Response.json({ etag: "AgME" });
      if (
        fault === "queue" &&
        call.url.hostname === "cloudtasks.googleapis.com" &&
        call.url.pathname.endsWith(":getIamPolicy")
      )
        return Response.json({
          etag: "BwU=",
          bindings: [
            { role: "roles/cloudtasks.enqueuer", members: ["allUsers"] },
          ],
        });
    });
    const outcome = await createRequestedFoundation(run.options);
    expect(released).toBe(true);
    expect(outcome).toEqual(
      fault === "demand"
        ? { state: "refused", reason: "request-stale-after-create" }
        : refused
    );
    expect(mock.writes).toHaveLength(previewFoundationLogicalIds.length);
    expect((await createRequestedFoundation(run.options)).state).toBe(
      "refused"
    );
    expect(mock.writes).toHaveLength(previewFoundationLogicalIds.length);
  });
}

test("refuse foundation creation on missing/duplicate provenance tokens, closure history, mid-apply drift or readback drift", async () => {
  const softDeleted = (name: string) =>
    Response.json({
      items: [
        {
          bucket: "deskohub-workspace-sandbox-preview-environments-state",
          name,
          generation: "919",
        },
      ],
    });

  for (const kind of [
    "missing-request-token",
    "missing-receipt-token",
    "duplicate-tokens",
    "soft-deleted-confirmation",
    "soft-deleted-drain-confirmation",
    "mid-apply-drift",
    "readback-drift",
  ]) {
    const mock = foundationProvider();
    const suite = setup();
    let drift = false;
    const run = mock.forPr(suite, 1, (call: Call) => {
      if (kind === "mid-apply-drift" && grant(call)) drift = true;
      if (kind === "readback-drift" && isLeaseRelease(call)) drift = true;
    });
    const baseRequest = run.options.request;
    const options = {
      ...run.options,
      ...(kind === "missing-request-token" && {
        deploymentRequestToken: undefined,
      }),
      ...(kind === "missing-receipt-token" && {
        receiptAccessToken: undefined,
      }),
      ...(kind === "duplicate-tokens" && {
        receiptAccessToken: run.options.sandboxAccessToken,
      }),
      request: async (input: string, init: RequestInit) => {
        const url = new URL(input);
        const prefix = url.searchParams.get("prefix") ?? "";
        if (
          url.host === "storage.googleapis.com" &&
          url.searchParams.get("softDeleted") === "true" &&
          ((kind === "soft-deleted-confirmation" &&
            prefix.startsWith("preview-deployment-confirmations/v1/")) ||
            ((kind === "soft-deleted-drain-confirmation" || drift) &&
              prefix.startsWith("preview-drain-confirmations/v1/")))
        ) {
          return softDeleted(prefix);
        }
        return baseRequest(input, init);
      },
    };
    const result = await createRequestedFoundation(options);
    expect(result.state).toBe("refused");
    if (kind === "mid-apply-drift") {
      expect(mock.writes.filter(grant)).toHaveLength(1);
    } else if (kind === "readback-drift") {
      expect(result).toEqual(refused);
    } else {
      expect(mock.writes).toEqual([]);
      expect(
        mock.storage.calls.every((call: Call) => call.method === "GET")
      ).toBe(true);
    }
    expect(suite.writes).toEqual([]);
  }
});

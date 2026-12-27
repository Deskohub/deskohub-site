import { expect, test } from "bun:test";
import {
  previewFoundationLogicalIds,
  previewInitialServiceLogicalIds,
  previewPublishingGrants,
  previewQueueTopics,
  previewServiceLogicalIds,
} from "@deskohub/workspace-cloud-run/preview-environment";
import { previewProbePath } from "@deskohub/workspace-cloud-run/preview-generation";
import * as Effect from "effect/Effect";
import * as Redacted from "effect/Redacted";
import { previewAction } from "./preview-environment.test-utils";
import { previewStack } from "./preview-environment-deploy";
import { previewInitialServicesTarget } from "./preview-environment-target";
import { runPreviewDeploy } from "./preview-first-deploy";
import { createPreviewFoundation } from "./preview-foundation-creation";
import { createInitialPreviewServices } from "./preview-initial-service-creation";
import { createInitialPublishers } from "./preview-publishing-creation";
import { previewPublishingProvider } from "./preview-publishing-provider";
import { makePreviewPublishingState } from "./preview-publishing-state";
import { applyPreviewServices } from "./preview-service-deploy";

const { createRequestedInitialServices, createRequestedFoundationAndDatabase } =
  await import(
    new URL("./create-requested-foundation.mjs", import.meta.url).href
  );
const { initialServiceSandbox } = await import(
  new URL("./initial-service-deploy.test-utils.mjs", import.meta.url).href
);
const { setup, sha, host } = await previewAction(
  "provider-inventory.test-utils"
);
const { requestedPreview } = await import(
  new URL("./requested-preview.mjs", import.meta.url).href
);
const { inspectRequestedPreview } = await import(
  new URL("./inspect-requested-preview.mjs", import.meta.url).href
);

const ids = [
  ...previewFoundationLogicalIds,
  ...previewInitialServiceLogicalIds,
];
const created = (pr: number) => ({
  state: "services-created",
  pr_number: pr,
  head_sha: sha("a"),
});
const refused = { state: "refused", reason: "services-unconfirmed" };
interface Call {
  url: URL;
  method: string;
  number: number;
  body?: string;
}
const runHost = "run.googleapis.com";
const iamHost = "iam.googleapis.com";
const service = (call: Call) =>
  call.url.hostname === runHost &&
  call.url.pathname.endsWith("/services") &&
  call.method === "POST";
const policy = (call: Call) =>
  call.url.hostname === runHost && call.url.pathname.endsWith(":setIamPolicy");
const frontend = (call: Call) =>
  call.url.hostname === iamHost &&
  call.url.pathname.includes("-front-inv@") &&
  call.url.pathname.endsWith(":setIamPolicy");
const release = (call: Call) =>
  call.url.hostname === "storage.googleapis.com" && call.method === "DELETE";
const runtime = (call: Call) =>
  call.url.hostname === iamHost &&
  call.url.pathname.includes("/projects/-/serviceAccounts/");
const serviceRead = (call: Call) =>
  call.url.hostname === runHost &&
  call.method === "GET" &&
  /\/services\/[a-z\d-]+$/.test(call.url.pathname);

test("a label and selected flows at the same head create separate services and grant each matching deployment access last", async () => {
  const mock = initialServiceSandbox({ recordCalls: false });
  const suite = setup();
  // Keep the interleaving around each probe without holding on to every
  // request made while provisioning both foundations.
  const events: { call: Call; position: number }[] = [];
  const observe = (call: Call) => {
    if (runtime(call) || release(call) || serviceRead(call) || frontend(call)) {
      events.push({ call, position: mock.callCount() });
    }
  };
  const runs = [mock.forPr(suite, 1, observe), mock.forPr(suite, 2, observe)];
  // One preview comes from its label alone, the other from selected flows.
  const labelled = suite.world.prs.get(1);
  labelled.body = "## E2E flows\n- none\n";
  labelled.labels = [{ name: "workspace-preview" }];
  const deploy = () =>
    Promise.all(runs.map((run) => createRequestedInitialServices(run.options)));
  expect(await deploy()).toEqual([created(1), created(2)]);
  const previously = mock.writes.length;
  for (const run of runs) {
    const number = Number(run.desired.resources.pr_number);
    const sibling = runs[2 - number].desired.environment_id;
    const prefix = run.prefix;
    const rows = [...mock.storage.objects.keys()].filter((name: string) =>
      name.startsWith(prefix)
    );
    expect(rows.sort()).toEqual(ids.map((id) => `${prefix + id}.json`).sort());
    for (const key of rows) {
      const { text } = mock.storage.objects.get(key);
      const row = JSON.parse(text);
      expect(row.status).toBe("created");
      expect(key).toBe(`${prefix + row.logicalId}.json`);
      expect(text).not.toContain(`${sibling}-`);
      expect(text).not.toContain(run.options.sandboxAccessToken);
      expect(text).not.toMatch(
        /postgres(ql)?:|fixture-[12]|pooler|cloudtasks\.enqueuer|dataCrc32c/
      );
    }
    const writes = mock.writes.filter((call: Call) => call.number === number);
    expect(writes).toHaveLength(ids.length);
    expect(writes.filter(service)).toHaveLength(3);
    expect(writes.filter(policy)).toHaveLength(3);
    expect(writes.filter(frontend)).toEqual([writes.at(-1)]);
    expect(writes.at(-1).body).toContain(
      `/subject/${suite.approvals[number - 1].vercel_deployment_id}`
    );
    for (const write of writes) {
      expect(write.method).toBe("POST");
      expect(write.body).not.toMatch(
        /cloudtasks\.enqueuer|allUsers|allAuthenticatedUsers|:access/
      );
      expect(write.url.href + write.body).not.toContain(`${sibling}-`);
    }
    const calls = events.filter(({ call }) => call.number === number);
    expect(calls.filter(({ call }) => runtime(call))).toHaveLength(3);
    const releases = calls.filter(({ call }) => release(call));
    expect(releases).toHaveLength(2);
    const grant = calls.find(({ call }) => call === writes.at(-1));
    expect(grant).toBeDefined();
    const lastRelease = releases.at(-1);
    if (!lastRelease || !grant)
      throw new Error("Missing frontend grant or lease release");
    expect(lastRelease.position).toBeGreaterThan(grant.position);
    expect(run.probes).toHaveLength(1);
    const [probe] = run.probes;
    expect(probe).toEqual({
      url: `https://${host(number, sha("a"))}${previewProbePath}`,
      method: "GET",
      headers: ["accept"],
      observedAt: expect.any(Number),
    });
    const readbacks = calls.filter(
      ({ call, position }) =>
        serviceRead(call) && position > lastRelease.position
    );
    expect(lastRelease.position).toBeLessThan(probe.observedAt);
    expect(
      readbacks.filter(({ position }) => position <= probe.observedAt)
    ).toHaveLength(3);
    expect(
      readbacks.filter(({ position }) => position > probe.observedAt)
    ).toHaveLength(3);
    expect(run.db.events.filter((event: string) => event === "write")).toEqual([
      "write",
    ]);
    expect((await inspectRequestedPreview(run.options)).state).toBe("refused");
  }
  expect((await deploy()).map((outcome) => outcome.state)).toEqual([
    "refused",
    "refused",
  ]);
  expect(mock.writes).toHaveLength(previously);
}, 30_000);

test("a database-only request never starts the service apply, even when passed a service option", async () => {
  const mock = initialServiceSandbox({ recordCalls: false });
  const run = mock.forPr(setup(), 1);
  expect(
    (
      await createRequestedFoundationAndDatabase({
        ...run.options,
        services: true,
      })
    ).state
  ).toBe("database-initialized");
  expect(mock.running.size).toBe(0);
  expect(run.probes).toBeEmpty();
  expect(mock.writes.filter(frontend)).toBeEmpty();
});

for (const fault of [
  "runtime",
  "account",
  "lease",
  "approval",
  "version",
  "tasks",
  "queue",
  "secret",
  "state",
  "flows",
  "changed project policy",
]) {
  test(`before service creation recheck the original ${fault}`, async () => {
    const mock = initialServiceSandbox({ recordCalls: false });
    const suite = setup();
    let changed = false;
    const run = mock.forPr(suite, 1, (call: Call) => {
      if (runtime(call) && !changed) {
        changed = true;
        const email = run.desired.resources.service_accounts.api;
        const live = mock.resources.get(
          `projects/deskohub-workspace-sandbox/serviceAccounts/${email}`
        );
        if (fault === "runtime")
          return Response.json({ ...live, uniqueId: "295553761421186908107" });
        if (fault === "account")
          mock.sandbox.queues.invokerPolicies.get(email).etag = "CAk=";
        if (fault === "lease") run.lease.acquired = false;
        if (fault === "approval") suite.approvals.length = 0;
        if (fault === "state")
          mock.storage.put(`${run.prefix}Unrelated.json`, "{}");
        if (fault === "flows")
          suite.world.prs.get(1).body = "## E2E flows\n- payments\n";
        if (fault === "secret")
          mock.sandbox.secrets.values().next().value.secret.live.etag =
            '"moved"';
        if (fault === "changed project policy")
          suite.projectPolicy.bindings = [
            { role: "roles/cloudtasks.enqueuer", members: ["allUsers"] },
          ];
      }
      if (!changed) return;
      if (fault === "tasks" && call.url.pathname.endsWith("/tasks"))
        return Response.json({ tasks: [{}] });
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
    const dispatch = run.options.request;
    const result = await createRequestedInitialServices({
      ...run.options,
      request: (input: string, init: RequestInit) =>
        changed && fault === "version" && input.endsWith("/versions/1")
          ? Response.json({})
          : dispatch(input, init),
    });
    expect(changed).toBe(true);
    expect(result.state).toBe("refused");
    expect(mock.writes.filter(service)).toBeEmpty();
    expect(mock.writes.filter(frontend)).toBeEmpty();
  });
}

for (const fault of [
  "conflict",
  "lost-create",
  "operation",
  "readback",
  "grant",
  "lost-grant",
  "lost-frontend",
]) {
  test("no adoption, further mutations or recovery after a " +
    fault, async () => {
    const mock = initialServiceSandbox({ recordCalls: false });
    let attempted = 0;
    let inspecting = false;
    const failure = (call: Call) => {
      if (fault === "conflict" || fault === "lost-create") return service(call);
      if (fault === "lost-frontend") return frontend(call);
      if (fault === "operation")
        return call.url.pathname.includes("/operations/");
      if (fault === "readback")
        return (
          serviceRead(call) && mock.running.has(call.url.pathname.slice(4))
        );
      return policy(call);
    };
    const run = mock.forPr(
      setup(),
      1,
      (call: Call) => {
        if (inspecting || fault.startsWith("lost-") || !failure(call)) return;
        attempted++;
        return Response.json(
          { error: { code: 409, status: "ALREADY_EXISTS" } },
          { status: 409 }
        );
      },
      (call: Call) => {
        if (fault.startsWith("lost-") && failure(call)) {
          attempted++;
          throw new Error("synthetic private provider detail");
        }
      }
    );
    expect(await createRequestedInitialServices(run.options)).toEqual(refused);
    expect(attempted).toBe(1);
    inspecting = true;
    const seen = mock.writes.length;
    expect(mock.writes.filter(frontend)).toHaveLength(
      fault === "lost-frontend" ? 1 : 0
    );
    expect(mock.writes.every((call: Call) => call.method === "POST")).toBe(
      true
    );
    expect((await createRequestedInitialServices(run.options)).state).toBe(
      "refused"
    );
    expect(mock.writes).toHaveLength(seen);
    expect(attempted).toBe(1);
  }, 15_000);
}

for (const fault of [
  "uid",
  "route",
  "revision",
  "unexpected service",
  "extra invoker",
  "policy etag",
  "branch",
  "authorization",
  "pending task",
  "lease generation",
]) {
  test(
    "frontend access stays closed on " +
      fault +
      " drift after the last invoker",
    async () => {
      const mock = initialServiceSandbox({ recordCalls: false });
      const suite = setup();
      let changed = false;
      const run = mock.forPr(suite, 1, (call: Call) => {
        if (!changed) {
          if (
            !call.url.pathname.endsWith("/services/-/revisions") ||
            mock.writes.filter(policy).length !== 3
          )
            return;
          changed = true;
          const live = mock.running.values().next().value;
          if (fault === "uid")
            live.service.uid = "abcdefab-0123-4f34-8899-abcdefabcdef";
          if (fault === "route")
            live.service.trafficStatuses[0].uri = "https://elsewhere.invalid";
          if (fault === "revision") live.revision.conditions = [];
          if (fault === "unexpected service") {
            const another = structuredClone(live);
            another.service.name += "-leftover";
            mock.running.set(another.service.name, another);
          }
          if (fault === "extra invoker")
            live.policy.bindings.push({
              role: "roles/run.viewer",
              members: [live.policy.bindings[0].members[0]],
            });
          if (fault === "policy etag") live.policy.etag = "Bgc=";
          if (fault === "branch") suite.world.endpoints.delete("br-pr-1");
          if (fault === "authorization") suite.approvals.length = 0;
          if (fault === "lease generation")
            mock.storage.put(`${run.prefix}__lease__.json`, "{}");
        }
        if (
          changed &&
          fault === "pending task" &&
          call.url.pathname.endsWith("/tasks")
        )
          return Response.json({ tasks: [{}] });
      });
      expect(await createRequestedInitialServices(run.options)).toEqual(
        refused
      );
      expect(changed).toBe(true);
      expect(mock.writes.filter(policy)).toHaveLength(3);
      expect(mock.writes.filter(frontend)).toBeEmpty();
    }
  );
}

for (const fault of [
  "service row",
  "frontend",
  "queue",
  "account",
  "grant",
  "secret",
  "extra row",
  "approval",
  "stale demand",
]) {
  test(
    "after the service lease is released a changed " +
      fault +
      " prevents confirmation",
    async () => {
      const mock = initialServiceSandbox({ recordCalls: false });
      const suite = setup();
      let changed = false;
      const run = mock.forPr(suite, 1, (call: Call) => {
        if (!changed && release(call) && mock.writes.some(frontend)) {
          changed = true;
          if (fault === "service row") {
            const key = `${run.prefix + previewServiceLogicalIds.api}.json`;
            mock.storage.put(key, mock.storage.objects.get(key).text);
          }
          if (fault === "frontend")
            mock.sandbox.queues.invokerPolicies.get(
              run.desired.resources.service_accounts["frontend-invoker"]
            ).etag = "BAg=";
          if (fault === "queue")
            mock.sandbox.queues.queuePolicies.values().next().value.etag =
              "Bwg=";
          if (fault === "account")
            mock.sandbox.queues.invokerPolicies.get(
              run.desired.resources.service_accounts.worker
            ).etag = "Bwg=";
          if (fault === "grant")
            mock.running.values().next().value.policy.etag = "Bwg=";
          if (fault === "secret")
            mock.sandbox.secrets.values().next().value.accessPolicy.etag =
              "Bwg=";
          if (fault === "extra row")
            mock.storage.put(`${run.prefix}Unexpected.json`, "{}");
          if (fault === "approval") suite.approvals.length = 0;
          if (fault === "stale demand")
            suite.world.prs.get(1).body = "## E2E flows\n- payments\n";
        }
      });
      const result = await createRequestedInitialServices(run.options);
      expect(changed).toBe(true);
      expect(result).toEqual(
        fault === "stale demand"
          ? { state: "refused", reason: "request-stale-after-create" }
          : refused
      );
      expect(run.probes).toBeEmpty();
      expect(mock.writes.filter(frontend)).toHaveLength(1);
      expect(mock.writes).toHaveLength(ids.length);
      expect((await createRequestedInitialServices(run.options)).state).toBe(
        "refused"
      );
      expect(mock.writes).toHaveLength(ids.length);
    }
  );
}

test("no service deployment starts without a protected frontend transport", async () => {
  const mock = initialServiceSandbox();
  const run = mock.forPr(setup(), 1);
  expect(
    await createRequestedInitialServices({
      ...run.options,
      sendFrontend: undefined,
    })
  ).toEqual({ state: "refused", reason: "probe-unconfigured" });
  expect(mock.writes).toBeEmpty();
  expect(mock.calls).toBeEmpty();
  expect(run.db.events).toBeEmpty();
});

test("a missing frontend transport cannot turn an unrequested PR into a failing preview", async () => {
  const mock = initialServiceSandbox();
  const suite = setup();
  const run = mock.forPr(suite, 1);
  suite.world.prs.get(1).body = "## E2E flows\n- none\n";
  expect(
    await createRequestedInitialServices({
      ...run.options,
      sendFrontend: undefined,
    })
  ).toEqual({ state: "skipped", reason: "no-demand" });
  expect(mock.calls).toBeEmpty();
});

for (const drift of [
  "transport",
  "approval",
  "request",
  "frontend grant",
  "service row",
  "queue publisher",
  "database version",
  "service UID",
  "provider origin",
]) {
  test(`refuse service confirmation when the frontend check encounters a problem with ${drift}`, async () => {
    const mock = initialServiceSandbox({ recordCalls: false });
    const suite = setup();
    let changed = false;
    const run = mock.forPr(suite, 1, (call: Call) => {
      if (!changed) return;
      if (
        drift === "queue publisher" &&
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
    const sendFrontend = async (url: string, init: RequestInit) => {
      const proof = await run.options.sendFrontend(url, init);
      expect(proof.status).toBe(200);
      changed = true;
      if (drift === "transport") throw new Error("synthetic transport failure");
      if (drift === "approval") suite.approvals.length = 0;
      if (drift === "request")
        suite.world.prs.get(1).body = "## E2E flows\n- none\n";
      if (drift === "frontend grant")
        mock.sandbox.queues.invokerPolicies.get(
          run.desired.resources.service_accounts["frontend-invoker"]
        ).etag = "BAg=";
      if (drift === "service row") {
        const key = `${run.prefix + previewServiceLogicalIds.api}.json`;
        mock.storage.put(key, mock.storage.objects.get(key).text);
      }
      if (drift === "service UID")
        mock.running.values().next().value.service.uid = "replaced";
      if (drift === "provider origin")
        suite.world.deployments.get(
          suite.approvals[0].vercel_deployment_id
        ).url = "workspace-changed.vercel.app";
      return proof;
    };
    const request = (url: string, init: RequestInit) =>
      drift === "database version" && changed && url.endsWith("/versions/1")
        ? Response.json({})
        : run.options.request(url, init);
    const deployment = () =>
      createRequestedInitialServices({ ...run.options, request, sendFrontend });
    expect(await deployment()).toEqual(
      drift === "request"
        ? { state: "refused", reason: "request-stale-after-create" }
        : refused
    );
    expect(changed).toBe(true);
    expect(run.probes).toHaveLength(1);
    expect(mock.writes).toHaveLength(ids.length);
    expect((await deployment()).state).not.toBe("services-created");
    expect(run.probes).toHaveLength(1);
    expect(mock.writes).toHaveLength(ids.length);
  });
}

test("the approved deployment is private to the controller, and the original transport is captured before preparation", async () => {
  const mock = initialServiceSandbox({ recordCalls: false });
  const run = mock.forPr(setup(), 1);
  const input = {
    ...run.options,
    deploymentOrigin: `https://${host(2, sha("a"))}`,
  };
  let called = false;
  const result = createRequestedInitialServices(input);
  input.sendFrontend = () => {
    called = true;
    throw new Error("replacement transport");
  };
  expect(await result).toEqual(created(1));
  expect(called).toBe(false);
  expect(run.probes.map(({ url }: { url: string }) => url)).toEqual([
    `https://${host(1, sha("a"))}${previewProbePath}`,
  ]);
});

test("a successful proof returned from a same-head sibling can't confirm either rollout", async () => {
  const mock = initialServiceSandbox({ recordCalls: false });
  const suite = setup();
  const runs = [mock.forPr(suite, 1), mock.forPr(suite, 2)];
  const ready = runs.map(() => Promise.withResolvers<Response>());
  const results = await Promise.all(
    runs.map((run, index) =>
      createRequestedInitialServices({
        ...run.options,
        sendFrontend: async (url: string, init: RequestInit) => {
          const response = await run.options.sendFrontend(url, init);
          ready[index]?.resolve(response);
          return ready[1 - index]?.promise;
        },
      })
    )
  );
  expect(results).toEqual([refused, refused]);
  for (const [index, run] of runs.entries()) {
    expect(run.probes).toHaveLength(1);
    expect((await ready[index]?.promise)?.status).toBe(200);
  }
  expect(mock.writes).toHaveLength(ids.length * 2);
}, 30_000);

// Keep the deploy receipt in the test so we can exercise the same one-shot
// continuation as the controller without exposing the receipt to callers.
async function appliedServices() {
  const mock = initialServiceSandbox();
  const run = mock.forPr(setup(), 1);
  const { controller, scope } = await requestedPreview(run.options);
  const prepared = await controller.prepareProvision(
    await controller.planRollout()
  );
  const foundation = await controller.beginFoundation(prepared);
  const transport = {
    accessToken: Redacted.make<string>(scope.accessToken),
    request: scope.request,
  };
  const receipt = await createPreviewFoundation({
    ...transport,
    prNumber: 1,
    authorize: foundation.beforeWrite,
  });
  if (!receipt) throw new Error("Missing foundation receipt");
  const pin = await foundation.prepareFoundationSecrets(receipt);
  const stage = await pin.beginServices();
  const deployed = await createInitialPreviewServices({
    ...transport,
    prepared,
    receipt,
    database: pin.database,
    authorize: stage.beforeWrite,
  });
  if (!deployed) throw new Error("Missing service receipt");
  return {
    stage,
    result: structuredClone(deployed),
    mock,
    deploy: { ...transport, prepared, database: pin.database },
  };
}

test("the service receipt and its final probe comparison are each consumed before awaiting", async () => {
  const { stage, result, mock } = await appliedServices();
  const preparing = stage.prepareProbe(result);
  expect(await stage.prepareProbe(result)).toBeUndefined();
  const probe = await preparing;
  expect(probe.deploymentOrigin).toBe(`https://${host(1, sha("a"))}`);
  const checking = probe.recheck();
  expect(await probe.beginPublishing()).toBeUndefined();
  expect(await probe.recheck()).toBe(false);
  expect(await checking).toBe(true);
  expect(await probe.recheck()).toBe(false);
  expect(mock.writes).toHaveLength(ids.length);
});

for (const phase of ["preparation", "recheck"]) {
  test(`a changed receipt cannot confirm services during probe ${phase}`, async () => {
    const { stage, result } = await appliedServices();
    const waiting = stage.prepareProbe(result);
    const probe = phase === "recheck" ? await waiting : undefined;
    const comparison = probe?.recheck();
    Reflect.set(result.generations, previewServiceLogicalIds.api, "9");
    if (phase === "preparation") expect(await waiting).toBeUndefined();
    else {
      expect(await comparison).toBe(false);
      expect(await probe.recheck()).toBe(false);
    }
    expect(await stage.prepareProbe(result)).toBeUndefined();
  });
}

async function publishersReady() {
  const { stage, result, mock, deploy } = await appliedServices();
  const probe = await stage.prepareProbe(result);
  const beginning = probe.beginPublishing();
  expect(await probe.beginPublishing()).toBeUndefined();
  expect(await probe.recheck()).toBe(false);
  const publishers = await beginning;
  expect(publishers.generations).toEqual(result.generations);
  expect(Object.isFrozen(publishers.generations)).toBe(true);
  expect(Object.isFrozen(publishers.queuePolicies)).toBe(true);
  const progress = Object.fromEntries(
    previewQueueTopics.map((topic) => [
      topic,
      { etag: publishers.queuePolicies[topic], enqueuers: [] },
    ])
  );
  return { publishers, result, mock, deploy, progress };
}

test("a publishing plan without proof of empty policies releases its lease before applying anything", async () => {
  const { publishers, mock, deploy } = await publishersReady();
  const { accessToken, request, prepared, database } = deploy;
  const scope = { prNumber: 1, accessToken, request };
  const writes = mock.writes.length;
  const stored = structuredClone(mock.storage.objects);
  const position = mock.storage.calls.length;
  let planned = false;
  let permitted = false;
  const answer = await runPreviewDeploy(
    Effect.gen(function* () {
      const { bindings } = yield* previewInitialServicesTarget(
        prepared,
        database
      );
      const state = yield* makePreviewPublishingState({
        ...scope,
        generations: publishers.generations,
      });
      const provider = previewPublishingProvider({
        ...scope,
        queuePolicies: publishers.queuePolicies,
        authorize: async () => {
          permitted = true;
          return true;
        },
      });
      if (!provider) return;
      return yield* applyPreviewServices({
        stack: previewStack(scope.prNumber),
        bindings,
        mode: "publishing",
        state,
        accessToken,
        fetch: provider.fetch,
        planned: () => {
          planned = provider.planned();
          return false;
        },
      });
    })
  );
  expect(planned).toBe(true);
  expect(answer).toBe(false);
  expect(permitted).toBe(false);
  expect(mock.writes).toHaveLength(writes);
  const changes = mock.storage.calls
    .slice(position)
    .filter(({ method }: { method: string }) => method !== "GET")
    .map(({ method, url }: { method: string; url: URL }) => [
      method,
      (url.searchParams.get("name") ?? decodeURIComponent(url.pathname))
        .split("/")
        .at(-1),
    ]);
  expect(changes).toEqual([
    ["POST", "__lease__.json"],
    ["DELETE", "__lease__.json"],
  ]);
  expect(mock.storage.objects).toEqual(stored);
});

for (const why of [
  "concurrent checks",
  "incomplete deploy",
  "early confirmation",
  "wrong ID",
  "foreign policy",
  "moved receipt",
  "changed observation",
  "repeat",
]) {
  test(`one authorization sequence closes on ${why}`, async () => {
    const { publishers, result, mock, progress } = await publishersReady();
    const [first, second] = previewPublishingGrants;
    if (!first || !second) throw new Error("Missing canonical grants");
    const approve = () => publishers.beforeWrite(first.logicalId, progress);
    if (why === "wrong ID")
      expect(
        await publishers.beforeWrite(previewServiceLogicalIds.api, progress)
      ).toBe(false);
    if (why === "incomplete deploy")
      expect(await publishers.prepareProbe({})).toBeUndefined();
    if (why === "foreign policy") {
      const other = structuredClone(progress);
      Reflect.set(other, first.topic, {
        ...other[first.topic],
        enqueuers: [first.account],
      });
      expect(await publishers.beforeWrite(first.logicalId, other)).toBe(false);
    }
    if (why === "moved receipt")
      Reflect.set(result.generations, previewServiceLogicalIds.api, "1");
    if (why === "repeat") expect(await approve()).toBe(true);
    if (
      [
        "concurrent checks",
        "early confirmation",
        "changed observation",
      ].includes(why)
    ) {
      const pending = approve();
      if (why === "concurrent checks")
        expect(await publishers.beforeWrite(second.logicalId, progress)).toBe(
          false
        );
      if (why === "early confirmation")
        expect(await publishers.prepareProbe({})).toBeUndefined();
      if (why === "changed observation")
        Reflect.set(progress, first.topic, {
          ...progress[first.topic],
          etag: "BgY=",
        });
      expect(await pending).toBe(false);
    }
    expect(await approve()).toBe(false);
    expect(await publishers.prepareProbe({})).toBeUndefined();
    expect(mock.writes).toHaveLength(ids.length);
  });
}

for (const when of ["none", "preparing", "verifying", "after services"]) {
  test(`consume the publication receipt through the second probe with drift at ${when}`, async () => {
    const { publishers, result, deploy } = await publishersReady();
    const receipt = await createInitialPublishers({
      ...deploy,
      generations: publishers.generations,
      queuePolicies: publishers.queuePolicies,
      authorize: publishers.beforeWrite,
    });
    if (!receipt) throw new Error("Expected the queue publishing receipt");
    const copy = structuredClone(receipt);
    const preparing = publishers.prepareProbe(copy);
    if (when === "preparing")
      Reflect.set(copy.generations, previewServiceLogicalIds.api, "9");
    expect(await publishers.prepareProbe(receipt)).toBeUndefined();
    const probe = await preparing;
    if (when === "preparing") {
      expect(probe).toBeUndefined();
      return;
    }
    expect(probe.deploymentOrigin).toBe(`https://${host(1, sha("a"))}`);
    const checking = probe.recheck();
    if (when === "verifying")
      Reflect.set(copy.queuePolicies, "workspace-paid-fulfillment", "AgY=");
    if (when === "after services")
      Reflect.set(result.generations, previewServiceLogicalIds.api, "17");
    expect(await probe.recheck()).toBe(false);
    expect(await checking).toBe(when === "none");
    expect(await probe.recheck()).toBe(false);
  });
}

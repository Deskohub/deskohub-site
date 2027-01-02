import { expect, test } from "bun:test";
import {
  previewDeliverySteps,
  previewQueueTopics,
  previewSandboxProjectNumber,
  previewServiceGrantProps,
  previewServiceInvokerLogicalIds,
} from "@deskohub/workspace-cloud-run/preview-environment";

const { installedDatabaseValue, installedSettingsValue } = await import(
  new URL(
    "../../../../.github/actions/workspace-backend-preview/initial-database.test-utils.mjs",
    import.meta.url
  ).href
);
const { deliveryFixture } = await import(
  new URL("./delivery-progress.test-utils.mjs", import.meta.url).href
);
const { retireNextPreviewDelivery } = await import(
  new URL("./retire-preview-delivery.mjs", import.meta.url).href
);

test("only the next verified retirement may run and each completion binds the new settled stage", async () => {
  const {
    options,
    object,
    progress,
    writes,
    approvals,
    pair,
    journals,
    current,
    mock,
  } = await deliveryFixture();
  const { service_accounts: accounts } = current.desired.resources;
  const prefix = `projects/${previewSandboxProjectNumber}/secrets/${current.desired.environment_id}-`;
  const database = mock.sandbox.secrets.get(`${prefix}database`);
  const originalDatabase = installedDatabaseValue(database, accounts.api);
  expect(Boolean(originalDatabase)).toBe(true);
  expect(
    installedDatabaseValue(database, accounts.worker) === originalDatabase
  ).toBe(true);
  const databaseGrant = structuredClone(database.accessPolicy);
  const settings = mock.sandbox.secrets.get(prefix + "settings");
  const original = installedSettingsValue(settings, accounts.api);
  expect(Boolean(original)).toBe(true);
  expect(installedSettingsValue(settings, accounts.worker) === original).toBe(
    true
  );
  expect(originalDatabase === original).toBe(false);
  expect(installedDatabaseValue(settings, accounts.api) === undefined).toBe(
    true
  );
  expect(installedSettingsValue(database, accounts.api) === undefined).toBe(
    true
  );
  // A grant alone cannot keep an invalid version readable or authorize a
  // retirement. Restore the original version before advancing the journal.
  const uploadsBefore = journals.uploads().length;
  for (const [secret, read] of [
    [database, installedDatabaseValue],
    [settings, installedSettingsValue],
  ] as const) {
    const versions = secret.versions.versions;
    const version = versions[0];
    for (const drift of [
      { clientSpecifiedPayloadChecksum: false },
      { replicationStatus: { automatic: {} } },
    ]) {
      versions[0] = { ...version, ...drift };
      try {
        expect(read(secret, accounts.worker) === undefined).toBe(true);
        expect(read(secret, accounts.api) === undefined).toBe(true);
        expect(await retireNextPreviewDelivery(options)).toEqual(unverified);
        expect(journals.uploads()).toHaveLength(uploadsBefore);
        expect(writes).toHaveLength(0);
        expect(approvals).toHaveLength(0);
      } finally {
        versions[0] = version;
      }
    }
  }
  const grant = structuredClone(settings.accessPolicy);
  const requireStableSettings = async () => {
    const uploads = journals.uploads().length;
    const mutations = writes.length;
    const decisions = approvals.length;
    for (const resource of [
      settings.accessPolicy,
      settings.versions.versions[0],
    ]) {
      const etag = resource.etag;
      resource.etag =
        resource === settings.accessPolicy ? "Bgc=" : '"replacement"';
      try {
        expect(await retireNextPreviewDelivery(options)).toEqual({
          state: "unknown",
          reason: "delivery-unverified",
        });
        expect(journals.uploads()).toHaveLength(uploads);
        expect(writes).toHaveLength(mutations);
        expect(approvals).toHaveLength(decisions);
      } finally {
        resource.etag = etag;
      }
    }
  };
  let previous = progress.previous;
  for (const [index, step] of previewDeliverySteps.entries()) {
    const start = approvals.length;
    expect(await retireNextPreviewDelivery(options), step.id).toEqual({
      state: "delivery-retired",
      step: step.id,
    });
    expect(writes).toHaveLength(index + 1);
    if (step.id === "database-access") {
      expect(writes.at(-1)).toEndWith("-database:setIamPolicy");
      expect(database.accessPolicy.bindings).toEqual([]);
      expect(database.accessPolicy.etag).not.toBe(databaseGrant.etag);
      expect(installedDatabaseValue(database, accounts.api) === undefined).toBe(
        true
      );
      expect(
        installedDatabaseValue(database, accounts.worker) === undefined
      ).toBe(true);
      expect(installedSettingsValue(settings, accounts.api) === original).toBe(
        true
      );
      expect(
        installedSettingsValue(settings, accounts.worker) === original
      ).toBe(true);
    } else if (step.id === "database-secret") {
      expect(mock.sandbox.secrets.has(prefix + "database")).toBe(false);
      // A stale local reference cannot recover bytes after deletion.
      database.accessPolicy = databaseGrant;
      expect(installedDatabaseValue(database, accounts.api) === undefined).toBe(
        true
      );
      expect(
        installedDatabaseValue(database, accounts.worker) === undefined
      ).toBe(true);
      expect(mock.sandbox.secrets.get(prefix + "settings") === settings).toBe(
        true
      );
      expect(installedSettingsValue(settings, accounts.api) === original).toBe(
        true
      );
      expect(
        installedSettingsValue(settings, accounts.worker) === original
      ).toBe(true);
      expect(settings.accessPolicy).toEqual(grant);
      expect(writes.at(-1)).toEndWith("-database");
      await requireStableSettings();
    } else if (step.id === "settings-access") {
      expect(writes.at(-1)).toEndWith("-settings:setIamPolicy");
      expect(settings.accessPolicy.bindings).toEqual([]);
      expect(settings.accessPolicy.etag).not.toBe(grant.etag);
      expect(installedSettingsValue(settings, accounts.api) === undefined).toBe(
        true
      );
      expect(
        installedSettingsValue(settings, accounts.worker) === undefined
      ).toBe(true);
      await requireStableSettings();
    } else if (step.id === "settings-secret") {
      expect(writes.at(-1)).toEndWith("-settings");
      expect(mock.sandbox.secrets.has(prefix + "settings")).toBe(false);
      // A stale local reference cannot recover bytes after deletion.
      settings.accessPolicy = grant;
      expect(installedSettingsValue(settings, accounts.api) === undefined).toBe(
        true
      );
    }
    expect(approvals.length - start).toBeGreaterThanOrEqual(3);
    for (const p of approvals.slice(start)) {
      expect(p.step).toBe(step.id);
      expect(p.environment_id).toBe(current.desired.environment_id);
    }
    for (const { logicalId } of step.rows)
      expect(object(logicalId)).toBeUndefined();
    const intent = pair(step.id, "intent").live;
    const completion = pair(step.id, "completion").live;
    const before = JSON.parse(new TextDecoder().decode(intent.bytes));
    const after = JSON.parse(new TextDecoder().decode(completion.bytes));
    expect(before.previous_generation).toBe(previous.generation);
    expect(before.before_digest).toBe(previous.digest);
    expect(before.step_id).toBe(step.id);
    expect(after.before_digest).toBe(before.before_digest);
    expect(after.intent_generation).toBe(intent.generation);
    expect(after.after_digest).not.toBe(before.before_digest);
    previous = {
      generation: completion.generation,
      digest: after.after_digest,
    };
    expect(object("__lease__")).toBeUndefined();
  }
  expect(await retireNextPreviewDelivery(options)).toEqual({
    state: "delivery-removed",
  });
  expect(writes).toHaveLength(previewDeliverySteps.length);
  expect(journals.uploads()).toHaveLength(
    previewQueueTopics.length + 2 * previewDeliverySteps.length
  );
}, 120000);

test("a missing or uncertain authorization can never authorize a policy change or a marker", async () => {
  const { actions, options, writes, object, journals } = await deliveryFixture(
    undefined,
    1,
    false
  );
  const id = previewServiceInvokerLogicalIds["tasks-worker"];
  const before = structuredClone(object(id));
  for (const field of [
    "authorizeRetirement",
    "retirementAccessToken",
    "journalAccessToken",
    "receiptAccessToken",
    "verifyPublishersStopped",
  ]) {
    expect(
      (await retireNextPreviewDelivery({ ...options, [field]: undefined }))
        .state
    ).toBe("unknown");
  }
  for (const retirementAccessToken of [
    options.journalAccessToken,
    options.receiptAccessToken,
    options.sandboxAccessToken,
    options.approvalAccessToken,
  ]) {
    const used: string[] = [];
    const request = async (target: string, init: RequestInit) => {
      const url = new URL(target);
      if (decodeURIComponent(url.href).includes("preview-retirements/"))
        used.push(init.method ?? "GET");
      return options.request(target, init);
    };
    expect(
      (
        await retireNextPreviewDelivery({
          ...options,
          retirementAccessToken,
          request,
        })
      ).state
    ).toBe("unknown");
    expect(used).toEqual([]);
  }
  for (const answer of [1, false, "true", {}, null, undefined]) {
    actions.approve = () => answer;
    expect((await retireNextPreviewDelivery(options)).state).toBe("unknown");
  }
  expect(object(id)).toEqual(before);
  expect(writes).toEqual([]);
  expect(journals.uploads()).toHaveLength(previewQueueTopics.length);
}, 60000);

const member = previewServiceInvokerLogicalIds["tasks-worker"];
const otherMember = previewServiceInvokerLogicalIds["scheduler-worker"];
const first = "tasks-worker-invoker";
const second = "scheduler-worker-invoker";
const unverified = { state: "unknown", reason: "delivery-unverified" };

for (const fault of [
  "permission",
  "publisher",
  "reopened",
  "marker",
  "stage",
  "policy",
  "intent-lost",
  "provider-failed",
  "completion-denied",
  "late-lease",
] as const) {
  test(`an interrupted retirement refuses further writes on ${fault}`, async () => {
    const {
      options,
      object,
      current,
      pair,
      actions,
      mock,
      owned,
      writes,
      journals,
    } = await deliveryFixture();
    const other = structuredClone(object(otherMember));
    const one = pair(first, "intent");
    const completion = pair(first, "completion");
    const original = structuredClone(object(member));
    const lease = current.run.prefix + "__lease__.json";
    const worker = previewServiceGrantProps(
      current.desired.resources,
      "tasks-worker"
    ).name;
    expect(owned.has(worker)).toBe(true);
    let marked = false;
    actions.approve = () => {
      if (object(member) === undefined) return fault !== "completion-denied";
      const pending = JSON.parse(object(member).text).status === "deleting";
      if (pending) marked = true;
      return fault !== "permission" || !pending;
    };
    actions.persisted = (_url: URL, init: RequestInit) => {
      if (init.method !== "POST") return;
      if (!one.live || completion.live) return;
      expect(marked).toBe(true);
      expect(object(member).generation).not.toBe(original.generation);
      if (fault === "publisher") current.capture.stopped = false;
      if (fault === "reopened") current.pr.state = "open";
      if (fault === "marker") object(member).generation = "778899";
      if (fault === "stage")
        object("PreviewEnvironmentAccountApi").generation = "778899";
      if (fault === "policy") owned.get(worker).policy.etag = "Bgc=";
      if (fault === "intent-lost") throw new Error("Uncertain reply");
      if (fault === "late-lease") mock.storage.objects.delete(lease);
    };
    actions.before = () =>
      fault === "provider-failed"
        ? Response.json({ error: "private" }, { status: 409 })
        : undefined;
    const result = await retireNextPreviewDelivery(options);
    expect(result).toEqual(unverified);
    expect(marked).toBe(true);
    const writesExpected = ["provider-failed", "completion-denied"].includes(
      fault
    )
      ? 1
      : 0;
    expect(writes).toHaveLength(writesExpected);
    expect(Boolean(one.live)).toBe(fault !== "permission");
    expect(completion.live).toBeUndefined();
    expect(object(otherMember)).toEqual(other);
    if (fault === "completion-denied") expect(object(member)).toBeUndefined();
    else expect(JSON.parse(object(member).text).status).toBe("deleting");
    current.capture.stopped = true;
    current.pr.state = "closed";
    const before = journals.uploads().length;
    expect((await retireNextPreviewDelivery(options)).state).toBe("unknown");
    expect(journals.uploads()).toHaveLength(before);
    expect(writes).toHaveLength(writesExpected);
    expect(object(otherMember)).toEqual(other);
  }, 60000);
}

test("a lost completion answer stops the original call and the next call independently verifies the finished pair", async () => {
  const { options, actions, pair, object, writes } = await deliveryFixture();
  const completed = pair(first, "completion");
  actions.persisted = (_url: URL, init: RequestInit) => {
    if (init.method === "POST" && completed.live)
      throw new Error("Uncertain completion");
  };
  expect(await retireNextPreviewDelivery(options)).toEqual(unverified);
  expect(object(member)).toBeUndefined();
  expect(completed.live).toBeDefined();
  expect(writes).toHaveLength(1);
  delete actions.persisted;
  const bytes = completed.live.bytes;
  const raw = JSON.parse(new TextDecoder().decode(bytes));
  for (const changed of [
    { after_digest: "a".repeat(64) },
    { intent_generation: "777" },
    { approval_digest: "c".repeat(64) },
  ]) {
    completed.live.bytes = new TextEncoder().encode(
      JSON.stringify({ ...raw, ...changed })
    );
    expect(await retireNextPreviewDelivery(options)).toEqual(unverified);
    expect(writes).toHaveLength(1);
  }
  completed.live.bytes = bytes;
  expect(await retireNextPreviewDelivery(options)).toEqual({
    state: "delivery-retired",
    step: second,
  });
  expect(writes).toHaveLength(2);
  expect(new Set(writes).size).toBe(2);
}, 60000);

test("a lost Cloud Run deletion leaves the journal and marker in place and never resends the deletion", async () => {
  const { current, options, actions, object, writes, pair } =
    await deliveryFixture();
  for (const id of [first, second]) {
    expect(await retireNextPreviewDelivery(options)).toEqual({
      state: "delivery-retired",
      step: id,
    });
  }
  const step = "tasks-worker-service";
  const id = "PreviewEnvironmentTasksWorker";
  const other = structuredClone(object("PreviewEnvironmentSchedulerWorker"));
  actions.removed = () => {
    throw new Error("Uncertain provider reply");
  };
  expect(await retireNextPreviewDelivery(options)).toEqual(unverified);
  expect(pair(step, "intent").live).toBeDefined();
  expect(pair(step, "completion").live).toBeUndefined();
  expect(JSON.parse(object(id).text).status).toBe("deleting");
  expect(writes).toHaveLength(3);
  expect((await retireNextPreviewDelivery(options)).state).toBe("unknown");
  expect(writes).toHaveLength(3);
  expect(object("PreviewEnvironmentSchedulerWorker")).toEqual(other);
  expect(current.capture.stopped).toBe(true);
}, 60000);

test("the publisher stop must still hold after the last provider read before service deletion", async () => {
  const { current, options, actions, object, writes, pair } =
    await deliveryFixture();
  for (const id of [first, second]) {
    expect(await retireNextPreviewDelivery(options)).toEqual({
      state: "delivery-retired",
      step: id,
    });
  }
  const intent = pair("tasks-worker-service", "intent");
  const original = structuredClone(writes);
  const worker = previewServiceGrantProps(
    current.desired.resources,
    "tasks-worker"
  ).name;
  let samples = 0;
  actions.during = (url: URL, init: RequestInit) => {
    if (
      intent.live &&
      init.method === "GET" &&
      url.pathname === `/v2/${worker}:getIamPolicy`
    ) {
      if (++samples === 2) current.capture.stopped = false;
    }
  };
  expect(await retireNextPreviewDelivery(options)).toEqual(unverified);
  expect(current.capture.stopped).toBe(false);
  expect(JSON.parse(object("PreviewEnvironmentTasksWorker").text).status).toBe(
    "deleting"
  );
  expect(writes).toEqual(original);
  current.capture.stopped = true;
  expect((await retireNextPreviewDelivery(options)).state).toBe("unknown");
  expect(writes).toEqual(original);
}, 60000);

test("revoking a worker grant still needs approval after the last review and marker reads", async () => {
  const { current, options, writes, pair, object } = await deliveryFixture();
  const id = previewServiceInvokerLogicalIds["tasks-worker"];
  const intent = pair(first, "intent");
  const marker = current.run.prefix + id + ".json";
  let withdrawn = false;
  const input = {
    ...options,
    authorizeRetirement: async () => !withdrawn,
    request: async (target: string, init: RequestInit) => {
      const url = new URL(target);
      if (
        intent.live &&
        url.searchParams.get("alt") === "media" &&
        decodeURIComponent(url.pathname).endsWith(marker)
      )
        withdrawn = true;
      return options.request(target, init);
    },
  };
  expect(await retireNextPreviewDelivery(input)).toEqual(unverified);
  expect(withdrawn).toBe(true);
  expect(writes).toEqual([]);
  expect(JSON.parse(object(id).text).status).toBe("deleting");
  expect(pair(first, "completion").live).toBeUndefined();
  expect(await retireNextPreviewDelivery(options)).toEqual(unverified);
  expect(writes).toEqual([]);
}, 60000);

for (const fault of ["lease", "branch", "completion"] as const) {
  test("keep the last delivery decision fresh on " + fault, async () => {
    const { options, object, current, pair, actions, mock, writes } =
      await deliveryFixture();
    const intent = pair(first, "intent");
    const completion = pair(first, "completion");
    const lease = current.run.prefix + "__lease__.json";
    const stopped = options.verifyPublishersStopped;
    const pending = () =>
      object(member) && JSON.parse(object(member).text).status === "deleting";
    let atMarker = 0;
    let atCompletion = 0;
    let revoked = false;
    actions.approve = () => {
      if (!object(member)) {
        atCompletion++;
        if (fault === "completion" && atCompletion === 2) {
          revoked = true;
          return false;
        }
      } else if (pending() && !intent.live) {
        atMarker++;
        if (fault === "branch") {
          current.capture.retired = false;
          revoked = true;
        }
      }
      return true;
    };
    options.verifyPublishersStopped = async () => {
      const result = await stopped();
      if (fault === "lease" && pending() && atMarker === 2 && !intent.live) {
        revoked = mock.storage.objects.delete(lease);
      }
      return result;
    };
    expect(await retireNextPreviewDelivery(options)).toEqual(unverified);
    expect(revoked).toBe(true);
    expect(completion.live).toBeUndefined();
    if (fault === "completion") {
      expect(atCompletion).toBe(2);
      expect(intent.live).toBeDefined();
      expect(object(member)).toBeUndefined();
      expect(writes).toHaveLength(1);
    } else {
      expect(intent.live).toBeUndefined();
      expect(pending()).toBe(true);
      expect(writes).toEqual([]);
    }
  }, 60000);
}

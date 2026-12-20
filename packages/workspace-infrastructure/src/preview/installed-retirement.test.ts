import { expect, test } from "bun:test";
import { previewDeliverySteps } from "@deskohub/workspace-cloud-run/preview-environment";

const { isPreviewMetadataRead } = await import(
  new URL("./installed-preview.test-utils.mjs", import.meta.url).href
);
const { installedRetirement } = await import(
  new URL("./installed-retirement.test-utils.mjs", import.meta.url).href
);
const { retireNextPreviewDelivery } = await import(
  new URL("./retire-preview-delivery.mjs", import.meta.url).href
);

type RetirementOptions = Awaited<
  ReturnType<typeof installedRetirement>
>["options"];
const expectStep = async (options: RetirementOptions, step: string) => {
  expect(await retireNextPreviewDelivery(options), step).toEqual({
    state: "delivery-retired",
    step,
  });
};

test("a closed installation releases the frontend, then services, then the record before the database", async () => {
  const { options, record, pair, progress } = await installedRetirement(false);
  const { runtime, identity } = record;
  const bytes = runtime.frontend();
  let previous = progress.previous;
  const advance = async (step: string) => {
    await expectStep(options, step);
    const intent = pair(step, "intent").live;
    const completion = pair(step, "completion").live;
    const before = JSON.parse(new TextDecoder().decode(intent.bytes));
    const after = JSON.parse(new TextDecoder().decode(completion.bytes));
    expect(before.previous_generation).toBe(previous.generation);
    expect(before.before_digest).toBe(previous.digest);
    expect(after.intent_generation).toBe(intent.generation);
    expect(after.after_digest).not.toBe(before.before_digest);
    previous = {
      generation: completion.generation,
      digest: after.after_digest,
    };
  };
  await advance("record-frontend");
  expect(() => runtime.frontend()).toThrow();
  for (const { id } of previewDeliverySteps) {
    if (id === "database-access") {
      expect(runtime.api(identity.version)).toEqual(bytes);
      await advance("record-services");
      expect(runtime.api(identity.version)).toBeUndefined();
      expect(record.version()?.name).toBe(identity.version);
      await advance("record-container");
      expect(record.secret()).toBeUndefined();
      expect(record.version()).toBeUndefined();
    } else if (record.version()) {
      expect(runtime.api(identity.version)).toEqual(bytes);
    }
    await advance(id);
  }
  expect(await retireNextPreviewDelivery(options)).toEqual({
    state: "delivery-removed",
  });
  expect(record.rejected).toBeEmpty();
}, 300000);

test("record retirement refuses mixed or malformed credentials before any provider read", async () => {
  const { installedSandbox, publishedInstalledRun } = await import(
    new URL("./installed-preview.test-utils.mjs", import.meta.url).href
  );
  const { Redacted } = await import("effect");
  const { options, record } = publishedInstalledRun(
    installedSandbox().forPr(1)
  );
  const access = record.retirementAccess;
  let reads = 0;
  let called = false;
  const attempt = {
    ...options,
    recordRetirementAccess: access,
    authorizeShutdown: async () => true,
    verifyPublishersStopped: async () => true,
    authorizeRetirement: async () => true,
    receiptAccessToken: "synthetic-receipt-access",
    journalAccessToken: "synthetic-queue-history",
    retirementAccessToken: "synthetic-retirement",
    request: async () => {
      reads++;
      throw new Error("unexpected provider read");
    },
  };
  const getter = Object.defineProperty({ ...access }, "stateAccessToken", {
    get() {
      called = true;
      return access.stateAccessToken;
    },
  });
  const denied = { state: "unknown", reason: "delivery-unverified" };
  for (const bad of [
    null,
    {},
    new Proxy(access, {}),
    getter,
    { ...access, extra: true },
    { ...access, stateAccessToken: access.grantAccessToken },
    { ...access, deleteAccessToken: "plaintext" },
    { ...access, grantAccessToken: Redacted.make(options.sandboxAccessToken) },
    {
      ...access,
      grantAccessToken: Redacted.make(options.credentials.GH_TOKEN),
    },
    { ...access, stateAccessToken: Redacted.make(options.bindingJournalToken) },
    {
      ...access,
      deleteAccessToken: Redacted.make(attempt.retirementAccessToken),
    },
  ]) {
    expect(
      await retireNextPreviewDelivery({
        ...attempt,
        recordRetirementAccess: bad,
      })
    ).toEqual(denied);
  }
  expect(
    await retireNextPreviewDelivery({
      ...attempt,
      bindingJournalToken: attempt.retirementAccessToken,
    })
  ).toEqual(denied);
  expect(reads).toBe(0);
  expect(called).toBe(false);
});
const denied = { state: "unknown", reason: "delivery-unverified" };

test("delivery cannot skip the installed record, switch its original version or share its viewer", async () => {
  const { current, options, record, pair, approvals, mock } =
    await installedRetirement();
  const {
    recordRetirementAccess: _access,
    bindingJournalToken: _viewer,
    ...ordinary
  } = options;
  const before = record.calls.length;
  expect(await retireNextPreviewDelivery(ordinary)).toEqual(denied);
  const secret = mock.sandbox.secrets.get(record.identity.name);
  const version = secret.versions.versions[0];
  const etag = version.etag;
  version.etag = '"another-version"';
  expect(await retireNextPreviewDelivery(options)).toEqual(denied);
  version.etag = etag;
  expect(approvals).toBeEmpty();
  expect(
    await retireNextPreviewDelivery({
      ...options,
      authorizeRetirement: async () => 1,
    })
  ).toEqual(denied);
  expect(record.calls.slice(before).every(isPreviewMetadataRead)).toBe(true);
  expect(pair("record-frontend", "intent").live).toBeUndefined();
  expect(current.capture.stopped).toBe(true);
  await expectStep(options, "record-frontend");
  expect(await retireNextPreviewDelivery(ordinary)).toEqual(denied);
  expect(pair("tasks-worker-invoker", "intent").live).toBeUndefined();
}, 180000);

test("a policy that changes under the held record lease blocks the first withdrawal", async () => {
  const { options, record, mock, actions, pair } = await installedRetirement();
  const secret = mock.sandbox.secrets.get(record.identity.name);
  const before = record.calls.length;
  let changed = false;
  actions.approve = async () => {
    if (mock.storage.objects.has(`${record.stackPrefix}__lease__.json`)) {
      changed = true;
      secret.accessPolicy.etag = '"moved-policy"';
    }
    return true;
  };
  expect(await retireNextPreviewDelivery(options)).toEqual(denied);
  expect(changed).toBe(true);
  expect(pair("record-frontend", "intent").live).toBeUndefined();
  expect(
    record.calls
      .slice(before)
      .some(
        ({ role, method }: { role: string; method: string }) =>
          role === "retire-grant" && method === "POST"
      )
  ).toBe(false);
  expect(record.runtime.frontend()).toBeInstanceOf(Uint8Array);
  expect(await retireNextPreviewDelivery(options)).toEqual(denied);
}, 180000);

test.each(["permission", "publisher stop"] as const)(
  "a version change at the last decision (%s) keeps the grant and leaves the retirement unconfirmed",
  async (decision) => {
    const { options, record, mock, actions, pair } =
      await installedRetirement();
    const version = mock.sandbox.secrets.get(record.identity.name).versions
      .versions[0];
    const intent = pair("record-frontend", "intent");
    const completion = pair("record-frontend", "completion");
    const lease = `${record.stackPrefix}__lease__.json`;
    const before = record.calls.length;
    let finalPermission = false;
    let changed = false;
    const changeVersion = () => {
      version.etag = '"replaced-during-review"';
      changed = true;
    };
    // Once the intent exists, the controller asks permission on both sides
    // of its live reads, then verifies that publishers are still stopped.
    let decisions = 0;
    actions.approve = async () => {
      if (intent.live && mock.storage.objects.has(lease) && ++decisions === 2) {
        finalPermission = true;
        if (decision === "permission") changeVersion();
      }
      return true;
    };
    const input = {
      ...options,
      verifyPublishersStopped: async () => {
        if (finalPermission && decision === "publisher stop") changeVersion();
        return true;
      },
    };
    expect(await retireNextPreviewDelivery(input)).toEqual(denied);
    expect(changed).toBe(true);
    expect(intent.live).toBeDefined();
    expect(completion.live).toBeUndefined();
    expect(await retireNextPreviewDelivery(options)).toEqual(denied);
    expect(
      record.calls
        .slice(before)
        .filter(
          ({ role, method }: { role: string; method: string }) =>
            role === "retire-grant" && method === "POST"
        )
    ).toHaveLength(0);
    expect(record.runtime.frontend()).toBeInstanceOf(Uint8Array);
  },
  180000
);

test("a lost response deleting the ungranted container strands the intent and preserves the database", async () => {
  const { options, record, pair, writes } = await installedRetirement();
  await expectStep(options, "record-frontend");
  for (const { id } of previewDeliverySteps) {
    if (id === "database-access") break;
    await expectStep(options, id);
  }
  await expectStep(options, "record-services");
  const count = writes.length;
  record.loseNextDeleteReply();
  expect(await retireNextPreviewDelivery(options)).toEqual(denied);
  expect(record.secret()).toBeUndefined();
  expect(pair("record-container", "intent").live).toBeDefined();
  expect(pair("record-container", "completion").live).toBeUndefined();
  expect(await retireNextPreviewDelivery(options)).toEqual(denied);
  expect(
    record.calls.filter(
      ({ role, method }: { role: string; method: string }) =>
        role === "retire-delete" && method === "DELETE"
    )
  ).toHaveLength(1);
  expect(pair("database-access", "intent").live).toBeUndefined();
  expect(writes).toHaveLength(count);
}, 240000);

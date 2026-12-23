import { expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { runOnRealClock } from "../real-clock.test-utils";

runOnRealClock();

const load = () =>
  Promise.all([
    import(new URL("./install-preview-binding.mjs", import.meta.url).href),
    import(
      new URL("./install-preview-binding.test-utils.mjs", import.meta.url).href
    ),
  ]);
const failed = { state: "unknown", reason: "deployment-binding-unverified" };

test("an explicit zero total confirms an empty deployment before recording the intent", async () => {
  const [{ installPreviewBinding }, { bindingFixture }] = await load();
  for (const empty of [{ totalSize: 0 }, { versions: [], totalSize: 0 }]) {
    const { provider, write, writes } = await bindingFixture();
    const request = provider.request;
    let observed = false;
    provider.request = async (url: string, init: RequestInit) => {
      const response = await request(url, init);
      if (init.method === "GET" && provider.versions.length === 0) {
        if (!observed) expect(writes).toEqual([]);
        observed = true;
        return Response.json(empty);
      }
      return response;
    };
    expect(await installPreviewBinding(write)).toMatchObject({
      state: "binding-confirmed",
      version: "1",
    });
    expect(observed).toBeTrue();
    expect(writes).toEqual(["intent", "version", "confirmed"]);
  }
});

test("confirm the exact controller record in a single ungranted container", async () => {
  const [
    { installPreviewBinding, verifyInstalledPreviewBinding },
    { bindingFixture },
  ] = await load();
  const a = await bindingFixture();
  const digest = createHash("sha256").update(a.record).digest("hex");
  expect(await verifyInstalledPreviewBinding(a.input)).toEqual(failed);
  const answer = await installPreviewBinding(a.write);
  expect(answer).toEqual({
    state: "binding-confirmed",
    version: "1",
    binding_digest: digest,
  });
  expect(a.writes).toEqual(["intent", "version", "confirmed"]);
  expect(a.provider.payloads).toEqual([a.expectedBody]);
  const intent = a.read("intent");
  const confirmed = a.read("confirmed");
  expect(intent).toMatchObject({
    ...a.input.bindings.approval,
    ...a.input.claim,
    schema: "workspace-preview-runtime-binding/v2",
    phase: "intent",
    binding_digest: digest,
    secret_generation: a.generation,
    build_generation: a.input.bindings.rollout.build_generation,
    approval_generation: a.input.approvalGeneration,
    writer_endpoint: a.input.bindings.database.endpoint,
    callback_origin_digest: a.input.bindings.callback.originDigest,
  });
  const fields = Object.keys(intent);
  expect(fields[fields.indexOf("writer_endpoint") + 1]).toBe(
    "callback_origin_digest"
  );
  expect(confirmed).toMatchObject({
    ...intent,
    phase: "confirmed",
    observed_at: confirmed.observed_at,
    intent_generation: a.at("intent").live.generation,
  });
  expect(
    a.decisions.map((value: { operation: string }) => value.operation)
  ).toEqual(["intent", "version", "confirmed"]);
  for (const permission of a.decisions) {
    expect(Object.isFrozen(permission)).toBe(true);
    expect(permission).toMatchObject({
      ...a.input.bindings.approval,
      ...a.input.claim,
      binding_digest: digest,
      secret_generation: a.generation,
    });
  }
  expect(await verifyInstalledPreviewBinding(a.input)).toEqual(answer);
  expect(await installPreviewBinding(a.write)).toEqual(failed);
  expect(a.writes).toEqual(["intent", "version", "confirmed"]);
  const evidence = JSON.stringify([a.decisions, answer, intent, confirmed]);
  for (const secret of [
    a.input.deploymentOrigin,
    a.input.sandboxAccessToken,
    a.input.bindingJournalToken,
    a.write.versionAccessToken,
  ])
    expect(evidence.includes(secret)).toBe(false);
  expect(
    a.calls.some(({ url }: { url: string }) => url.includes(":access"))
  ).toBe(false);
});

test("a retirement reads the installed version back without the deployment's URL", async () => {
  const [{ installPreviewBinding }, { bindingFixture, retiringInput }] =
    await load();
  const { readRetiringDeploymentVersion } = await import(
    new URL(
      "../../../../.github/actions/workspace-backend-preview/retiring-deployment-version.mjs",
      import.meta.url
    ).href
  );
  const a = await bindingFixture();
  expect(await readRetiringDeploymentVersion(retiringInput(a))).toBeUndefined();
  expect((await installPreviewBinding(a.write)).state).toBe(
    "binding-confirmed"
  );
  const [stored] = a.provider.versions;
  const retiring = retiringInput(a);
  expect(
    Object.values(retiring).some((value) => value === a.input.deploymentOrigin)
  ).toBe(false);
  const calls = a.calls.length;
  expect(await readRetiringDeploymentVersion(retiring)).toEqual({
    version: "1",
    createTime: stored.createTime,
    etag: stored.etag,
  });
  const reads = a.calls.slice(calls);
  expect(reads.every(({ verb }: { verb: string }) => verb === "GET")).toBe(
    true
  );
  expect(
    reads.some(({ url }: { url: string }) =>
      /:access|IamPolicy|\/upload\//.test(url)
    )
  ).toBe(false);
  expect(a.writes).toEqual(["intent", "version", "confirmed"]);
  const other = retiringInput(a);
  other.bindings.callback.originDigest = "8".repeat(64);
  expect(await readRetiringDeploymentVersion(other)).toBeUndefined();
  a.alter("confirmed", { callback_origin_digest: "8".repeat(64) });
  expect(await readRetiringDeploymentVersion(other)).toBeUndefined();
  expect(await readRetiringDeploymentVersion(retiringInput(a))).toBeUndefined();
}, 30000);

test("competitors for the same key can add only one version", async () => {
  const [
    { installPreviewBinding, verifyInstalledPreviewBinding },
    { bindingFixture },
  ] = await load();
  const a = await bindingFixture();
  const states = await Promise.all([
    installPreviewBinding(a.write),
    installPreviewBinding(a.write),
  ]);
  expect(states.map((item) => item.state).sort()).toEqual([
    "binding-confirmed",
    "unknown",
  ]);
  expect(a.provider.payloads).toEqual([a.expectedBody]);
  expect((await verifyInstalledPreviewBinding(a.input)).state).toBe(
    "binding-confirmed"
  );
});

test("a lost response at any write cannot replay the addition or claim success", async () => {
  const [
    { installPreviewBinding, verifyInstalledPreviewBinding },
    { bindingFixture },
  ] = await load();
  const phases = ["intent", "version", "confirmed"];
  for (const phase of phases) {
    const a = await bindingFixture();
    a.hooks.after = (done: string) => {
      if (phase === done) throw new Error("unconfirmed");
    };
    expect(await installPreviewBinding(a.write), phase).toEqual(failed);
    expect(a.writes).toEqual(phases.slice(0, phases.indexOf(phase) + 1));
    expect(await installPreviewBinding(a.write), phase).toEqual(failed);
    const verified = await verifyInstalledPreviewBinding(a.input);
    expect(verified.state).toBe(
      phase === "confirmed" ? "binding-confirmed" : "unknown"
    );
    expect(a.writes).toEqual(phases.slice(0, phases.indexOf(phase) + 1));
    expect(a.provider.payloads.length).toBe(phase === "intent" ? 0 : 1);
  }
});

test("malformed authority, conflicting bindings or shared credentials stop before any provider read", async () => {
  const [{ installPreviewBinding }, { bindingFixture }] = await load();
  const { input, write, calls, decisions } = await bindingFixture();
  const other = await bindingFixture(18);
  const { bindings, claim } = input;
  for (const patch of [
    { desired: other.input.desired },
    { bindings: other.input.bindings },
    { claim: other.input.claim },
    { claim: { ...claim, run_attempt: "2" } },
    { claim: { ...claim, workflow_sha: "F".repeat(40) } },
    { approvalGeneration: "0" },
    {
      bindings: {
        ...bindings,
        rollout: {
          ...bindings.rollout,
          image_digest: "sha256:" + "7".repeat(64),
        },
      },
    },
    { bindings: { ...bindings, database: other.input.bindings.database } },
    { deploymentOrigin: other.input.deploymentOrigin },
    { bindings: { ...bindings, approval: other.input.bindings.approval } },
    { bindings: { ...bindings, extra: true } },
    { versionAccessToken: input.bindingJournalToken },
    { bindingJournalToken: input.sandboxAccessToken },
    { versionAccessToken: input.sandboxAccessToken },
    { versionAccessToken: "" },
    { versionAccessToken: undefined },
    { owned: undefined },
    { stillCurrent: true },
    { authorize: undefined },
    { request: undefined },
    { key: "alternate" },
  ])
    expect(await installPreviewBinding({ ...write, ...patch })).toEqual(failed);
  expect(calls).toEqual([]);
  expect(decisions).toEqual([]);
});

test("fresh authority and lease checks surround each write", async () => {
  const [{ installPreviewBinding }, { bindingFixture }] = await load();
  const phases = ["intent", "version", "confirmed"];
  for (const phase of phases)
    for (const kind of [
      "lease",
      "head",
      "permission",
      "throw",
      "container",
      "policy",
    ]) {
      const a = await bindingFixture();
      const { world, key, row, policy } = a.container;
      let reached = false;
      a.hooks.approve = ({ operation }: { operation: string }) => {
        if (operation !== phase) return true;
        reached = true;
        if (kind === "permission") return "true";
        if (kind === "throw") throw new Error("denied");
        if (kind === "lease") a.hooks.owned = () => false;
        if (kind === "head") a.hooks.current = () => false;
        if (kind === "container") world.putObject(key, row);
        if (kind === "policy") policy.etag = "BwYHCAkM";
        return true;
      };
      expect(await installPreviewBinding(a.write), phase + kind).toEqual(
        failed
      );
      expect(reached, phase + kind).toBe(true);
      expect(a.writes, phase + kind).toEqual(
        phases.slice(0, phases.indexOf(phase))
      );
    }
}, 30000);

test("only an intact intent and completion for the live version can be verified", async () => {
  const [
    { installPreviewBinding, verifyInstalledPreviewBinding },
    { bindingFixture },
  ] = await load();
  for (const kind of [
    "intent",
    "claim",
    "image",
    "secret",
    "intent-generation",
    "confirmation",
    "version",
    "time",
    "extra",
    "drift",
    "current",
    "lease",
  ]) {
    const a = await bindingFixture();
    expect((await installPreviewBinding(a.write)).state).toBe(
      "binding-confirmed"
    );
    const wrong = "7".repeat(64);
    if (kind === "intent") a.alter("intent", { binding_digest: wrong });
    if (kind === "claim") a.input.claim.run_id = "849";
    if (kind === "image")
      a.alter("confirmed", { image_digest: "sha256:" + wrong });
    if (kind === "secret")
      a.container.world.putObject(a.container.key, a.container.row);
    if (kind === "intent-generation")
      a.alter("confirmed", { intent_generation: "782" });
    if (kind === "confirmation") a.alter("confirmed", { intent_digest: wrong });
    if (kind === "version") a.alter("confirmed", { version_digest: wrong });
    if (kind === "time")
      a.provider.versions[0].createTime = "2026-01-01T01:00:00Z";
    if (kind === "extra") a.provider.versions.push(a.provider.versions[0]);
    if (kind === "drift") a.provider.versions[0].etag = '"edited"';
    if (kind === "current") a.hooks.current = () => false;
    if (kind === "lease") a.hooks.owned = () => false;
    expect(await verifyInstalledPreviewBinding(a.input), kind).toEqual(failed);
    expect(await installPreviewBinding(a.write), kind).toEqual(failed);
    expect(a.writes).toEqual(["intent", "version", "confirmed"]);
  }
}, 30000);

test("every trace of an earlier installation prevents starting a fresh one", async () => {
  const [{ installPreviewBinding }, { bindingFixture }] = await load();
  for (const kind of [
    "version",
    "soft",
    "retained",
    "confirmation",
    "unavailable",
  ]) {
    const a = await bindingFixture();
    if (kind === "version")
      a.provider.versions.push({ name: `${a.provider.parent}/versions/1` });
    if (kind === "soft") a.at("intent").softDeleted.push("99");
    if (kind === "retained") a.at("intent").noncurrent.push("99");
    if (kind === "confirmation") a.at("confirmed").softDeleted.push("99");
    if (kind === "unavailable")
      a.write.request = () => {
        throw new Error("unreadable");
      };
    expect(await installPreviewBinding(a.write), kind).toEqual(failed);
    expect(a.writes).toEqual([]);
    expect(a.decisions).toEqual([]);
  }
});

test("data captured before authorization cannot be replaced by the caller", async () => {
  const [{ installPreviewBinding }, { bindingFixture }] = await load();
  const a = await bindingFixture();
  const b = await bindingFixture(18);
  const original = a.write;
  const getters: string[] = [];
  for (const value of [
    new Proxy(original, {}),
    { ...original, bindings: new Proxy(original.bindings, {}) },
    { ...original, claim: new Proxy(original.claim, {}) },
    { ...original, desired: new Proxy(original.desired, {}) },
    { ...original, desired: Object.create(original.desired) },
    {
      ...original,
      claim: {
        ...original.claim,
        get workflow_id() {
          getters.push("workflow");
          return original.claim.workflow_id;
        },
      },
    },
    {
      ...original,
      bindings: {
        ...original.bindings,
        database: {
          ...original.bindings.database,
          get endpoint() {
            getters.push("endpoint");
            return original.bindings.database.endpoint;
          },
        },
      },
    },
    {
      ...original,
      get request() {
        getters.push("request");
        return original.request;
      },
    },
  ])
    expect(await installPreviewBinding(value)).toEqual(failed);
  expect(getters).toEqual([]);
  expect(a.calls).toEqual([]);
  a.hooks.approve = () => {
    Object.assign(original.claim, b.input.claim);
    Object.assign(original.bindings, b.input.bindings);
    Object.assign(original, b.write);
    return true;
  };
  expect((await installPreviewBinding(original)).state).toBe(
    "binding-confirmed"
  );
  expect(a.provider.payloads).toEqual([a.expectedBody]);
  expect(b.calls).toEqual([]);
});

test("the stored intent precedes installation and the version precedes confirmation", async () => {
  const [{ installPreviewBinding }, { bindingFixture }] = await load();
  for (const createdAt of [
    "2026-01-03T00:00:00.000Z",
    "2040-01-03T00:00:00.000Z",
  ]) {
    const sample = await bindingFixture();
    sample.hooks.createdAt = () => createdAt;
    expect(await installPreviewBinding(sample.write)).toEqual(failed);
    expect(sample.writes).toEqual(["intent", "version"]);
  }
});

test("the decisive check cannot release a changed journal, version or stage for writing", async () => {
  const [{ installPreviewBinding }, { bindingFixture }] = await load();
  for (const phase of ["intent", "version", "confirmed"]) {
    for (const change of ["stage", "journal", "version"]) {
      const a = await bindingFixture();
      let applied = false;
      a.hooks.approve = ({ operation }: { operation: string }) => {
        if (operation !== phase) return true;
        a.hooks.current = () => {
          if (applied) return true;
          if (change === "journal") a.at("confirmed").softDeleted.push("109");
          if (change === "stage")
            a.container.world.putObject(a.container.key, a.container.row);
          if (change === "version")
            a.provider.versions.push({
              name: `${a.provider.parent}/versions/2`,
            });
          applied = true;
          return true;
        };
        return true;
      };
      expect(await installPreviewBinding(a.write), phase + change).toEqual(
        failed
      );
      expect(applied).toBe(true);
      const writes = ["intent", "version", "confirmed"];
      expect(a.writes, phase + change).toEqual(
        writes.slice(0, writes.indexOf(phase))
      );
    }
  }
}, 30000);

test("drift after the final upload never becomes a successful installation", async () => {
  const [{ installPreviewBinding }, { bindingFixture }] = await load();
  for (const change of ["intent", "confirmed", "lease", "policy", "version"]) {
    const a = await bindingFixture();
    a.hooks.after = (done: string) => {
      if (done !== "confirmed") return;
      if (change === "lease") a.hooks.owned = () => false;
      if (change === "intent" || change === "confirmed")
        a.at(change).noncurrent.push("72");
      if (change === "version") a.provider.versions[0].etag = '"changed"';
      if (change === "policy") a.container.policy.etag = "BwYHCAkM";
    };
    expect(await installPreviewBinding(a.write), change).toEqual(failed);
    expect(a.writes).toEqual(["intent", "version", "confirmed"]);
  }
}, 30000);

import { foundationGrantLogicalIds as grants } from "./foundation-grants.test-utils.mjs";
import assert from "node:assert/strict";
import { callbackOriginDigest } from "./cloud-run.test-utils.mjs";
import { describe, test } from "node:test";
import { queueName } from "./queue.test-utils.mjs";
import { createPreviewBuildController } from "./preview-build-controller.mjs";
import {
  concurrentPreviews, credentials, firstRollout, mintedToken, setup, sha, writerFingerprint,
} from "./provider-inventory.test-utils.mjs";

const invalid = { state: "refused", reason: "rollout-unverified" };
const unchanged = { state: "unchanged" };
const createKeys = ["action", "approval", "callback", "rollout", "state", "writerEndpoint"];
const updateKeys = [...createKeys, "servingDatabase"].sort();

const assertHidden = (value, hidden) => {
  const text = JSON.stringify(value);
  for (const secret of [...Object.values(credentials), mintedToken, "sandbox-stub", "stub-approval-reader",
    "stub-deployment-reader", "stub-closure-reader", "vercel.app", "neon.tech", "https://", ...hidden]) {
    assert.equal(text.includes(secret), false, secret);
  }
};

/** The approval as the protected record stores it. */
const approvalOf = (suite, index) => {
  const entry = suite.approvals[index];
  return { ...entry, repository_id: String(entry.repository_id), pr_number: String(entry.pr_number) };
};

const replaceWriter = (suite, pr) => Object.assign(suite.world.endpoints.get("br-pr-" + pr)[0], {
  id: "ep-replaced", host: "ep-replaced.eu-central-1.aws.neon.tech",
});

/** Every private value an update reads that the prepared result must not carry. */
const updateSecrets = (own) => [
  "dpl_previous", sha("c"), "private-policy-etag", "synthetic-etag", "container-etag",
  own.frontend.policy.etag, own.frontend.member,
  own.deployed.api.revision.containers[0].image.split("@")[1],
  ...Object.values(own.deployed).map(({ service }) => service.uid),
  ...[...own.accounts.values()].map(({ live }) => live.uniqueId),
];

describe("provision preparation", () => {
  test("a first rollout prepares exactly the protected creation and rechecks the whole stage", async () => {
    const suite = setup();
    const { controller, calls, reads, desired } = firstRollout(suite, 1);
    const plan = await controller.planRollout();
    assert.equal(plan.action, "provision", plan.reason);
    const expected = structuredClone(plan);
    plan.action = "reuse";
    plan.services.length = 0;
    const prepared = await controller.prepareProvision(plan);
    assert.deepEqual(Object.keys(prepared).sort(), createKeys);
    assert.deepEqual(prepared, {
      state: "prepared", action: "create", approval: approvalOf(suite, 0), rollout: expected,
      writerEndpoint: writerFingerprint(1),
      callback: { originDigest: callbackOriginDigest(desired) },
    });
    assert.equal(prepared.rollout.environment_id, desired.environment_id);
    assertHidden(prepared, []);
    assert.deepEqual(calls, ["stage", "record", ...calls.slice(2, 7), "stage", "record"]);
    assert.deepEqual(calls.slice(2, 7).sort(), ["accounts", "grants", "revisions", "secrets", "services"]);
    assert.deepEqual(reads, { leases: 6, approvals: 6 });
    for (const reuse of [
      () => controller.recheckRollout(plan), () => controller.inspectInitialProvision(plan),
      () => controller.prepareProbe(plan), () => controller.prepareProvision(plan),
      () => controller.recheckRollout(prepared), () => controller.recheckProbe(prepared),
    ]) assert.deepEqual(await reuse(), invalid);
    assert.deepEqual(await controller.recheckProvision(prepared), unchanged);
    assert.equal(calls.length, 18);
    assert.deepEqual(reads, { leases: 10, approvals: 10 });
    assert.deepEqual(await controller.recheckProvision(prepared), invalid);
    assert.deepEqual(suite.writes, []);
  });

  test("two PRs at the same SHA prepare their own creation and drift on one leaves the other", async () => {
    const suite = setup();
    const metadata = [{}, {}];
    const runs = [1, 2].map((pr) => firstRollout(suite, pr, metadata[pr - 1]));
    const plans = await Promise.all(runs.map(({ controller }) => controller.planRollout()));
    const prepared = await Promise.all(runs.map(({ controller }, i) => controller.prepareProvision(plans[i])));
    for (const [index, result] of prepared.entries()) {
      assert.equal(result.state, "prepared", result.reason);
      assert.equal(result.action, "create");
      assert.equal(result.rollout.head_sha, sha("a"));
      assert.equal(result.rollout.environment_id, runs[index].desired.environment_id);
      assert.deepEqual(result.approval, approvalOf(suite, index));
      assert.equal(result.writerEndpoint, writerFingerprint(index + 1));
    }
    assert.notEqual(prepared[0].rollout.environment_id, prepared[1].rollout.environment_id);
    assert.deepEqual(await runs[1].controller.recheckProvision(prepared[0]), invalid);
    const { project } = runs[0].desired.resources;
    metadata[0].secrets = { secrets: [{ name: `projects/${project}/secrets/${runs[0].desired.environment_id}-new` }] };
    assert.deepEqual(await Promise.all(runs.map(({ controller }, i) => controller.recheckProvision(prepared[i]))), [
      { state: "refused", reason: "preview-not-verified-empty" }, unchanged,
    ]);
    assert.deepEqual(suite.writes, []);
  });

  test("an update prepares the protected plan and the serving pin and keeps the previous head private", async () => {
    const { runs: [own, sibling], plans, suite } = concurrentPreviews(undefined, true, [sha("a"), sha("a")]);
    const [plan, other] = await plans();
    assert.equal(plan.action, "provision", plan.reason);
    assert.equal(other.action, "reuse", other.reason);
    const expected = structuredClone(plan);
    plan.services.length = 0;
    const prepared = await own.controller.prepareProvision(plan);
    assert.deepEqual(Object.keys(prepared).sort(), updateKeys);
    assert.deepEqual(prepared, {
      state: "prepared", action: "update", approval: approvalOf(suite, 0), rollout: expected,
      writerEndpoint: writerFingerprint(1),
      callback: { originDigest: callbackOriginDigest(own.desired) },
      servingDatabase: { version: prepared.servingDatabase.version, endpoint: writerFingerprint(1) },
    });
    assert.match(prepared.servingDatabase.version, /^[1-9][0-9]*$/);
    assertHidden(prepared, updateSecrets(own));
    assert.equal(own.versionReads.length, 2);
    assert.deepEqual(await sibling.controller.prepareProvision(other),
      { state: "refused", reason: "provision-not-required" });
    assert.deepEqual(await sibling.controller.prepareProbe(other), invalid);
    const probe = await sibling.controller.prepareProbe(await sibling.controller.planRollout());
    assert.equal(probe.state, "prepared");
    // A probe proof and a provision proof never stand in for each other.
    assert.deepEqual(await sibling.controller.recheckProvision(probe), invalid);
    assert.deepEqual(await own.controller.recheckProbe(prepared), invalid);
    assert.deepEqual(await own.controller.recheckProvision(prepared), unchanged);
    assert.deepEqual(await sibling.controller.recheckProbe(probe), unchanged);
    assert.equal(own.versionReads.length, 4);
    assert.deepEqual(await own.controller.recheckProvision(prepared), invalid);
    assert.deepEqual(suite.writes, []);
  });

  test("reuse, partial updates and copied or foreign plans never prepare, and the plan is consumed", async () => {
    const { runs: [own, sibling], plans, suite } = concurrentPreviews();
    own.deployed.api.policy.bindings = [];
    const [partial, reuse] = await plans();
    assert.equal(partial.services.length, 1);
    assert.equal(partial.services[0].change, "update");
    reuse.action = "provision";
    reuse.services = partial.services;
    assert.deepEqual(await sibling.controller.prepareProvision(reuse),
      { state: "refused", reason: "provision-not-required" });
    assert.deepEqual(await own.controller.prepareProvision(structuredClone(partial)), invalid);
    assert.deepEqual(await sibling.controller.prepareProvision(partial), invalid);
    assert.deepEqual(await own.controller.prepareProvision(partial),
      { state: "refused", reason: "previous-rollout-unverified" });
    for (const plan of [partial, reuse]) {
      for (const { controller } of [own, sibling]) assert.deepEqual(await controller.recheckRollout(plan), invalid);
    }
    assert.deepEqual(await own.controller.prepareProvision(undefined), invalid);
    const fresh = await own.controller.planRollout();
    assert.deepEqual(await Promise.all([own.controller.prepareProvision(fresh), own.controller.inspectUpdate(fresh)]), [
      { state: "refused", reason: "previous-rollout-unverified" }, invalid,
    ]);
    assert.deepEqual(own.versionReads, []);
    assert.deepEqual(suite.writes, []);
  });

  test("concurrent preparation of one plan prepares once", async () => {
    const suite = setup();
    const { controller } = firstRollout(suite, 1);
    const plan = await controller.planRollout();
    const results = await Promise.all([controller.prepareProvision(plan), controller.prepareProvision(plan)]);
    assert.equal(results[0].state, "prepared");
    assert.deepEqual(results[1], invalid);
    assert.deepEqual(suite.writes, []);
  });
});

describe("provision drift", () => {
  test("first-rollout preparation refuses drift during the scans", async () => {
    for (const [change, reason] of [
      ["stage", "stage-not-verified-empty"], ["build", "rollout-changed"], ["lease", "controller-unverified"],
    ]) {
      const suite = setup();
      const { controller } = firstRollout(suite, 1, {}, (index, { lease, candidate }) => {
        if (index !== 2) return;
        if (change === "lease") lease.acquired = false;
        if (change === "build") candidate.entry.generation = "1234";
        if (change === "stage") return { items: [{ name: "unexpected" }] };
      });
      const plan = await controller.planRollout();
      assert.deepEqual(await controller.prepareProvision(plan), { state: "refused", reason }, change);
      assert.deepEqual(suite.writes, []);
    }
  });

  test("a record-stack object alone, or an unverifiable record listing, refuses first provision", async () => {
    for (const [label, answer] of [
      ["record row", ({ prefix }) => ({ items: [{ name: prefix + "deployment-record.json" }] })],
      ["record lease", ({ prefix }) => ({ items: [{ name: prefix + "__lease__.json" }] })],
      ["nested record key", ({ prefix }) => ({ items: [{ name: prefix + "nested/row.json" }] })],
      ["foreign key", ({ desired }) => ({ items: [{ name: desired.resources.state.stack + "/" + desired.environment_id + "/api.json" }] })],
      ["partial listing", () => ({ items: [], nextPageToken: "more" })],
      ["forged listing", () => ({ kind: "storage#objects" })],
    ]) {
      for (const at of [1, 2]) {
        const suite = setup();
        const metadata = {};
        const { controller, desired } = firstRollout(suite, 1, metadata);
        const prefix = "DeskohubWorkspacePreviewRecord/" + desired.environment_id + "/";
        const plan = await controller.planRollout();
        assert.equal(plan.action, "provision", label);
        let listings = 0;
        metadata.recordStage = () => ++listings === at ? answer({ prefix, desired }) : undefined;
        assert.deepEqual(await controller.prepareProvision(plan), { state: "refused", reason: "stage-not-verified-empty" },
          label + " " + at);
        assert.deepEqual(suite.writes, []);
      }
    }
  });

  test("first-rollout preparation refuses drift after the plan", async () => {
    for (const [change, reason] of [
      ["stage", "stage-not-verified-empty"], ["writer", "rollout-changed"], ["leftover", "preview-not-verified-empty"],
    ]) {
      const suite = setup();
      const metadata = {};
      let residue = false;
      const { controller, desired } = firstRollout(suite, 1, metadata, () =>
        residue ? { items: [{ name: "unexpected" }] } : undefined);
      const plan = await controller.planRollout();
      if (change === "stage") residue = true;
      if (change === "writer") replaceWriter(suite, 1);
      if (change === "leftover") metadata.accounts = { accounts: [{ email: desired.resources.service_accounts.api }] };
      assert.deepEqual(await controller.prepareProvision(plan), { state: "refused", reason }, change);
      assert.deepEqual(suite.writes, []);
    }
  });

  test("a first-rollout recheck refuses drift after preparation", async () => {
    for (const [change, reason] of [
      ["stage", "stage-not-verified-empty"], ["writer", "rollout-changed"],
      ["grant", "preview-not-verified-empty"], ["approval", "approval-unverified"],
      ["head", "request-stale"], ["build", "rollout-changed"],
    ]) {
      const suite = setup();
      const metadata = {};
      let residue = false;
      const { controller, desired, candidate } = firstRollout(suite, 1, metadata, () =>
        residue ? { items: [{ name: "unexpected" }] } : undefined);
      const prepared = await controller.prepareProvision(await controller.planRollout());
      assert.equal(prepared.state, "prepared", change);
      if (change === "stage") residue = true;
      if (change === "writer") replaceWriter(suite, 1);
      if (change === "grant") metadata.grants = { etag: "test", bindings: [
        { role: "roles/viewer", members: ["serviceAccount:" + desired.resources.service_accounts.worker] },
      ] };
      if (change === "approval") suite.approvals.length = 0;
      if (change === "head") suite.world.prs.get(1).head.sha = sha("b");
      if (change === "build") candidate.entry.generation = "1234";
      const result = await controller.recheckProvision(prepared);
      assert.equal(result.state, "refused", change);
      if (change !== "approval" && change !== "head") assert.equal(result.reason, reason, change);
      assert.deepEqual(await controller.recheckProvision(prepared), invalid);
      assert.deepEqual(suite.writes, []);
    }
  });

  test("update preparation refuses drift during the serving reads", async () => {
    for (const [change, reason] of [
      ["policy etag", "rollout-changed"], ["lost lease", "controller-unverified"], ["new tasks", "queue-draining"],
    ]) {
      const { runs: [own, sibling], queues, plans, suite } = concurrentPreviews((pr, count, lease) => {
        if (pr !== 1 || count !== 1) return;
        if (change === "policy etag") own.accessPolicy.etag = "changed";
        if (change === "lost lease") lease.acquired = false;
        if (change === "new tasks") queues.tasks.set(queueName(own.desired, "workspace-cache-invalidation"), { tasks: [{}] });
      }, true);
      const [plan, other] = await plans();
      assert.deepEqual(await own.controller.prepareProvision(plan), { state: "refused", reason }, change);
      assert.equal((await sibling.controller.prepareProbe(other)).state, "prepared");
      assert.deepEqual(suite.writes, []);
    }
  });

  test("update preparation refuses a changed serving generation or writer after the plan", async () => {
    for (const change of ["generation", "writer"]) {
      const { runs: [own], suite } = concurrentPreviews(undefined, true);
      const plan = await own.controller.planRollout();
      if (change === "generation") {
        const api = own.deployed.api.service;
        api.generation = api.observedGeneration = "4";
        own.serviceRows.api.row.attr.generation = "4";
      }
      if (change === "writer") replaceWriter(suite, 1);
      assert.deepEqual(await own.controller.prepareProvision(plan), { state: "refused", reason: "rollout-changed" });
      assert.equal(own.versionReads.length, 0);
      assert.deepEqual(suite.writes, []);
    }
  });

  for (const [change, reason, apply] of [
    ["retired runtime account still in the service row", "accounts-unverified", (own) => {
      const { live, row } = own.accounts.values().next().value;
      live.uniqueId = row.attr.uniqueId = "109999999999999999999";
    }],
    ["reconciled runtime account", "rollout-changed", (own) => {
      own.serviceRows.api.row.attr.serviceAccountUniqueId = "109999999999999999999";
      const { live, row } = own.accounts.values().next().value;
      live.uniqueId = row.attr.uniqueId = "109999999999999999999";
    }],
    ["frontend grant etag", "rollout-changed", (own) => { own.frontend.policy.etag = "AgME"; }],
    ["rewritten database accessor", "rollout-changed", (own, queues) => {
      const { key, row } = own.foundation.get(grants.accessorWorker);
      queues.putObject(key, row);
    }],
    ["missing tasks invoker act-as", "foundation-grants-unverified", (own, queues) => {
      queues.objects.delete(own.foundation.get(grants.actAsApi).key);
    }],
    ["rewritten frontend grant", "rollout-changed", (own, queues) => { queues.putObject(own.frontend.key, own.frontend.row); }],
    ["database policy etag", "rollout-changed", (own) => { own.accessPolicy.etag = "changed"; }],
    ["database version etag", "rollout-changed", (own) => { own.metadata.etag = '"changed"'; }],
    ["database secret etag", "rollout-changed", (own) => { own.secret.live.etag = own.secret.row.attr.etag = '"changed-etag"'; }],
    ["disabled database version", "database-version-unverified", (own) => { own.metadata.state = "DISABLED"; }],
    ["writer", "rollout-changed", (_, __, suite) => replaceWriter(suite, 1)],
    ["pending task", "queue-draining", (own, queues) => {
      queues.tasks.set(queueName(own.desired, "workspace-cache-invalidation"), { tasks: [{}] });
    }],
  ]) {
    test("an update recheck refuses a " + change + " after preparation without affecting a sibling", async () => {
      const { runs: [own, sibling], queues, plans, suite } = concurrentPreviews(undefined, true);
      const [plan, other] = await plans();
      const [prepared, probe] = await Promise.all([
        own.controller.prepareProvision(plan), sibling.controller.prepareProbe(other),
      ]);
      assert.equal(prepared.state, "prepared", prepared.reason);
      apply(own, queues, suite);
      assert.deepEqual(await Promise.all([own.controller.recheckProvision(prepared), sibling.controller.recheckProbe(probe)]), [
        { state: "refused", reason }, unchanged,
      ]);
      assert.deepEqual(await own.controller.recheckProvision(prepared), invalid);
      assert.deepEqual(suite.writes, []);
    });
  }
});

describe("provision proofs", () => {
  const prepare = async () => {
    const run = concurrentPreviews(undefined, true);
    const own = run.runs[0];
    const prepared = await own.controller.prepareProvision(await own.controller.planRollout());
    assert.equal(prepared.state, "prepared", prepared.reason);
    return { ...run, own, prepared };
  };

  test("only the original controller consumes the exact prepared object once", async () => {
    const { own, prepared, suite } = await prepare();
    const copy = structuredClone(prepared);
    assert.deepEqual(await createPreviewBuildController(own.options).recheckProvision(prepared), invalid);
    assert.deepEqual(await own.controller.recheckProvision(copy), invalid);
    assert.deepEqual(await own.controller.recheckProvision(undefined), invalid);
    const reads = own.versionReads.length;
    assert.deepEqual(await Promise.all([
      own.controller.recheckProvision(prepared), own.controller.recheckProvision(prepared),
    ]), [unchanged, invalid]);
    assert.equal(own.versionReads.length, reads + 2);
    assert.deepEqual(await own.controller.recheckProvision(prepared), invalid);
    assert.deepEqual(suite.writes, []);
  });

  for (const [name, mutate] of [
    ["rollout", (prepared) => { prepared.rollout.services.length = 0; }],
    ["writer", (prepared) => { prepared.writerEndpoint = writerFingerprint(2); }],
    ["callback", (prepared) => { prepared.callback.originDigest = "0".repeat(64); }],
    ["serving pin", (prepared) => { prepared.servingDatabase.version = "999"; }],
    ["approval", (prepared) => { prepared.approval.vercel_deployment_id = "dpl_other"; }],
    ["extra field", (prepared) => { prepared.deploymentOrigin = "https://example.invalid"; }],
    ["getter", (prepared) => { Object.defineProperty(prepared, "state", { get: () => { throw new Error("x"); } }); }],
  ]) {
    test("a changed " + name + " in the prepared object refuses before or during the recheck", async () => {
      for (const when of ["before", "during"]) {
        const { own, prepared, suite } = await prepare();
        const reads = own.versionReads.length;
        if (when === "before") mutate(prepared);
        const pending = own.controller.recheckProvision(prepared);
        if (when === "during") mutate(prepared);
        assert.deepEqual(await pending, invalid, when);
        assert.equal(own.versionReads.length, reads + (when === "before" ? 0 : 2));
        assert.deepEqual(await own.controller.recheckProvision(prepared), invalid);
        assert.deepEqual(suite.writes, []);
      }
    });
  }
});

test("a missing grant prevents only its own PR from being reused", async () => {
  const { queues, runs, plans } = concurrentPreviews(undefined, false, [sha("a"), sha("a")]);
  const [first, second] = runs;
  const [a, b] = await plans();
  assert.equal(a.action, "reuse");
  assert.equal(b.action, "reuse");
  queues.objects.delete(first.foundation.get(grants.tokenCreator).key);
  assert.deepEqual(await first.controller.recheckRollout(a), {
    state: "refused", reason: "foundation-grants-unverified",
  });
  assert.deepEqual(await second.controller.recheckRollout(b), b);
});

test("rollout planning and rechecks refuse closure history, unreadable provenance or mid-plan provenance drift", async () => {
  for (const fault of ["closure-soft-deleted", "confirmation-soft-deleted", "refused-lookup"]) {
    const suite = setup();
    const { options } = firstRollout(suite, 1);
    const original = options.request;
    let damaged = false;
    options.request = (input, init) => {
      const url = new URL(input);
      const auth = init?.headers?.Authorization;
      if (damaged && fault === "refused-lookup" && auth === "Bearer " + options.deploymentRequestToken) {
        return new Response(null, { status: 403 });
      }
      if (damaged && fault === "closure-soft-deleted" && auth === "Bearer " + options.receiptAccessToken &&
          url.searchParams.get("softDeleted") === "true" &&
          url.searchParams.get("prefix")?.startsWith("preview-drains/v1/")) {
        return Response.json({ items: [{
          bucket: "deskohub-workspace-sandbox-preview-environments-state",
          name: url.searchParams.get("prefix"),
          generation: "919",
        }] });
      }
      if (damaged && fault === "confirmation-soft-deleted" && auth === "Bearer " + options.deploymentRequestToken &&
          url.searchParams.get("softDeleted") === "true" &&
          url.searchParams.get("prefix")?.startsWith("preview-deployment-confirmations/v1/")) {
        return Response.json({ items: [{
          bucket: "deskohub-workspace-sandbox-preview-environments-state",
          name: url.searchParams.get("prefix"),
          generation: "919",
        }] });
      }
      return original(input, init);
    };
    const controller = createPreviewBuildController(options);
    const plan = await controller.planRollout();
    assert.equal(plan.state, "planned", fault);
    damaged = true;
    assert.deepEqual(await controller.recheckRollout(plan), {
      state: "refused", reason: "deployment-unverified",
    }, fault);
    assert.deepEqual(await controller.planRollout(), {
      state: "refused", reason: "deployment-unverified",
    }, fault);
    assert.deepEqual(suite.writes, []);
  }
});

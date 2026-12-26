import assert from "node:assert/strict";
import { describe, test } from "node:test";
import {
  previewAccountLogicalIds, previewDatabaseSecretLogicalIds, previewSettingsSecretLogicalIds,
  previewFoundationLogicalIds, previewQueueLogicalIds, previewFrontendGrantLogicalId, previewServiceLogicalIds,
} from "../../../packages/workspace-cloud-run/src/preview-environment.mjs";
import { firstRollout, setup, concurrentPreviews } from "./provider-inventory.test-utils.mjs";
import { registryKey, registryStateRead } from "./registry.test-utils.mjs";
import { createPreviewBuildController } from "./preview-build-controller.mjs";
import { setupResponse } from "./sandbox-setup.test-utils.mjs";
import { foundationSandbox } from "./foundation.test-utils.mjs";
import { initialDatabaseFixture } from "./initial-database.test-utils.mjs";
import { queueName } from "./queue.test-utils.mjs";

const first = previewAccountLogicalIds.api;
const second = previewAccountLogicalIds.worker;

const fixture = async (suite = setup(), number = 1, onSetup = () => {}, onDatabase) => {
  const run = firstRollout(suite, number);
  const { desired, options } = run;
  const sandbox = foundationSandbox();
  const original = options.request;
  let applied = false;
  let missingImage = false;
  let damagedProvenance;
  options.request = (input, init) => {
    const url = new URL(input);
    const auth = init?.headers?.Authorization;
    if (auth === "Bearer " + options.deploymentRequestToken || auth === "Bearer " + options.receiptAccessToken) {
      if (damagedProvenance === "confirmation" && auth === "Bearer " + options.deploymentRequestToken &&
          url.searchParams.get("softDeleted") === "true" &&
          url.searchParams.get("prefix")?.startsWith("preview-deployment-confirmations/v1/")) {
        return Response.json({ items: [{
          bucket: "deskohub-workspace-sandbox-preview-environments-state",
          name: url.searchParams.get("prefix"),
          generation: "919",
        }] });
      }
      if (damagedProvenance === "closure" && auth === "Bearer " + options.receiptAccessToken &&
          url.searchParams.get("softDeleted") === "true" &&
          url.searchParams.get("prefix")?.startsWith("preview-drain-confirmations/v1/")) {
        return Response.json({ items: [{
          bucket: "deskohub-workspace-sandbox-preview-environments-state",
          name: url.searchParams.get("prefix"),
          generation: "919",
        }] });
      }
      return original(input, init);
    }
    const project = setupResponse(url, init.method);
    if (project) return onSetup(url, project) ?? project;
    if (missingImage && url.hostname.endsWith("-docker.pkg.dev")) return Response.json({}, { status: 404 });
    if (applied && !registryStateRead(url) && !url.pathname.includes("workloadIdentityPools")) {
      if ((url.hostname === "storage.googleapis.com" &&
          (url.searchParams.has("prefix") || url.searchParams.has("generation"))) ||
          ["cloudtasks", "secretmanager", "iam", "run"].some((host) => url.hostname === host + ".googleapis.com")) {
        return sandbox.request(input, init);
      }
    }
    return original(input, init);
  };
  const database = initialDatabaseFixture(desired, options.request, onDatabase);
  if (onDatabase) options.request = database.request;
  const controller = createPreviewBuildController(options);
  const provision = await controller.prepareProvision(await controller.planRollout());
  assert.equal(provision.action, "create", provision.reason);
  const deploy = () => {
    applied = true;
    const { accounts, secret, settings, settingsPolicy, receipt, accessPolicy } = sandbox.deploy(desired);
    const identities = {
      [previewDatabaseSecretLogicalIds.secret]: secret.live.createTime,
      [previewSettingsSecretLogicalIds.secret]: settings.live.createTime,
    };
    for (const [role, logicalId] of Object.entries(previewAccountLogicalIds)) {
      const account = desired.resources.service_accounts[role];
      const name = "projects/" + desired.resources.project + "/serviceAccounts/" + account;
      identities[logicalId] = accounts.get(name).live.uniqueId;
    }
    for (const [topic, logicalId] of Object.entries(previewQueueLogicalIds)) {
      identities[logicalId] = queueName(desired, topic);
    }
    return { generations: receipt, identities, access: accessPolicy.etag, settingsAccess: settingsPolicy.etag, invoker: "AgME" };
  };
  return {
    ...run, controller, provision, deploy, sandbox, suite, database, loseImage() { missingImage = true; },
    damageProvenance(kind) { damagedProvenance = kind; },
    begin: () => controller.beginFoundation(provision),
  };
};

const authorizeAll = async (checkpoint) => {
  for (const id of previewFoundationLogicalIds) assert.equal(await checkpoint.beforeWrite(id), true, id);
};

describe("fresh foundation authority", () => {
  test("writes already waiting together share one fresh check, later grants recheck", async () => {
    let checks = 0;
    const run = await fixture(setup(), 1, (url) => {
      if (url.pathname.endsWith("/iam")) checks++;
    });
    const checkpoint = await run.begin();
    const both = await Promise.all([checkpoint.beforeWrite(first), checkpoint.beforeWrite(second)]);
    assert.deepEqual(both, [true, true]);
    assert.equal(checks, 1);
    assert.equal(await checkpoint.beforeWrite(previewDatabaseSecretLogicalIds.secret), true);
    assert.equal(checks, 2);
  });

  test("a grant that arrives during an authority check must start its own check", async () => {
    let later;
    let checkpoint;
    let checks = 0;
    const run = await fixture(setup(), 1, (url) => {
      if (!url.pathname.endsWith("/iam")) return;
      if (++checks === 1) later = checkpoint.beforeWrite(second);
      else return new Response(null, { status: 403 });
    });
    checkpoint = await run.begin();
    await checkpoint.beforeWrite(first);
    assert.equal(await later, false);
    assert.equal(checks, 2);
    assert.equal(await checkpoint.beforeWrite(previewDatabaseSecretLogicalIds.secret), false);
  });

  test("accepts only the original proof and takes it once, before the first await", async () => {
    const { controller, provision, begin } = await fixture();
    assert.equal((await controller.beginFoundation(structuredClone(provision))).state, "refused");
    const [a, b] = await Promise.all([begin(), begin()]);
    assert.equal(a.state, "prepared", a.reason);
    assert.equal(b.state, "refused");
    assert.equal((await controller.recheckProvision(provision)).state, "refused");
    assert.equal(JSON.stringify(a), '{"state":"prepared"}');
  });

  test("a probe, update or altered proof cannot create a foundation", async () => {
    const { runs: [update] } = concurrentPreviews(undefined, true);
    const { controller } = update;
    const plan = await controller.prepareProvision(await controller.planRollout());
    assert.equal(plan.action, "update");
    assert.equal((await controller.beginFoundation(plan)).state, "refused");
    const { runs: [reuse] } = concurrentPreviews();
    const probe = await reuse.controller.prepareProbe(await reuse.controller.planRollout());
    assert.equal((await reuse.controller.beginFoundation(probe)).state, "refused");
    const own = await fixture();
    own.provision.rollout.image_digest = "changed";
    assert.equal((await own.begin()).state, "refused");
  });

  test("rejects foreign, repeated and parallel calls for the same resource", async () => {
    for (const wrong of ["Other", "PreviewImageRepository", null]) {
      const checkpoint = await (await fixture()).begin();
      assert.equal(await checkpoint.beforeWrite(wrong), false);
      assert.equal(await checkpoint.beforeWrite(first), false);
    }
    const checkpoint = await (await fixture()).begin();
    const attempt = checkpoint.beforeWrite(first);
    assert.equal(await checkpoint.beforeWrite(first), false);
    assert.equal(await attempt, false);
    assert.equal(await checkpoint.beforeWrite(second), false);
  });

  for (const [label, change] of [
    ["branch lease", (run) => { run.lease.acquired = false; }],
    ["approval", (run) => { run.suite.approvals.length = 0; }],
    ["demand", (run) => { run.suite.world.prs.get(1).body = "## E2E flows\n- payments\n"; }],
    ["provider binding", (run) => { run.suite.world.deployments.clear(); }],
    ["build generation", (run) => { run.candidate.entry.generation = "454"; }],
    ["repository", (run) => { run.suite.registryState.objects.delete(registryKey(run.desired)); }],
    ["image", (run) => run.loseImage()],
    ["private proof", (run) => { run.provision.rollout.image_digest = "different"; }],
    ["project", (run) => { run.suite.projectPolicy.bindings = [{
      role: "roles/viewer", members: ["serviceAccount:" + run.desired.resources.service_accounts.api],
    }]; }],
    ["deployment confirmation", (run) => run.damageProvenance("confirmation")],
    ["closure receipt", (run) => run.damageProvenance("closure")],
  ]) {
    test("losing the " + label + " stops later writes", async () => {
      const run = await fixture();
      const checkpoint = await run.begin();
      assert.equal(await checkpoint.beforeWrite(first), true);
      change(run);
      assert.equal(await checkpoint.beforeWrite(second), false);
      assert.equal(await checkpoint.beforeWrite(previewDatabaseSecretLogicalIds.secret), false);
      assert.deepEqual(run.suite.writes, []);
    });
  }

  test("cannot confirm while the last write still awaits authorization", async () => {
    const run = await fixture();
    const checkpoint = await run.begin();
    for (const id of previewFoundationLogicalIds.slice(0, -1)) {
      assert.equal(await checkpoint.beforeWrite(id), true);
    }
    const last = checkpoint.beforeWrite(previewFoundationLogicalIds.at(-1));
    const receipt = run.deploy();
    assert.equal(await checkpoint.confirm(receipt), false);
    assert.equal(await last, false);
    assert.equal(await checkpoint.confirm(receipt), false);
  });

  test("requires all writes, compares the private receipt twice, then consumes it", async () => {
    const run = await fixture();
    const checkpoint = await run.begin();
    await authorizeAll(checkpoint);
    const receipt = run.deploy();
    assert.equal(await checkpoint.confirm(receipt), true);
    assert.equal(await checkpoint.confirm(receipt), false);
    assert.equal(await checkpoint.beforeWrite(first), false);
    const missing = await fixture();
    const early = await missing.begin();
    assert.equal(await early.confirm(missing.deploy()), false);
    assert.equal(await early.beforeWrite(first), false);
  });

  for (const [label, change] of [
    ["account", (_, receipt) => { receipt.identities[first] = "109999999999999999999"; }],
    ["secret", (_, receipt) => { receipt.identities[previewDatabaseSecretLogicalIds.secret] = "2026-01-08T00:00:00Z"; }],
    ["queue", (_, receipt) => { delete receipt.identities[Object.values(previewQueueLogicalIds)[0]]; }],
    ["grant", (_, receipt) => { receipt.invoker = "AQI="; }],
    ["access", (_, receipt) => { receipt.access = "changed"; }],
    ["settings policy", (_, receipt) => { receipt.settingsAccess = "changed"; }],
    ["settings container", (_, receipt) => { delete receipt.identities[previewSettingsSecretLogicalIds.secret]; }],
    ["row", (_, receipt) => { receipt.generations[first] = "123456"; }],
    ["lease", (run) => { run.lease.acquired = false; }],
    ["deployment confirmation", (run) => run.damageProvenance("confirmation")],
    ["closure receipt", (run) => run.damageProvenance("closure")],
    ["an account policy between reads", (run) => {
      const email = run.desired.resources.service_accounts.api;
      run.sandbox.hooks.push((url) => {
        if (decodeURIComponent(url.pathname).endsWith("/" + email + ":getIamPolicy")) {
          // The first GET policy result has already been snapshotted.
          run.sandbox.queues.invokerPolicies.get(email).etag = "AQI=";
        }
      });
    }],
  ]) {
    test("refuses drift in " + label + " after the writes", async () => {
      const run = await fixture();
      const checkpoint = await run.begin();
      await authorizeAll(checkpoint);
      const receipt = run.deploy();
      change(run, receipt);
      assert.equal(await checkpoint.confirm(receipt), false);
    });
  }
});

describe("the first database pin is a continuation of one confirmed foundation", () => {
  const ready = async (onDatabase = () => {}) => {
    const run = await fixture(setup(), 1, undefined, onDatabase);
    const checkpoint = await run.begin();
    await authorizeAll(checkpoint);
    return { run, checkpoint, receipt: run.deploy() };
  };

  test("an intervening ledger generation cannot move the right to install onto a later approval",async()=>{
    const world=await ready();
    world.run.approvalRecord.generation="9991";
    assert.equal((await world.checkpoint.prepareFoundationSecrets(world.receipt)).state,"refused");
    assert.ok(!world.run.database.events.includes("connection"));
    assert.ok(!world.run.database.events.includes("write"));
  });

  test("the record installation consumes a fresh database pin and inherits only this protected dispatch", async () => {
    const {run,checkpoint,receipt} = await ready();
    const pin = await checkpoint.prepareFoundationSecrets(receipt);
    const [stage,again,services,rechecked] = await Promise.all([
      pin.beginRecord(), pin.beginRecord(), pin.beginServices(), pin.recheck(),
    ]);
    assert.equal(stage.state,"record-pending",stage.reason);
    assert.deepEqual(Object.keys(stage).sort(),
      ["approvalGeneration","beforeWrite","beginServices","claim","deploymentOrigin","state","stillCurrent"]);
    assert.ok(Object.isFrozen(stage));
    assert.ok(Object.isFrozen(stage.claim));
    assert.equal(await stage.beforeWrite("container"),true);
    assert.equal(await stage.beforeWrite("frontend"),false);
    assert.equal(stage.claim.run_id,String(run.lease.run_id));
    assert.equal(stage.claim.run_attempt,"1");
    assert.equal(stage.claim.head_sha,run.provision.approval.head_sha);
    assert.equal(stage.claim.pr_number,run.provision.approval.pr_number);
    assert.equal(stage.claim.environment_id,run.desired.environment_id);
    assert.equal(stage.approvalGeneration,run.approvalRecord.generation);
    assert.equal(stage.deploymentOrigin,"https://workspace-pr1-aaaaaa.vercel.app");
    assert.equal(await stage.stillCurrent(),true);
    assert.equal(again.state,"refused");
    assert.equal(services.state,"refused");
    assert.equal(rechecked,false);
    // Without an independently installed version and service grants, neither
    // this continuation nor a second copy can start a service.
    assert.equal((await stage.beginServices()).state,"refused");
    assert.equal((await stage.beginServices()).state,"refused");
    assert.equal(await stage.stillCurrent(),false);
  });

  for (const [label, change] of [
    ["the approval generation",({run})=>{run.approvalRecord.generation="9991";}],
    ["the request",({run})=>{run.suite.world.prs.get(1).state="closed";}],
    ["the lease",({run})=>{run.lease.run_id="424242";}],
    ["the original receipt",({receipt})=>{receipt.generations[first]="176";}],
    ["the image",({run})=>run.loseImage()],
    ["the chosen deployment",({run})=>{run.suite.approvals[0].vercel_deployment_id="dpl_Elsewhere";}],
  ]) test("a record installation stays blocked after changing " + label,async()=>{
    const world=await ready();
    const pin=await world.checkpoint.prepareFoundationSecrets(world.receipt);
    const stage=await pin.beginRecord();
    assert.equal(stage.state,"record-pending",stage.reason);
    const generation=world.run.approvalRecord.generation;
    assert.equal(await stage.stillCurrent(),true);
    change(world);
    assert.equal(await stage.stillCurrent(),false);
    world.run.approvalRecord.generation=generation;
    assert.equal(await stage.stillCurrent(),false);
    assert.equal((await stage.beginServices()).state,"refused");
  });

  test("keeps the pin private, consumes the receipt once and rechecks the verified version once", async () => {
    const { run, checkpoint, receipt } = await ready();
    const [first, other] = await Promise.all([
      checkpoint.prepareFoundationSecrets(receipt), checkpoint.prepareFoundationSecrets(receipt),
    ]);
    assert.equal(first.state, "pinned", first.reason);
    assert.deepEqual(Object.keys(first).sort(), ["beginRecord", "beginServices", "database", "recheck", "state"]);
    assert.deepEqual(first.database, {
      secretId: run.desired.environment_id + "-database",
      endpoint: run.provision.writerEndpoint, version: "1",
      neonProjectId: run.provision.approval.neon_project_id,
      neonBranchId: run.provision.approval.neon_branch_id,
    });
    assert.ok(Object.isFrozen(first.database));
    assert.equal(other.state, "refused");
    assert.equal(await checkpoint.confirm(receipt), false);
    assert.deepEqual(await Promise.all([first.recheck(), first.recheck()]), [true, false]);
    assert.equal((await first.beginServices()).state, "refused");
    const events = run.database.events;
    assert.ok(events.indexOf("connection") >= 2);
    assert.deepEqual(events.filter((event) => ["connection", "write"].includes(event)), ["connection", "write"]);
    assert.deepEqual(events.slice(-4), ["listed", "metadata", "listed", "metadata"]);
  });

  test("only the original pin can begin services, once and instead of finishing the secret initialization", async () => {
    const { checkpoint, receipt } = await ready();
    const pin = await checkpoint.prepareFoundationSecrets(receipt);
    assert.deepEqual(Object.keys(JSON.parse(JSON.stringify(pin))).sort(), ["database", "state"]);
    const [stage, duplicate, finish] = await Promise.all([pin.beginServices(), pin.beginServices(), pin.recheck()]);
    assert.equal(stage.state, "prepared");
    assert.equal(duplicate.state, "refused");
    assert.equal(finish, false);
    assert.equal(await stage.beforeWrite(previewServiceLogicalIds.api), true);
    assert.equal(await stage.beforeWrite(previewServiceLogicalIds.api), false);
    assert.equal(await stage.beforeWrite(previewServiceLogicalIds["tasks-worker"]), false);
    assert.equal(await stage.prepareProbe({}), undefined);
  });

  test("the first service checkpoint cannot accept proof for a frontend before every invoker", async () => {
    const { checkpoint, receipt } = await ready();
    const pin = await checkpoint.prepareFoundationSecrets(receipt);
    const stage = await pin.beginServices();
    assert.equal(await stage.beforeWrite(previewFrontendGrantLogicalId, {}), false);
    assert.equal(await stage.beforeWrite(previewServiceLogicalIds.api), false);
  });

  test("a changed foundation receipt consumes the pin without allowing services", async () => {
    const { checkpoint, receipt } = await ready();
    const pin = await checkpoint.prepareFoundationSecrets(receipt);
    const key = previewAccountLogicalIds.api;
    const generation = receipt.generations[key];
    receipt.generations[key] = "111111";
    assert.equal((await pin.beginServices()).state, "refused");
    receipt.generations[key] = generation;
    assert.equal((await pin.beginServices()).state, "refused");
    assert.equal(await pin.recheck(), false);
  });

  test("finishing an empty foundation leaves no authority to read a connection", async () => {
    const { run, checkpoint, receipt } = await ready();
    assert.equal(await checkpoint.confirm(receipt), true);
    assert.equal((await checkpoint.prepareFoundationSecrets(receipt)).state, "refused");
    assert.deepEqual(run.database.events, ["empty", "empty"]);
  });

  for (const [label, change] of [
    ["the receipt", ({ receipt }) => { receipt.access = "other"; }],
    ["the original preparation", ({ run }) => { run.provision.writerEndpoint = "b".repeat(64); }],
    ["a grant generation", ({ receipt }) => { receipt.generations[first] = "99"; }],
    ["the build", ({ run }) => { run.loseImage(); }],
    ["the lease", ({ run }) => { run.lease.acquired = false; }],
    ["the approval", ({ run }) => { run.suite.approvals.length = 0; }],
    ["deployment confirmation", ({ run }) => run.damageProvenance("confirmation")],
    ["closure receipt", ({ run }) => run.damageProvenance("closure")],
    ["an account", ({ run }) => {
      const account = run.desired.resources.service_accounts.api;
      run.sandbox.queues.invokerPolicies.get(account).etag = "AQI=";
    }],
  ]) {
    test("rechecks " + label + " after reading the connection and before the secret write", async () => {
      const attempt = await ready((event) => {
        if (event === "connection") change(attempt);
      });
      const { run, checkpoint, receipt } = attempt;
      assert.equal((await checkpoint.prepareFoundationSecrets(receipt)).state, "refused");
      assert.ok(run.database.events.includes("connection"));
      assert.ok(!run.database.events.includes("write"));
    });
  }

  test("creates the database, then settings exactly once before registration", async () => {
    const writes = [];
    const { checkpoint, receipt } = await ready((kind) => {
      if (kind === "write" || kind === "settings-write") writes.push(kind);
    });
    const pin = await checkpoint.prepareFoundationSecrets(receipt);
    assert.equal(pin.state, "pinned");
    assert.equal(await pin.recheck(), true);
    assert.deepEqual(writes, ["write", "settings-write"]);
  });

  for (const [label, change] of [
    ["the approval", ({run}) => { run.approvalRecord.generation = "992"; }],
    ["the settings policy", ({receipt}) => { receipt.settingsAccess = "AQI="; }],
    ["the closure evidence", ({run}) => run.damageProvenance("closure")],
  ]) {
    test("checks " + label + " again between the database and settings writes", async () => {
      let written = false;
      let changed = false;
      const attempt = await ready((kind) => {
        if (kind === "settings-write") written = true;
        if (kind === "metadata" && !changed) {
          changed = true;
          change(attempt);
        }
      });
      const { checkpoint, receipt } = attempt;
      assert.equal((await checkpoint.prepareFoundationSecrets(receipt)).state, "refused");
      assert.equal(changed, true);
      assert.equal(written, false);
    });
  }

  test("a database version changed during its own confirmation stops before settings", async () => {
    const { run, checkpoint, receipt } = await ready((kind, entry) => {
      if (kind === "metadata") entry.etag = '"another"';
    });
    assert.deepEqual(await checkpoint.prepareFoundationSecrets(receipt), {
      state: "refused",
      reason: "database-unconfirmed",
    });
    assert.ok(!run.database.settingsEvents.includes("write"));
  });

  test("rechecks the confirmed database version before writing settings", async () => {
    let databaseVersion;
    let changed = false;
    const { run, checkpoint, receipt } = await ready((kind, entry) => {
      if (kind === "metadata") databaseVersion = entry;
      // Earlier settings listings happen before the database has a version.
      if (kind === "settings-empty" && databaseVersion && !changed) {
        databaseVersion.etag = '"changed-after-confirmation"';
        changed = true;
      }
    });
    const result = await checkpoint.prepareFoundationSecrets(receipt);
    assert.equal(changed, true);
    assert.ok(!run.database.settingsEvents.includes("write"));
    assert.deepEqual(result, { state: "refused", reason: "foundation-unconfirmed" });
  });

  test("a lost settings reply consumes the continuation and cannot start services", async () => {
    let count = 0;
    const { checkpoint, receipt } = await ready(kind => {
      if (kind === "settings-write") {
        count++;
        throw new Error("transport lost");
      }
    });
    assert.deepEqual(await checkpoint.prepareFoundationSecrets(receipt), {
      state: "refused",
      reason: "settings-unconfirmed",
    });
    assert.equal((await checkpoint.prepareFoundationSecrets(receipt)).state, "refused");
    assert.equal(count, 1);
  });

  test("a replaced settings version invalidates the pinned service handoff", async () => {
    let changed = false;
    const { checkpoint, receipt } = await ready((kind, entry) => {
      if (changed && kind === "settings-listed") entry.etag = '"new-etag"';
    });
    const pin = await checkpoint.prepareFoundationSecrets(receipt);
    assert.equal(pin.state, "pinned");
    changed = true;
    assert.deepEqual(await pin.beginServices(), {
      state: "refused",
      reason: "foundation-unconfirmed",
    });
  });

  test("withholds the pin when only the pre-settings database check drifts", async () => {
    let reads = 0;
    const { checkpoint, receipt } = await ready((kind, entry) => {
      if (kind === "metadata" && ++reads === 2) {
        return Response.json({ ...entry, etag: '"different-version"' });
      }
    });
    assert.deepEqual(await checkpoint.prepareFoundationSecrets(receipt), {
      state: "refused",
      reason: "foundation-unconfirmed",
    });
    assert.equal(reads, 2);
  });

  test("an actual version that changes during service registration invalidates the pin", async () => {
    let drift = false;
    const { checkpoint, receipt } = await ready((kind, entry) => {
      if (drift && kind === "metadata") entry.etag = '"another-version-etag"';
    });
    const pinned = await checkpoint.prepareFoundationSecrets(receipt);
    assert.equal(pinned.state, "pinned");
    drift = true;
    assert.equal(await pinned.recheck(), false);
    drift = false;
    assert.equal(await pinned.recheck(), false);
  });
});

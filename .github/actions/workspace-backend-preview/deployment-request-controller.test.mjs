import assert from "node:assert/strict";
import { test } from "node:test";
import {
  prepareFrontendRequest, createRequestedFrontend,
} from "../../../packages/workspace-infrastructure/src/preview/request-preview-deployment.mjs";
import { frontendSandbox } from "./deployment-request-controller.test-utils.mjs";
import { drainReceiptKey, drainConfirmationKey } from "./drain-record.mjs";

async function review(run) {
  const proposal = await prepareFrontendRequest(run.options);
  assert.equal(proposal.state, "proposed", run.events.slice(-10).join(" "));
  assert.match(proposal.comment, /^workspace-preview-v1 sha256:[0-9a-f]{64}$/);
  assert.ok(proposal.summary.includes(run.pr.head.ref));
  assert.ok(proposal.summary.includes(run.pr.head.sha));
  run.reviews[0] = proposal.comment;
  return proposal;
}

test("only the approved PR can request its own absent deployment and inspect the reply", async () => {
  const run = frontendSandbox();
  const proposal = await review(run);
  assert.equal(run.posts.length, 0);
  assert.equal(run.storage.uploads().length, 0);
  assert.ok(!run.events.includes("approval"));
  const answer = await createRequestedFrontend(run.submit);
  assert.deepEqual(answer, { state: "requested", deployment_id: "dpl_frontend1" }, run.events.slice(-20).join(" "));
  assert.deepEqual(run.posts[0].gitSource, {
    type: "github", repoId: run.pr.head.repo.id, ref: run.pr.head.ref, sha: run.pr.head.sha,
  });
  assert.equal(run.storage.uploads().length, 2);
  const confirmed = run.storage.at(run.confirmation).live;
  const entry = JSON.parse(new TextDecoder().decode(confirmed.bytes));
  assert.equal(entry.deployment_id, answer.deployment_id);
  assert.equal(entry.intent_generation, run.storage.at(run.key).live.generation);
  assert.equal(entry.deployment_created_at,
    new Date(run.suite.world.deployments.get(answer.deployment_id).createdAt).toISOString());
  assert.equal(run.posts.length, 1);
  assert.ok(run.events.indexOf("stored") < run.events.indexOf("create"));
  assert.ok(run.events.indexOf("readback") > run.events.indexOf("create"));
  assert.doesNotMatch(JSON.stringify({ answer, proposal }), /stub-|vercel\.app|postgres/i);
  assert.ok(run.storage.at(run.key).live);
  assert.equal((await createRequestedFrontend(run.submit)).state, "unknown");
  assert.equal(run.posts.length, 1);
});

test("no request, malformed selection and a disabled mode never reach a provider", async () => {
  for (const [body, state] of [["none", "skipped"], ["none\n- admin", "refused"], ["", "refused"]]) {
    const run = frontendSandbox();
    run.pr.body = "## E2E flows\n- " + body + "\n";
    for (const action of [prepareFrontendRequest, createRequestedFrontend]) {
      assert.equal((await action(run.submit)).state, state);
      assert.deepEqual(run.events, []);
    }
  }
  const run = frontendSandbox();
  delete run.submit.env.WORKSPACE_PREVIEW_MODE;
  assert.equal((await createRequestedFrontend(run.submit)).state, "refused");
  assert.deepEqual(run.events, []);
});

test("a label alone and selected flows can request deployments independently at one head", async () => {
  const left = frontendSandbox();
  const right = frontendSandbox(2, left.storage);
  left.pr.body = "## E2E flows\n- none\n";
  left.pr.labels.push({ name: "workspace-preview" });
  right.pr.body = "## E2E flows\n- all\n";
  const [a, b] = await Promise.all([review(left), review(right)]);
  assert.notEqual(a.comment, b.comment);
  assert.match(a.summary, /none/);
  assert.match(b.summary, /all/);
  const started = await Promise.all([left, right].map(run => createRequestedFrontend(run.submit)));
  assert.deepEqual(started, [
    { state: "requested", deployment_id: "dpl_frontend1" },
    { state: "requested", deployment_id: "dpl_frontend2" },
  ]);
  assert.equal(left.posts[0].gitSource.sha, right.posts[0].gitSource.sha);
  assert.notEqual(left.posts[0].gitSource.ref, right.posts[0].gitSource.ref);
  assert.notEqual(left.key, right.key);
  assert.ok(right.storage.at(left.key).live);
  assert.ok(left.storage.at(right.key).live);
});

test("one request wins a race and a later flow edit cannot launch it again", async () => {
  const run = frontendSandbox();
  await review(run);
  const results = await Promise.all([createRequestedFrontend(run.submit), createRequestedFrontend(run.submit)]);
  assert.deepEqual(results.map(r => r.state).sort(), ["requested", "unknown"]);
  run.pr.body = "## E2E flows\n- all\n";
  assert.equal((await prepareFrontendRequest(run.options)).state, "unknown");
  assert.equal(run.posts.length, 1);
});

test("a protected approval names this exact selection and ledger", async () => {
  for (const change of [
    run => { run.reviews.length = 0; },
    run => { run.reviews[0] = "workspace-preview-v1 sha256:" + "0".repeat(64); },
    run => { run.record.generation += "1"; },
    run => { run.pr.body = "## E2E flows\n- all\n"; },
    run => { run.pr.draft = true; },
    run => { run.pr.user.type = "Bot"; },
    run => { run.submit.env.GITHUB_RUN_ATTEMPT = "2"; },
    run => { run.submit.env.GITHUB_REF_PROTECTED = "false"; },
    run => { run.submit.env.HEAD_SHA = "b".repeat(40); },
    run => { run.candidate.run.status = "completed"; },
    run => { run.candidate.run.head_sha = "d".repeat(40); },
    run => { run.lease.preview_branch = "another"; },
  ]) {
    const run = frontendSandbox();
    await review(run);
    change(run);
    assert.notEqual((await createRequestedFrontend(run.submit)).state, "requested", String(change));
    assert.deepEqual(run.posts, []);
    assert.deepEqual(run.storage.uploads(), []);
  }
});

test("a provider result cannot be inferred from an empty approval ledger", async () => {
  for (const change of [
    run => { run.hooks["branch-list"] = () => Response.json({ deployments: [], pagination: { count: 0, next: 1, prev: null } }); },
    run => { run.hooks["branch-list"] = () => new Response(null, { status: 404 }); },
    run => { run.hooks.branch = () => new Response(null, { status: 404 }); },
    run => { run.hooks.stage = () => Response.json({ items: [{ name: "some-marker" }] }); },
    run => { run.hooks.build = () => Response.json({ error: "unreadable" }); },
    run => { run.hooks.neon = () => Response.json({ branches: [{
      id: "br-other", project_id: run.options.neonProjectId, name: run.desired.branch.neon_branch_name,
      default: false, primary: false, current_state: "ready",
    }] }); },
    run => { run.suite.world.project.link.productionBranch = run.pr.head.ref; },
    run => { run.suite.add(2, "b".repeat(40)); run.suite.approvals[0].head_ref = run.pr.head.ref; },
  ]) {
    const run = frontendSandbox();
    change(run);
    assert.equal((await prepareFrontendRequest(run.options)).state, "unknown", String(change));
    assert.deepEqual(run.posts, []);
    assert.deepEqual(run.storage.uploads(), []);
  }
});

test("a record-stack object, failed record listing or record drift rules out a first deployment", async () => {
  const recordPrefix = run => "DeskohubWorkspacePreviewRecord/" + run.desired.environment_id + "/";
  const isRecord = (run, url) => url.searchParams.get("prefix") === recordPrefix(run);
  for (const [label, answer] of [
    ["record row", run => Response.json({ items: [{ name: recordPrefix(run) + "deployment-record.json" }] })],
    ["record lease", run => Response.json({ items: [{ name: recordPrefix(run) + "__lease__.json" }] })],
    ["nested record key", run => Response.json({ items: [{ name: recordPrefix(run) + "nested/row.json" }] })],
    ["foreign key", run => Response.json({ items: [{ name: "DeskohubWorkspacePreviewEnvironment/" + run.desired.environment_id + "/api.json" }] })],
    ["failed listing", () => new Response(null, { status: 403 })],
    ["partial listing", () => Response.json({ items: [], nextPageToken: "more" })],
  ]) {
    for (const at of [1, 2]) {
      const run = frontendSandbox();
      let listings = 0;
      run.hooks.stage = url => isRecord(run, url) && ++listings === at ? answer(run) : undefined;
      assert.equal((await prepareFrontendRequest(run.options)).state, "unknown", label + " " + at);
      assert.ok(listings >= at, label);
      assert.deepEqual(run.posts, []);
      assert.deepEqual(run.storage.uploads(), []);
    }
  }
  // An environment object appearing after the record listing is drift too.
  const run = frontendSandbox();
  let environment = 0;
  run.hooks.stage = url => !isRecord(run, url) && ++environment === 2
    ? Response.json({ items: [{ name: url.searchParams.get("prefix") + "api.json" }] }) : undefined;
  assert.equal((await prepareFrontendRequest(run.options)).state, "unknown");
  assert.equal(environment, 2);
  assert.deepEqual(run.posts, []);
});

test("authorization and all provider credentials have one purpose each", async () => {
  for (const token of ["approvalAccessToken", "sandboxAccessToken", "deploymentRequestToken",
    "progressAccessToken", "changeAccessToken", "vercelCreateToken"]) {
    const run = frontendSandbox();
    for (const value of [undefined, run.submit.credentials.GH_TOKEN, run.submit.credentials.VERCEL_CLIENT_SECRET]) {
      const result = await createRequestedFrontend({ ...run.submit, [token]: value });
      assert.notEqual(result.state, "requested");
      assert.deepEqual(run.events, [], token);
    }
  }
  const run = frontendSandbox();
  await review(run);
  run.submit.vercelCreateToken = "stub-minted-token";
  assert.equal((await createRequestedFrontend(run.submit)).state, "unknown");
  assert.deepEqual(run.storage.uploads(), []);
});

test("neither the journal nor an ambiguous POST can be replayed", async () => {
  for (const phase of ["stored", "create", "readback"]) {
    const run = frontendSandbox();
    await review(run);
    run.hooks[phase] = () => { throw new Error("private diagnostic"); };
    for (let i = 0; i < 2; i++) {
      const answer = await createRequestedFrontend(run.submit);
      assert.deepEqual(answer, { state: "unknown", reason: "deployment-request-unverified" });
      delete run.hooks[phase];
    }
    assert.equal(run.storage.uploads().length, 1);
    assert.equal(run.posts.length, phase === "stored" ? 0 : 1);
  }
});

test("a possible create is still unknown after readback drift or a lost review", async () => {
  for (const change of [
    run => { run.suite.world.deployments.get("dpl_frontend1").id = "dpl_another"; },
    run => { run.suite.world.deployments.get("dpl_frontend1").createdAt--; },
    run => { run.suite.world.deployments.get("dpl_frontend1").readyState = "ERROR"; },
    run => { run.suite.world.project.ssoProtection = null; },
    run => { run.record.generation += "1"; },
    run => { run.reviews.length = 0; },
    run => { run.storage.at(run.key).softDeleted.push("99"); },
    run => { run.lease.acquired = false; },
  ]) {
    const run = frontendSandbox();
    await review(run);
    run.hooks.readback = () => { change(run); };
    assert.equal((await createRequestedFrontend(run.submit)).state, "unknown", String(change));
    assert.equal(run.posts.length, 1);
    assert.equal(run.storage.uploads().length, 1);
  }
});

test("lost demand or a changed branch, project, intent or approval stops a late write", async () => {
  for (const change of [
    run => { run.lease.acquired = false; },
    run => { run.record.generation = "123"; },
    run => { run.reviews[0] = ""; },
    run => { run.pr.body = "## E2E flows\n- none\n"; },
    run => { run.pr.head.sha = "b".repeat(40); },
    run => { run.hooks.stage = () => new Response(null, { status: 404 }); },
    run => { run.hooks.neon = () => new Response(null, { status: 503 }); },
    run => { run.hooks.branch = () => new Response(null, { status: 404 }); },
    run => { run.hooks["branch-list"] = () => new Response(null, { status: 503 }); },
    run => { run.suite.world.project.rootDirectory = "apps/another"; },
    run => { run.storage.at(run.key).softDeleted.push("123"); },
    run => { run.storage.write(run.key, run.storage.at(run.key).live.bytes); },
  ]) {
    const run = frontendSandbox();
    await review(run);
    run.hooks.stored = () => { change(run); };
    assert.equal((await createRequestedFrontend(run.submit)).state, "unknown", String(change));
    assert.deepEqual(run.posts, []);
    assert.equal(run.storage.uploads().length, 1);
  }
});

test("both decisions need fresh literal permission after the last branch read", async () => {
  for (const phase of ["prepare", "send"]) {
    const run = frontendSandbox();
    await review(run);
    let allowed = true;
    run.hooks.branch = () => {
      if ((run.storage.uploads().length > 0) === (phase === "send")) allowed = false;
    };
    run.hooks.authorize = decision => {
      assert.ok(Object.isFrozen(decision));
      assert.equal(decision.head_sha, run.pr.head.sha);
      return allowed || "yes";
    };
    assert.equal((await createRequestedFrontend(run.submit)).state, "unknown");
    assert.equal(run.storage.uploads().length, phase === "send" ? 1 : 0);
    assert.deepEqual(run.posts, []);
  }
});

test("a disappeared attempt on a different commit cannot reopen the branch for first creation", async () => {
  const prior = frontendSandbox();
  const incoming = frontendSandbox(1, prior.storage);
  const head = "b".repeat(40);
  const old = prior.key.replace(prior.pr.head.sha, head);
  for (const kind of ["live", "noncurrent", "softDeleted"]) {
    const versions = prior.storage.at(old);
    if (kind === "softDeleted") versions.softDeleted.push("870");
    else if (kind === "live") versions.live = { generation: "871" };
    else versions.noncurrent.push({ generation: "872" });
    assert.equal((await prepareFrontendRequest(incoming.options)).state, "unknown", kind);
    versions.live = undefined;
    versions.softDeleted.length = versions.noncurrent.length = 0;
  }
  await review(incoming);
  incoming.hooks.stored = () => prior.storage.at(old).softDeleted.push("873") && undefined;
  assert.equal((await createRequestedFrontend(incoming.submit)).state, "unknown");
  assert.deepEqual(incoming.posts, []);
  assert.equal(incoming.storage.uploads().length, 1);
});

test("incomplete or changing request history stops a launch even with no visible deployment", async () => {
  for (const response of [
    () => Response.json({ nextPageToken: "page" }),
    () => Response.json({ items: null }),
    () => Response.json({ items: Array.from({ length: 1000 }, () => ({})) }),
    () => Response.json({ items: [{ bucket: "elsewhere", name: "unrelated", generation: "1" }] }),
    () => Response.json({ error: "unknown" }),
    () => new Response(null, { status: 404 }),
  ]) {
    const run = frontendSandbox();
    await review(run);
    run.hooks.history = url => url.searchParams.get("prefix")?.endsWith("/") ? response() : undefined;
    assert.equal((await createRequestedFrontend(run.submit)).state, "unknown");
    assert.deepEqual(run.posts, []);
    assert.deepEqual(run.storage.uploads(), []);
  }
});

test("a prior change or any rollout step on the requested commit blocks first creation", async () => {
  const { previewChangeKey } = await import("./preview-change-journal.mjs");
  const { rolloutProgressKey, rolloutProgressSteps } = await import("./rollout-progress-journal.mjs");
  const run = frontendSandbox();
  const { environment_id: env, version } = run.desired;
  const keys = [previewChangeKey(env, version.head_sha),
    ...rolloutProgressSteps.map(step => rolloutProgressKey(env, version.head_sha, step))];
  for (const key of keys) {
    const version = run.storage.at(key);
    version.softDeleted.push("700");
    assert.equal((await prepareFrontendRequest(run.options)).state, "unknown", key);
    version.softDeleted.length = 0;
  }
  assert.deepEqual(run.storage.uploads(), []);
  assert.deepEqual(run.posts, []);
});

test("after creation the readback has to be the requested id at the original instant", async () => {
  const run = frontendSandbox();
  await review(run);
  run.hooks.readback = () => {
    const deployment = run.suite.world.deployments.get("dpl_frontend1");
    deployment.createdAt += 1;
  };
  assert.equal((await createRequestedFrontend(run.submit)).state, "unknown");
  assert.equal(run.posts.length, 1);
  assert.equal(run.storage.uploads().length, 1);
});

test("the verified confirmation is written once and never reconstructed from a later discovery", async () => {
  for (const phase of ["lost", "not-sent", "became-draft", "mutated", "withdrawn", "unreadable"]) {
    const run = frontendSandbox();
    await review(run);
    let allowed = true;
    run.hooks.authorize = () => allowed;
    const confirmed = () => run.storage.at(run.confirmation).live;
    run.hooks.journal = url => {
      if (phase === "not-sent" && url.searchParams.get("name") === run.confirmation) return new Response(null, {status: 412});
    };
    run.hooks.readback = () => {
      if (phase === "became-draft") run.pr.draft = true;
      if (phase === "withdrawn") allowed = false;
    };
    run.hooks.stored = () => {
      if (!confirmed()) return;
      if (phase === "lost") throw new Error("storage reply uncertain");
      if (phase === "unreadable") {
        run.hooks.history = () => new Response(null, { status: 503 });
      }
      if (phase === "mutated") {
        const entry = JSON.parse(new TextDecoder().decode(confirmed().bytes));
        entry.deployment_id = "dpl_other";
        confirmed().bytes = new TextEncoder().encode(JSON.stringify(entry));
      }
    };
    assert.equal((await createRequestedFrontend(run.submit)).state, "unknown", phase);
    assert.ok(run.storage.at(run.key).live);
    assert.equal(Boolean(confirmed()), ["lost", "mutated", "unreadable"].includes(phase), phase);
    run.pr.draft = false;
    allowed = true;
    delete run.hooks.history;
    delete run.hooks.stored;
    assert.equal((await createRequestedFrontend(run.submit)).state, "unknown", phase);
    assert.equal(run.posts.length, 1);
    assert.equal(run.storage.uploads().length, confirmed() ? 2 : 1);
  }
});

test("orphaned or soft-deleted deployment confirmations never permit a fresh request", async () => {
  for (const same of [true, false]) {
    const run = frontendSandbox();
    const key = same ? run.confirmation : run.confirmation.replace(run.pr.head.sha, "9".repeat(40));
    const at = run.storage.at(key);
    for (const kind of ["live", "softDeleted"]) {
      if (kind === "live") at.live = { generation: "111" };
      else at.softDeleted.push("112");
      assert.equal((await prepareFrontendRequest(run.options)).state, "unknown", kind);
      assert.deepEqual(run.posts, []);
      assert.deepEqual(run.storage.uploads(), []);
      at.live = undefined;
    }
  }
});

test("the PR's closure history permanently blocks a new deployment, even between approvals", async () => {
  for (const key of [drainReceiptKey, drainConfirmationKey]) {
    const run = frontendSandbox();
    const sibling = frontendSandbox(2, run.storage);
    run.storage.at(key(sibling.desired.environment_id)).softDeleted.push("99");
    await review(run);
    run.storage.at(key(run.desired.environment_id)).softDeleted.push("98");
    assert.equal((await prepareFrontendRequest(run.options)).state, "unknown");
    assert.equal((await createRequestedFrontend(run.submit)).state, "unknown");
    assert.deepEqual(run.posts, []);
    assert.deepEqual(run.storage.uploads(), []);
  }
});

test("writing the request intent cannot outlive a new closure drain", async () => {
  const run = frontendSandbox();
  await review(run);
  run.hooks.stored = () => {
    run.storage.at(drainReceiptKey(run.desired.environment_id)).noncurrent.push({ generation: "93" });
  };
  assert.equal((await createRequestedFrontend(run.submit)).state, "unknown");
  assert.deepEqual(run.posts, []);
  assert.equal(run.storage.uploads().length, 1);
});

test("a missing or shared closure reader cannot authorize deployment", async () => {
  const run = frontendSandbox();
  await review(run);
  for (const name of ["missing", "deploymentRequestToken", "approvalAccessToken", "changeAccessToken",
    "sandboxAccessToken", "progressAccessToken", "vercelCreateToken"]) {
    const receiptAccessToken = run.submit[name];
    assert.equal((await createRequestedFrontend({ ...run.submit, receiptAccessToken })).state, "unknown", name);
  }
  assert.deepEqual(run.posts, []);
  assert.deepEqual(run.storage.uploads(), []);
});

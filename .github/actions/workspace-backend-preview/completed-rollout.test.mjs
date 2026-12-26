import assert from "node:assert/strict";
import { test } from "node:test";
import { publishedRollout } from "./completed-rollout.mjs";
import { accessToken, bucket, digest, json, sha, world } from "./drain-receipt.test-utils.mjs";
import { evidenceDigest } from "./inventory-evidence.mjs";
import { readPreviewChange, writePreviewChange } from "./preview-change-journal.mjs";
import { callbackOriginDigest, changeFor, incomingFor, successiveChangeFor } from "./preview-change-journal.test-utils.mjs";
import { approvalsOf } from "./preview-change-record.mjs";
import { finishProgress, readProgress } from "./rollout-progress.mjs";
import { rolloutProgressKey } from "./rollout-progress-journal.mjs";

const metadata = ({ url }, { live }) => {
  if (!live) return;
  const name = decodeURIComponent(url.pathname.split("/").at(-1));
  const { observed_at: timeCreated } = JSON.parse(new TextDecoder().decode(live.bytes));
  return json(200, { name, bucket, generation: live.generation, timeCreated });
};

// Populate an actual immutable journal, including every intermediate record.
// An internally consistent handoff is insufficient if it names the wrong
// publishing result, even if the build and image happen to match.
async function successiveRollouts(modify = () => {}) {
  const store = world({ hooks: { metadata } });
  const reader = {
    request: (target, init) => store.request(target, {
      ...init, headers: { ...init.headers, Authorization: "Bearer " + accessToken },
    }),
    approvalAccessToken: "synthetic-approval", sandboxAccessToken: "synthetic-provider",
    changeAccessToken: "synthetic-change", progressAccessToken: "synthetic-progress", workflowId: "321",
  };
  const chain = [];
  for (const [index, letter] of ["b", "c", "d"].entries()) {
    const desired = incomingFor(42, sha(letter));
    const previous = chain.at(-1);
    const build = { generation: String(701 + index), claim: null };
    const image = "sha256:" + digest(String(index + 4));
    const base = {
      vercel_deployment_id: "dpl_deployment" + letter,
      observed_at: new Date().toISOString(), run_id: String(802 + index),
    };
    const entry = previous ? successiveChangeFor(desired, {
      ...base, previous_head_sha: previous.approval.head_sha,
      previous_deployment_id: previous.approval.vercel_deployment_id,
      previous_image_digest: previous.image, build_generation: previous.build.generation,
      previous_publication_digest: previous.link,
    }) : changeFor(desired, base);
    modify(entry, index, chain);
    const source = { desired, request: store.request, accessToken };
    const written = await writePreviewChange({ ...source, entry, authorize: () => true });
    assert.equal(written.state, "created");
    const change = await readPreviewChange(source);
    assert.deepEqual(change.entry, entry);
    const result = {
      change, build, image, identity: digest(letter), claim: { run_id: entry.run_id, workflow_sha: entry.controller_sha },
    };
    let progress = await readProgress(source, change);
    while (progress.next) {
      progress = await finishProgress(source, progress, result, evidenceDigest([letter, progress.next]), () => true);
      assert.ok(progress);
    }
    const published = progress.completed.at(-1);
    const link = evidenceDigest({ change, published });
    const [approval] = approvalsOf(entry);
    const read = () => publishedRollout(reader, desired, approval, build);
    const record = step => store.at(rolloutProgressKey(desired.environment_id, desired.version.head_sha, step));
    chain.push({ desired, approval, read, link, record, change, published, image, build });
  }
  return chain;
}

test("prove each served commit back to the first approved rollout", async () => {
  const versions = await successiveRollouts();
  for (const [index, version] of versions.entries()) {
    const result = await version.read();
    assert.equal(result.link, version.link);
    assert.equal(result.identity, version.published.entry.identity_digest);
    assert.equal(result.image, version.image);
    assert.deepEqual(result.history.map(head => head.head_sha), ["a", "b", "c"].slice(0, index + 1).map(sha));
    // Each outgoing head keeps its own origin digest; the served one is the last change's incoming digest.
    assert.deepEqual(result.history.map(head => head.callback_origin_digest),
      ["a", "b", "c"].slice(0, index + 1).map(letter => callbackOriginDigest("42", sha(letter))));
    assert.equal(result.change.entry.callback_origin_digest, callbackOriginDigest("42", version.desired.version.head_sha));
  }
  const last = versions.at(-1);
  const proof = await last.read();
  for (const version of versions.slice(0, -1)) {
    const published = version.record("publishing").live;
    const generation = published.generation;
    published.generation = "91111771";
    assert.equal(await last.read(), undefined);
    published.generation = generation;
    const image = version.record("image");
    image.softDeleted.push({ generation: "917723" });
    assert.equal(await last.read(), undefined);
    image.softDeleted.length = 0;
    assert.deepEqual(await last.read(), proof);
  }
});

for (const [reason, change] of Object.entries({
  "a first update claiming a predecessor": (entry, index) => {
    if (index === 0) Object.assign(entry, { schema: "workspace-preview-change/v4", previous_publication_digest: digest("e") });
  },
  "a later update omitting its predecessor": (entry, index) => {
    if (index === 1) {
      entry.schema = "workspace-preview-change/v3";
      delete entry.previous_publication_digest;
    }
  },
  "a skipped publication": (entry, index, chain) => {
    if (index === 2) entry.previous_publication_digest = chain[0].link;
  },
  "a different writer's publication": (entry, index) => {
    if (index === 1) entry.previous_publication_digest = digest("8");
  },
  "a different previous build": (entry, index) => {
    if (index === 1) entry.build_generation = "931";
  },
  "a broken callback origin continuity": (entry, index) => {
    if (index === 1) entry.previous_callback_origin_digest = callbackOriginDigest("42", sha("e"));
  },
  "a substituted incoming callback origin": (entry, index) => {
    if (index === 1) entry.callback_origin_digest = callbackOriginDigest("42", sha("e"));
  },
  "an outgoing callback origin aliasing an older head": (entry, index) => {
    if (index === 1) entry.callback_origin_digest = callbackOriginDigest("42", sha("a"));
    if (index === 2) entry.previous_callback_origin_digest = callbackOriginDigest("42", sha("a"));
  },
  "a served callback origin aliasing an older head": (entry, index) => {
    if (index === 2) entry.callback_origin_digest = callbackOriginDigest("42", sha("b"));
  },
  "a different previous image": (entry, index) => {
    if (index === 1) entry.previous_image_digest = "sha256:" + digest("9");
  },
})) {
  test("refuse " + reason + " even with an intact per-head journal", async () => {
    const chain = await successiveRollouts(change);
    assert.equal(await chain.at(-1).read(), undefined);
  });
}

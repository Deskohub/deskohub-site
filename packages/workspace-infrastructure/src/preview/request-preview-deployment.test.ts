import { expect, test } from "bun:test";

const { prepareFrontendRequest, createRequestedFrontend } = await import(
  new URL("./request-preview-deployment.mjs", import.meta.url).href
);
const { frontendSandbox, publishedForPush, requestForPush } = await import(
  new URL("./request-preview-deployment.test-utils.mjs", import.meta.url).href
);
const { independentReopenings } = await import(
  new URL("./reopen-updated-preview.test-utils.mjs", import.meta.url).href
);

const refused = { state: "unknown", reason: "deployment-request-unverified" };

test("a requested push can create one frontend while its original deployment and backend stay approved", async () => {
  const { first, mock, next } = await publishedForPush();
  const approved = structuredClone(next.suite.approvals);
  const rows = structuredClone(mock.storage.objects);
  const previous = structuredClone(next.list);
  const proposal = await prepareFrontendRequest(next.options);
  expect(proposal.state).toBe("proposed");
  expect(proposal.summary).toContain(first.run.desired.version.head_sha);
  expect(proposal.summary).toContain(next.desired.version.head_sha);
  expect(proposal.summary).toContain(approved[0].vercel_deployment_id);
  next.reviews.push(proposal.comment);
  expect(await createRequestedFrontend(next.submit)).toEqual({
    state: "requested",
    deployment_id: "dpl_frontend1",
  });
  expect(next.posts).toHaveLength(1);
  expect(next.posts[0].gitSource.sha).toBe(next.desired.version.head_sha);
  expect(next.list).toEqual(previous);
  expect(next.suite.approvals).toEqual(approved);
  expect(mock.storage.objects).toEqual(rows);
  expect(first.probes).toEqual([]);
  expect(await createRequestedFrontend(next.submit)).toEqual(refused);
  expect(next.posts).toHaveLength(1);
}, 30000);

test("only the exact previous publication and a quiet stack allow the request", async () => {
  const { first, mock, next } = await publishedForPush();
  const { world } = next.suite;
  const [entry] = next.list;
  const deployment = world.deployments.get(entry.uid);
  const rows = structuredClone(mock.storage.objects);
  const proposal = await prepareFrontendRequest(next.options);
  expect(proposal.state).toBe("proposed");
  next.reviews.push(proposal.comment);
  const absent = next.list.pop();
  expect(await prepareFrontendRequest(next.options)).toEqual(refused);
  next.list.push(absent);
  deployment.public = true;
  expect(await createRequestedFrontend(next.submit)).toEqual(refused);
  deployment.public = false;
  next.list.push({ ...entry, uid: "dpl_extra" });
  expect(await prepareFrontendRequest(next.options)).toEqual(refused);
  next.list.pop();
  const late = first.run.prefix + "unexpected.json";
  mock.storage.objects.set(late, { generation: "909", text: "{}" });
  expect(await createRequestedFrontend(next.submit)).toEqual(refused);
  mock.storage.objects.delete(late);
  next.hooks.stored = () => {
    deployment.readyState = "ERROR";
  };
  expect(await createRequestedFrontend(next.submit)).toEqual(refused);
  expect(mock.storage.objects).toEqual(rows);
  expect(next.posts).toEqual([]);
  expect(next.storage.uploads()).toHaveLength(1);
}, 30000);

test("the original request can coexist with the push only at its single verified generation", async () => {
  const prior = frontendSandbox();
  prior.hooks.deploymentId = "dpl_1xaaaaaa";
  const proposal = await prepareFrontendRequest(prior.options);
  expect(proposal.state).toBe("proposed");
  prior.reviews[0] = proposal.comment;
  expect((await createRequestedFrontend(prior.submit)).state).toBe("requested");
  const { next, first } = await publishedForPush("b".repeat(40), prior.storage);
  const old = prior.storage.at(prior.key);
  const second = await prepareFrontendRequest(next.options);
  expect(second.state).toBe("proposed");
  next.reviews[0] = second.comment;
  const confirmed = prior.storage.at(prior.confirmation);
  const bytes = confirmed.live.bytes;
  const entry = JSON.parse(new TextDecoder().decode(bytes));
  for (const drift of [
    { deployment_id: "dpl_other" },
    { intent_digest: "0".repeat(64) },
    { intent_generation: "9008" },
  ]) {
    confirmed.live.bytes = new TextEncoder().encode(
      JSON.stringify({ ...entry, ...drift })
    );
    expect(await prepareFrontendRequest(next.options)).toEqual(refused);
  }
  confirmed.live.bytes = bytes;
  confirmed.softDeleted.push("919");
  expect(await prepareFrontendRequest(next.options)).toEqual(refused);
  confirmed.softDeleted.length = 0;
  const live = old.live;
  const original = live.bytes;
  const changed = JSON.parse(new TextDecoder().decode(original));
  changed.head_ref = "feat/another";
  live.bytes = new TextEncoder().encode(JSON.stringify(changed));
  expect(await prepareFrontendRequest(next.options)).toEqual(refused);
  live.bytes = original;
  old.noncurrent.push({ generation: "891" });
  expect(await prepareFrontendRequest(next.options)).toEqual(refused);
  old.noncurrent.length = 0;
  old.live = undefined;
  expect(await createRequestedFrontend(next.submit)).toEqual(refused);
  old.live = live;
  first.hooks.read = (url: URL) =>
    url.pathname.endsWith("/tasks")
      ? Response.json({ tasks: [{}] })
      : undefined;
  expect(await prepareFrontendRequest(next.options)).toEqual(refused);
  delete first.hooks.read;
  expect(next.posts).toEqual([]);
  expect((await createRequestedFrontend(next.submit)).state).toBe("requested");
  expect(next.posts).toHaveLength(1);
  expect(old.live).toBe(live);
}, 30000);

test("a later push needs the complete prior publication and cannot reuse a retained head", async () => {
  const ready = await independentReopenings("publishing");
  const stage = ready();
  const next = requestForPush(stage.prior.suite, stage.options, "c".repeat(40));
  const result = await prepareFrontendRequest(next.options);
  expect(result.state).toBe("proposed");
  next.reviews.push(result.comment);
  stage.progress("publishing").live = undefined;
  expect(await createRequestedFrontend(next.submit)).toEqual(refused);
  expect(next.posts).toEqual([]);
  const previous = ready();
  const repeated = requestForPush(
    previous.prior.suite,
    previous.options,
    "a".repeat(40)
  );
  expect(await prepareFrontendRequest(repeated.options)).toEqual(refused);
  expect(repeated.posts).toEqual([]);
  const reused = ready();
  const prefix = requestForPush(
    reused.prior.suite,
    reused.options,
    "a".repeat(16) + "f".repeat(24)
  );
  expect(await prepareFrontendRequest(prefix.options)).toEqual(refused);
  const later = ready();
  const fresh = requestForPush(
    later.prior.suite,
    later.options,
    "c".repeat(40)
  );
  const checked = await prepareFrontendRequest(fresh.options);
  expect(checked.state).toBe("proposed");
  fresh.reviews[0] = checked.comment;
  expect((await createRequestedFrontend(fresh.submit)).state).toBe("requested");
  expect(fresh.posts).toHaveLength(1);
}, 60000);

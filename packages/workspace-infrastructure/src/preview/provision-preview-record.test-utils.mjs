import assert from "node:assert/strict";
import * as Redacted from "effect/Redacted";
import { previewRecordPlan } from "@deskohub/workspace-cloud-run/preview-environment";
import { bindingFixture } from "./install-preview-binding.test-utils.mjs";
import { recordDeploymentWorld } from "./preview-record-deploy.test-utils.mjs";

export async function provisionWorld(previous = false) {
  const {
    mock,
    worlds: [first, other],
  } = await recordDeploymentWorld();
  const prior = [];
  if (previous) {
    const [empty, services] = first.phases("dpl_PreviousRecord");
    await first.create([], [empty]);
    await first.create([empty], [services]);
    prior.push(services);
  }
  mock.writes.splice(0);
  const [empty, services, frontend] = first.phases();
  const stage = await first.inspect(prior);
  assert.ok(stage);
  const { identity } = previewRecordPlan(first.prNumber, [empty]).records[0];
  const key = first.prefix + identity.logicalIds.secret + ".json";
  const history = {};
  mock.storage.intercept(({ url, method }) => {
    if (
      method === "GET" &&
      decodeURIComponent(url.pathname.split("/o/")[1] ?? "") === key &&
      history.original &&
      url.searchParams.get("generation") === history.original.generation &&
      first.rows.get(key)?.generation !== history.original.generation
    ) {
      return new Response(history.original.text, {
        headers: { "x-goog-generation": history.original.generation },
      });
    }
  });
  const reader = first.options.sandboxAccessToken;
  const sample = await bindingFixture(first.prNumber, undefined, {
    generation: undefined,
    desired: first.desired,
    deploymentId: first.id,
    reader,
    input: { request: first.request },
  });
  const { stateAccessToken, accessToken: containerAccessToken } = first.proposal([...prior, empty], stage);
  const grantAccessToken = Redacted.make("synthetic-policy-" + first.prNumber);
  const calls = [];
  const request = async (url, init) => {
    const target = new URL(url);
    const auth = new Headers(init.headers).get("authorization");
    calls.push({ method: init.method, path: target.pathname });
    if (auth === "Bearer " + Redacted.value(stateAccessToken)) return first.request(url, init);
    if (auth === "Bearer " + Redacted.value(containerAccessToken)) {
      assert.equal(target.hostname, "secretmanager.googleapis.com");
      assert.ok(!target.pathname.includes("IamPolicy"));
      return first.request(url, init);
    }
    if (auth === "Bearer " + Redacted.value(grantAccessToken)) {
      assert.ok(target.pathname.endsWith("IamPolicy"));
      const headers = new Headers(init.headers);
      headers.set("authorization", "Bearer " + Redacted.value(containerAccessToken));
      return first.request(url, { ...init, headers });
    }
    return sample.input.request(url, init);
  };
  sample.hooks.after = (phase) => {
    if (phase === "intent") history.original = structuredClone(first.rows.get(key));
  };
  const { owned: _callerOwned, ...write } = sample.write;
  const install = {
    installation: { ...write, request },
    deployments: prior,
    stage,
    stateAccessToken,
    containerAccessToken,
    grantAccessToken,
  };
  const admittedFrom = (prepared) => {
    const { versionAccessToken: _write, ...installation } = install.installation;
    return {
      installation,
      stage: prepared.stage,
      deployments: [...prior, services],
      stateAccessToken,
      grantAccessToken,
    };
  };
  return {
    first,
    other,
    mock,
    prior,
    services,
    frontend,
    sample,
    install,
    admittedFrom,
    history,
    calls,
    identity,
  };
}

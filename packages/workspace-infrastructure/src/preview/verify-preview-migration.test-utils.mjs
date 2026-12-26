import assert from "node:assert/strict";
import * as Redacted from "effect/Redacted";
import { accessToken, world } from "../../../../.github/actions/workspace-backend-preview/drain-receipt.test-utils.mjs";
import { changeFixture } from "./preview-change.test-utils.mjs";

export const connectionsFor = number => {
  const uri = suffix => Redacted.make("postgresql://neondb_owner:example@ep-pr-" + number + suffix +
    ".eu-central-1.aws.neon.tech/neondb?sslmode=require");
  return { direct: uri(""), pooled: uri("-pooler") };
};

export function migrationFixture() {
  const { mock, suite, publish, change } = changeFixture();
  const journals = world();
  const start = async number => {
    const run = await publish(number);
    const pr = suite.world.prs.get(number);
    return migrationSample(run, pr, journals);
  };
  return { mock, suite, start, journals, change };
}

export function migrationSample(run, pr, journals = world()) {
  const number = pr.number;
  const steps = [];
  const hooks = {};
  const changeAccessToken = "synthetic-handoff-read";
  const progressAccessToken = "synthetic-publication-read";
  const request = async (target,init) => {
    const url = new URL(target);
    const auth = init.headers?.Authorization;
    const change = auth === "Bearer " + changeAccessToken;
    if (change || auth === "Bearer " + progressAccessToken) {
      assert.equal(init.method, "GET");
      const prefix = url.searchParams.get("prefix");
      if (prefix) assert.ok(prefix.startsWith(change ? "preview-changes/" : "preview-rollouts/"));
      return journals.request(target, { ...init, headers: { ...init.headers, Authorization: "Bearer " + accessToken } });
    }
    steps.push([url.hostname, init.method, url.pathname]);
    return await hooks.read?.(url, init) ?? run.options.request(target, init);
  };
  const probes = [];
  const sendFrontend = async (url, init) => {
    probes.push(init.method);
    const result = await run.options.sendFrontend(url, init);
    return await hooks.probe?.(result) ?? result;
  };
  const options = { ...run.options, ...connectionsFor(number), request, sendFrontend, changeAccessToken, progressAccessToken };
  return { run, pr, steps, probes, options, hooks };
}

import assert from "node:assert/strict";
import { accessToken, timedRecordWorld } from "../../../../.github/actions/workspace-backend-preview/drain-receipt.test-utils.mjs";
import { repository } from "../../../../.github/actions/workspace-backend-preview/target.mjs";
import { requestedFlows } from "./plan-preview-e2e.test-utils.mjs";

const dispatchToken = "synthetic-actions-dispatch";
const dispatchJournalToken = "synthetic-intent-grant";
const root = "/repos/" + repository + "/";

export async function dispatchFixture(coverage, journal = timedRecordWorld()) {
  const sample = coverage ?? await requestedFlows();
  const { input, history, target } = sample;
  const branch = { name: "main", protected: true, commit: { sha: input.env.GITHUB_WORKFLOW_SHA } };
  const hooks = {};
  const view = prefix => ({ ...journal,
    uploads: () => journal.uploads().filter(call => call.url.searchParams.get("name").startsWith(prefix)),
  });
  const intents = view("preview-e2e-dispatches/"), starts = view("preview-e2e-starts/");
  const decisions = [];
  const posts = [];
  const approval = async decision => {
    decisions.push(decision);
    if (hooks.approve) return hooks.approve(decision, decisions.length);
    return true;
  };
  const request = async (target,init) => {
    const url = new URL(target);
    const auth = init.headers?.Authorization;
    if (auth === "Bearer " + dispatchJournalToken) {
      assert.equal(url.host, "storage.googleapis.com");
      const name = url.searchParams.get("prefix") ?? url.searchParams.get("name");
      const key = name ?? decodeURIComponent(url.pathname.split("/o/")[1] ?? "");
      const starting = key.startsWith("preview-e2e-starts/");
      if (key) assert.ok(starting || key.startsWith("preview-e2e-dispatches/"));
      const answer = await journal.request(target,{
        ...init, headers: { ...init.headers, Authorization: "Bearer " + accessToken },
      });
      if (starting) {
        if (init.method === "POST") return await hooks.started?.() ?? answer;
        return await hooks.startRead?.(url) ?? answer;
      }
      if (init.method === "POST") return await hooks.stored?.() ?? answer;
      return await hooks.journalRead?.(url) ?? answer;
    }
    if (url.hostname === "api.github.com" && url.pathname === root + "branches/main") {
      assert.equal(init.method, "GET");
      return await hooks.branch?.() ?? Response.json(branch);
    }
    if (auth !== "Bearer " + dispatchToken) return input.request(target,init);
    assert.equal(url.href, "https://api.github.com" + root + "actions/workflows/987/dispatches");
    assert.equal(init.method,"POST");
    const body = JSON.parse(init.body);
    posts.push(body);
    const answer = await hooks.send?.(body);
    if (answer) return answer;
    const { run } = history.make({ state: "running", flows: body.inputs.flows });
    const now = new Date().toISOString().slice(0,19) + "Z";
    run.created_at = run.run_started_at = run.updated_at = now;
    await hooks.sent?.(run);
    return Response.json({
      workflow_run_id: run.id, run_url: "https://api.github.com" + root + "actions/runs/" + run.id,
      html_url: "https://github.com/" + repository + "/actions/runs/" + run.id,
    });
  };
  const options = { ...input, request, dispatchToken, dispatchJournalToken, authorizeDispatch:approval };
  const saved = records => (index = 0) => {
    const name = records.uploads()[index].url.searchParams.get("name");
    const stored = journal.at(name);
    return { name, stored, entry: JSON.parse(new TextDecoder().decode(stored.live.bytes)) };
  };
  return { ...sample, options, target, branch, dispatchHooks:hooks, journal: intents, starts, journalStore: journal,
    decisions, posts, record: saved(intents), started: saved(starts) };
}

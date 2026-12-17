import { expect, test } from "bun:test";
import {
  previewAdmissionGrants,
  previewPublishingLogicalIds,
  previewQueueTopics,
  previewServiceLogicalIds,
} from "@deskohub/workspace-cloud-run/preview-environment";
import { applyPreviewReopening } from "./preview-reopening";

const { closedUpdate } = await import(
  new URL("./preview-reopening.test-utils.mjs", import.meta.url).href
);

test("restore each admission grant and only then the publishers after updating all services", async () => {
  const { sample, input, entry, decisions, writes, live, prior } =
    await closedUpdate();
  let pins = sample.stage.generations;
  const services = Object.values(previewServiceLogicalIds);
  const other = [...prior.mock.storage.objects].filter(
    ([key]) => !key.startsWith(prior.run.prefix)
  );
  for (const [step, additions] of [
    ["api-access", [previewAdmissionGrants.api.logicalId]],
    ["frontend-access", [previewAdmissionGrants.frontend.logicalId]],
    ["publishing", previewPublishingLogicalIds],
  ] as const) {
    const from = writes.length;
    const start = input(step, pins);
    const changed = await applyPreviewReopening(start);
    expect(changed, step).toBeDefined();
    if (!changed) return;
    const next = changed.generations;
    expect(Object.keys(next).sort()).toEqual(
      [...Object.keys(pins), ...additions].sort()
    );
    expect(writes.length - from).toBe(additions.length);
    expect(
      decisions
        .slice(from)
        .map((d: { logicalId: string }) => d.logicalId)
        .sort()
    ).toEqual([...additions].sort());
    for (const d of decisions.slice(from)) {
      expect(d.held).toBe(true);
      expect(await d.owned()).toBe(false);
      expect(entry(d.logicalId).generation).toBe(next[d.logicalId]);
      expect(JSON.parse(entry(d.logicalId).text).status).toBe("created");
    }
    for (const id of services) {
      expect(JSON.parse(entry(id).text).status).toBe("updated");
      expect(entry(id).generation).toBe(next[id]);
    }
    if ("policyEtag" in changed) {
      expect(changed.policyEtag).not.toBe(start.policyEtag);
    } else {
      for (const topic of previewQueueTopics)
        expect(changed.queuePolicies[topic]).not.toBe(
          start.queuePolicies[topic]
        );
    }
    expect(live("api").policy.bindings.length).toBe(1);
    expect(
      [...prior.mock.storage.objects].filter(
        ([key]) => !key.startsWith(prior.run.prefix)
      )
    ).toEqual(other);
    expect(entry("__lease__")).toBeUndefined();
    const sent = writes.length;
    expect(await applyPreviewReopening(start)).toBeUndefined();
    expect(writes).toHaveLength(sent);
    expect(
      entry("__lease__"),
      "a refused replay must release its own lease"
    ).toBeUndefined();
    pins = next;
  }
}, 90000);

test("every admission and publishing step needs the expected rows and fresh permission under its own lease", async () => {
  const { branchReopening } = await import(
    new URL("./preview-reopening.test-utils.mjs", import.meta.url).href
  );
  const scenario = await closedUpdate();
  let pins = scenario.sample.stage.generations;
  for (const step of ["api-access", "frontend-access", "publishing"]) {
    const reset = branchReopening(scenario);
    for (const kind of [
      "wrong-step",
      "bad-permission",
      "forbidden",
      "rejected",
      "stale",
      "stale-service",
      "plan",
      "lease",
      "sibling",
      "drift",
      "policy",
      "conflict",
      "lost",
    ]) {
      const { actions, entry, input, writes, decisions, mutations, prior } =
        reset();
      const request = input(step, pins);
      const id = previewServiceLogicalIds["tasks-worker"];
      const original = entry(id);
      const lease = prior.run.prefix + "__lease__.json";
      const other = structuredClone(
        [...prior.mock.storage.objects].filter(
          ([key]) => !key.startsWith(prior.run.prefix)
        )
      );
      if (kind === "wrong-step")
        request.step = step === "api-access" ? "frontend-access" : "api-access";
      if (kind === "sibling")
        request.bindings = {
          ...request.bindings,
          approval: { ...request.bindings.approval, pr_number: "2" },
        };
      if (kind === "bad-permission") delete request.authorize;
      if (kind === "stale")
        request.generations = { ...pins, [id]: "918273645" };
      if (kind === "stale-service") {
        original.text = JSON.stringify({
          ...JSON.parse(original.text),
          status: "created",
        });
      }
      if (kind === "plan") {
        const row = JSON.parse(original.text);
        row.props.labels = { ...row.props.labels, extra: "unexpected" };
        original.text = JSON.stringify(row);
      }
      if (kind === "policy") {
        if (step === "publishing")
          request.queuePolicies = Object.fromEntries(
            previewQueueTopics.map((topic) => [topic, "ICAg"])
          );
        else request.policyEtag = "ICAg";
      }
      actions.allow = async () => {
        if (kind === "forbidden") return 1;
        if (kind === "rejected") throw new Error("declined");
        if (kind === "lease") prior.mock.storage.objects.delete(lease);
        if (kind === "drift") original.generation = "918273645";
        return true;
      };
      actions.write = async () => {
        if (kind === "lost") throw new Error("no reply");
        if (kind === "conflict") return new Response(null, { status: 409 });
      };
      expect(
        await applyPreviewReopening(request),
        step + " " + kind
      ).toBeUndefined();
      const sent = kind === "conflict" || kind === "lost";
      const early = [
        "wrong-step",
        "bad-permission",
        "stale",
        "stale-service",
        "plan",
        "sibling",
        "policy",
      ].includes(kind);
      expect(writes.length, step + " " + kind).toBe(sent ? 1 : 0);
      if (early) {
        expect(decisions, step + " " + kind).toEqual([]);
        expect(mutations, step + " " + kind).toEqual([]);
      } else {
        expect(decisions.length, step + " " + kind).toBeGreaterThan(0);
        for (const decision of decisions)
          expect(await decision.owned()).toBe(false);
        expect(await applyPreviewReopening(request)).toBeUndefined();
        expect(writes).toHaveLength(sent ? 1 : 0);
      }
      expect(
        [...prior.mock.storage.objects].filter(
          ([key]) => !key.startsWith(prior.run.prefix)
        )
      ).toEqual(other);
    }
    const { input, decisions } = reset();
    const request = input(step, pins);
    const started = applyPreviewReopening(request);
    request.step = "unknown";
    request.bindings = {};
    request.authorize = async () => false;
    const changed = await started;
    expect(changed, step).toBeDefined();
    if (!changed) return;
    for (const decision of decisions)
      expect(await decision.owned()).toBe(false);
    pins = changed.generations;
  }
}, 120000);

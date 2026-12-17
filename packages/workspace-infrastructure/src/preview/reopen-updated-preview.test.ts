import { expect, test } from "bun:test";
import {
  previewAdmissionGrants,
  previewPublishingLogicalIds,
  previewRolloutOrder,
} from "@deskohub/workspace-cloud-run/preview-environment";

const { reopenUpdatedPreview, verifyUpdatedPreview } = await import(
  new URL("./reopen-updated-preview.mjs", import.meta.url).href
);

const { afterMoves, independentReopenings } = await import(
  new URL("./reopen-updated-preview.test-utils.mjs", import.meta.url).href
);
const stepOrder = ["api-access", "frontend-access", "publishing"] as const;

test("prove the incoming frontend through the updated API before and after restoring queue access", async () => {
  const {
    options,
    readonly,
    sample,
    events,
    decisions,
    expiry,
    probes,
    writes,
    prior,
    entry,
    progress,
    live,
    mutations,
    patches,
  } = await afterMoves();
  const other = structuredClone(
    [...prior.mock.storage.objects].filter(
      ([key]) => !key.startsWith(prior.run.prefix)
    )
  );
  const next = sample.evidence.next.bindings;
  expect(await verifyUpdatedPreview(readonly)).toMatchObject({
    state: "unknown",
  });
  expect(writes).toHaveLength(0);
  for (const step of stepOrder) {
    const count = events.length;
    const assertions = decisions.length;
    expect(await reopenUpdatedPreview(options), step).toEqual({
      state: "access-restored",
      step,
    });
    expect(progress(step).live).toBeDefined();
    const add = step === "publishing" ? previewPublishingLogicalIds.length : 1;
    expect(events.slice(count)).toEqual([
      ...(step === "publishing" ? ["probe"] : []),
      ...Array(add).fill("policy"),
      ...(step === "api-access" ? [] : ["probe"]),
      "record",
    ]);
    expect(decisions.length - assertions).toBeGreaterThanOrEqual(add);
    for (const action of decisions.slice(assertions)) {
      expect(action).toMatchObject({
        step,
        environment_id: next.rollout.environment_id,
        head_sha: next.approval.head_sha,
        deployment_id: next.approval.vercel_deployment_id,
        previous_head_sha: sample.evidence.change.entry.previous_head_sha,
        previous_deployment_id:
          sample.evidence.change.entry.previous_deployment_id,
        change_generation: sample.evidence.change.generation,
        build_generation: next.rollout.build_generation,
      });
      expect(JSON.stringify(action)).not.toContain("://");
    }
    expect(live("api").policy.bindings.length).toBe(1);
    expect(!!entry(previewAdmissionGrants.frontend.logicalId)).toBe(
      step !== "api-access"
    );
  }
  const issued = decisions.length;
  const changed = mutations.length;
  const sent = writes.length;
  expect(await verifyUpdatedPreview(readonly)).toEqual({ state: "updated" });
  expect(await reopenUpdatedPreview(options)).toEqual({ state: "updated" });
  expect(decisions).toHaveLength(issued);
  expect(expiry.length).toBeGreaterThanOrEqual(issued);
  for (const probe of probes)
    expect(probe).toMatchObject({ method: "GET", matches: true });
  expect(mutations).toHaveLength(changed);
  expect(writes).toHaveLength(sent);
  expect(patches.map(({ role }: { role: string }) => role)).toEqual(
    previewRolloutOrder
  );
  expect(
    [...prior.mock.storage.objects].filter(
      ([key]) => !key.startsWith(prior.run.prefix)
    )
  ).toEqual(other);
}, 120000);

test("the API stays closed on stale evidence or a previous frontend that may still hold access", async () => {
  const initial = await independentReopenings();
  const ok = initial();
  expect(await reopenUpdatedPreview(ok.options)).toEqual({
    state: "access-restored",
    step: "api-access",
  });
  for (const kind of [
    "lease",
    "approval",
    "progress",
    "generation",
    "publisher",
    "untrusted",
    "expiry",
    "truthy",
    "missing",
    "head",
    "task",
    "legacy-revision",
    "uncertain",
    "lost-approval",
    "lost-stop",
    "lost-expiry",
    "lost-lease",
    "stale-queue",
  ]) {
    const {
      options,
      progress,
      now,
      live,
      entry,
      writes,
      prior,
      old,
      backlog,
      decisions,
      probes,
    } = initial();
    if (kind === "lease") prior.run.lease.acquired = false;
    if (kind === "approval")
      options.progressAccessToken = options.approvalAccessToken;
    if (kind === "progress") progress("api").softDeleted.push("988");
    if (kind === "generation")
      live("scheduler-worker").service.generation = "1";
    if (kind === "publisher") prior.interventions.stopped = () => false;
    if (kind === "untrusted")
      options.env = { ...options.env, GITHUB_RUN_ATTEMPT: "2" };
    if (kind === "expiry") now.expired = () => 1;
    if (kind === "truthy") now.allow = () => "yes";
    if (kind === "missing") delete options.authorizeReopening;
    if (kind === "head") prior.pr.head.sha = "c".repeat(40);
    if (kind === "task") backlog(true);
    const historical = structuredClone(old);
    if (kind === "legacy-revision") old.clear();
    if (kind === "uncertain")
      now.write = () => {
        throw new Error("ambiguous response");
      };
    let interrupted = false;
    now.during = (url: URL) => {
      if (
        interrupted ||
        !entry(previewAdmissionGrants.api.logicalId) ||
        !url.pathname.endsWith("/approvals")
      )
        return;
      interrupted = true;
      if (kind === "lost-approval") now.allow = () => false;
      if (kind === "lost-stop") prior.interventions.stopped = () => false;
      if (kind === "lost-expiry") now.expired = () => false;
      if (kind === "lost-lease") prior.run.lease.acquired = false;
      if (kind === "stale-queue") backlog(true);
    };
    expect(await reopenUpdatedPreview(options), kind).toMatchObject({
      state: "unknown",
    });
    expect(writes.length, kind).toBe(kind === "uncertain" ? 1 : 0);
    expect(probes).toEqual([]);
    expect(progress("api-access").live).toBeUndefined();
    expect(live("api").policy.bindings).toEqual([]);
    if (kind.startsWith("lost-") || kind === "stale-queue")
      expect(interrupted, kind).toBe(true);
    if (kind === "uncertain") {
      expect(decisions.length).toBeGreaterThan(0);
      expect(await reopenUpdatedPreview(options)).toMatchObject({
        state: "unknown",
      });
      expect(writes).toHaveLength(1);
    }
    for (const [key, value] of historical) old.set(key, value);
  }
}, 120000);

test("the incoming frontend must pass its own probe before queue permissions return", async () => {
  const initial = await independentReopenings("api-access");
  for (const kind of [
    "expired",
    "frontend-denied",
    "wrong",
    "response",
    "after",
    "moved",
  ]) {
    const { options, progress, now, live, entry, writes, prior, probes } =
      initial();
    if (kind === "expired") now.expired = () => false;
    if (kind === "frontend-denied")
      now.allow = (permission: { logical_id: string }) =>
        !permission.logical_id;
    if (kind === "wrong")
      now.probe = () => Response.json({ generation: "unrelated" });
    if (kind === "response")
      now.probe = () => {
        throw new Error("no reply");
      };
    if (kind === "after" || kind === "moved")
      now.probe = async (
        url: string,
        init: RequestInit,
        frontend: { sendFrontend: typeof fetch }
      ) => {
        const answer = await frontend.sendFrontend(url, init);
        if (kind === "after") now.allow = () => false;
        if (kind === "moved") live("tasks-worker").service.etag = '"moved"';
        return answer;
      };
    const began = kind !== "expired" && kind !== "frontend-denied";
    expect(await reopenUpdatedPreview(options), kind).toMatchObject({
      state: "unknown",
    });
    expect(writes.length, kind).toBe(began ? 1 : 0);
    expect(probes.length, kind).toBe(began ? 1 : 0);
    expect(progress("frontend-access").live).toBeUndefined();
    for (const id of previewPublishingLogicalIds)
      expect(entry(id)).toBeUndefined();
    expect(await reopenUpdatedPreview(options), kind).toMatchObject({
      state: "unknown",
    });
    expect(writes.length).toBe(began ? 1 : 0);
    expect(prior.run.lease.acquired).toBe(true);
  }
}, 120000);

test("failed, partial or unconfirmed publishing cannot advance or replay", async () => {
  const initial = await independentReopenings("frontend-access");
  for (const kind of [
    "failed",
    "stopped",
    "changed",
    "stale",
    "revoked",
    "lost",
    "partial",
    "after",
    "progress",
  ]) {
    const { options, progress, now, live, writes, prior, probes, readonly } =
      initial();
    now.probe = async (
      url: string,
      init: RequestInit,
      frontend: { sendFrontend: typeof fetch }
    ) => {
      if (kind === "failed" || (kind === "after" && probes.length === 2))
        return new Response(null, { status: 403 });
      const answer = await frontend.sendFrontend(url, init);
      if (kind === "stopped") prior.interventions.stopped = () => false;
      if (kind === "changed") live("api").service.etag = '"replaced"';
      return answer;
    };
    if (kind === "revoked" || kind === "partial")
      now.allow = (permission: { logical_id: string }) =>
        !permission.logical_id || (kind === "partial" && writes.length === 0);
    if (kind === "lost")
      now.write = () => {
        throw new Error("lost reply");
      };
    if (kind === "stale") progress("frontend-access").softDeleted.push("988");
    if (kind === "progress")
      now.during = (url: URL, init: RequestInit) => {
        if (
          init.method === "POST" &&
          url.searchParams.get("name")?.endsWith("/publishing.json")
        )
          return new Response(null, { status: 412 });
      };
    expect(await reopenUpdatedPreview(options), kind).toMatchObject({
      state: "unknown",
    });
    expect(progress("publishing").live, kind).toBeUndefined();
    let sent = 0;
    if (["lost", "partial"].includes(kind)) sent = 1;
    if (["after", "progress"].includes(kind))
      sent = previewPublishingLogicalIds.length;
    expect(writes.length, kind).toBe(sent);
    expect(await verifyUpdatedPreview(readonly), kind).toMatchObject({
      state: "unknown",
    });
    if (sent) {
      expect(await reopenUpdatedPreview(options), kind).toMatchObject({
        state: "unknown",
      });
      expect(writes.length).toBe(sent);
    }
  }
}, 160000);

test("readiness uses fresh rollout evidence and a live protected proof, without restoring another grant", async () => {
  const initial = await independentReopenings("publishing");
  for (const kind of [
    "valid",
    "missing",
    "rehomed",
    "origin",
    "last",
    "expiry",
    "old",
    "invoker",
    "rollback",
    "replay",
    "head",
    "task",
  ]) {
    const {
      readonly,
      options,
      progress,
      now,
      live,
      writes,
      prior,
      probes,
      old,
      mutations,
      backlog,
    } = initial();
    const historical = structuredClone(old);
    if (kind === "missing") delete readonly.sendFrontend;
    if (kind === "rehomed")
      live("tasks-worker").service.uid = live("scheduler-worker").service.uid;
    if (kind === "origin")
      now.probe = () =>
        new Response(null, {
          status: 302,
          headers: { Location: "https://example.test/" },
        });
    if (kind === "last")
      now.probe = async (
        url: string,
        init: RequestInit,
        frontend: { sendFrontend: typeof fetch }
      ) => {
        const answer = await frontend.sendFrontend(url, init);
        progress("api").softDeleted.push("988");
        return answer;
      };
    if (kind === "expiry") now.expired = () => false;
    if (kind === "old") old.clear();
    if (kind === "invoker") live("api").policy.bindings = [];
    if (kind === "rollback") live("api").service.generation = "1";
    if (kind === "replay") {
      const current = progress("publishing");
      current.noncurrent.push(current.live.generation);
      current.live.generation = "67123";
    }
    if (kind === "head") prior.pr.head.sha = "c".repeat(40);
    if (kind === "task") backlog(true);
    const answer = await verifyUpdatedPreview(readonly);
    expect(answer.state, kind).toBe(kind === "valid" ? "updated" : "unknown");
    if (kind === "last" || kind === "valid") expect(probes).toHaveLength(1);
    if (["rehomed", "invoker", "rollback", "old", "head"].includes(kind)) {
      expect(await reopenUpdatedPreview(options), kind).toMatchObject({
        state: "unknown",
      });
    }
    expect(mutations, kind).toEqual([]);
    expect(writes, kind).toEqual([]);
    for (const [key, value] of historical) old.set(key, value);
  }
}, 150000);

import { expect, test } from "bun:test";
import { previewRolloutOrder } from "@deskohub/workspace-cloud-run/preview-environment";

const load = () =>
  Promise.all([
    import(new URL("./move-preview-services.mjs", import.meta.url).href),
    import(
      new URL("./move-preview-services.test-utils.mjs", import.meta.url).href
    ),
  ]);

test("move only the next protected role and prove the closed API stays closed throughout", async () => {
  const [
    { moveNextPreviewService, verifyMovedPreviewServices },
    { publishedChange },
  ] = await load();
  const {
    options,
    next,
    prior,
    row,
    live,
    patches,
    permissions,
    progress,
    old,
    mutations,
  } = await publishedChange();
  expect((await verifyMovedPreviewServices(options)).state).toBe("unknown");
  const before = structuredClone(prior.mock.storage.objects);
  for (const [index, role] of previewRolloutOrder.entries()) {
    const item = JSON.parse(row(role).text);
    const pinned = live(role).service.etag;
    expect(item.status).toBe("created");
    const result = await moveNextPreviewService({
      ...options,
      role: "api",
      through: "api",
      generations: {},
      bindings: {},
    });
    expect(result).toEqual({ state: "service-updated", role });
    expect(patches.map((item: { role: string }) => item.role)).toEqual(
      previewRolloutOrder.slice(0, index + 1)
    );
    expect(patches[index].body.etag).toBe(pinned);
    expect(old.size).toBe(index + 1);
    expect(progress(role).live).toBeDefined();
    expect(permissions.at(-1)).toMatchObject({
      role,
      head_sha: prior.desired.version.head_sha,
      previous_head_sha: prior.previous.version.head_sha,
      image_digest: next.rollout.image_digest,
      build_generation: next.rollout.build_generation,
    });
    expect(live("api").policy.bindings ?? []).toEqual([]);
    expect(Object.keys(live("tasks-worker").policy.bindings)).toHaveLength(1);
    expect(Object.keys(live("scheduler-worker").policy.bindings)).toHaveLength(
      1
    );
    for (const [position, name] of previewRolloutOrder.entries()) {
      const changed = position <= index;
      const persisted = JSON.parse(row(name).text);
      expect(persisted.status).toBe(changed ? "updated" : "created");
      expect(persisted.old).toBeUndefined();
      expect(live(name).service.traffic[0].tag).toBe(
        (changed ? prior.desired : prior.previous).version.revision_tag
      );
    }
  }
  expect(
    await verifyMovedPreviewServices({
      ...options,
      authorizeServiceChange: undefined,
    })
  ).toEqual({ state: "services-updated" });
  expect(await moveNextPreviewService(options)).toEqual({
    state: "services-updated",
  });
  expect(patches).toHaveLength(previewRolloutOrder.length);
  expect(mutations).toHaveLength(2 * previewRolloutOrder.length);
  for (const [key, value] of before) {
    if (!mutations.includes(key))
      expect(prior.mock.storage.objects.get(key)).toEqual(value);
  }
}, 120000);

test("neither a lost stop nor changed evidence can move the tasks worker", async () => {
  const [{ moveNextPreviewService }, { independentMoves }] = await load();
  const fresh = await independentMoves();
  for (const kind of [
    "permission",
    "truthy",
    "head",
    "late-task",
    "lease",
    "image-record",
    "image-identity",
    "progress-gap",
    "database",
    "policy",
    "etag",
    "late-permission",
    "late-stop",
  ]) {
    const {
      prior,
      options,
      hooks,
      patches,
      mutations,
      live,
      backlog,
      progress,
      journal,
    } = fresh();
    let allowed = true;
    let stopped = true;
    let changed = false;
    const setFault = () => {
      changed = true;
      if (kind === "permission") allowed = false;
      if (kind === "head") prior.pr.head.sha = "c".repeat(40);
      if (kind === "late-task") backlog(true);
      if (kind === "lease") prior.run.lease.acquired = false;
      if (kind === "image-record") progress("image").softDeleted.push("848");
      if (kind === "image-identity") journal.live.generation = "883211";
      if (kind === "progress-gap") progress("api").softDeleted.push("445");
      if (kind === "database")
        live("api").service.template.containers[0].env = [];
      if (kind === "policy") live("api").policy.etag = "CAQ=";
      if (kind === "etag") live("scheduler-worker").service.etag = '"other"';
    };
    hooks.approve = () => {
      if ((!changed && !kind.startsWith("late-")) || kind === "late-task")
        setFault();
      return kind === "truthy" ? 1 : allowed;
    };
    hooks.during = (url: URL) => {
      if (!mutations.length || !url.pathname.endsWith("/approvals")) return;
      if (kind === "late-permission") {
        allowed = false;
        changed = true;
      }
      if (kind === "late-stop") {
        stopped = false;
        changed = true;
      }
    };
    const source = { ...options, verifyPublishersStopped: async () => stopped };
    const result = await moveNextPreviewService(source);
    expect(changed, kind).toBe(true);
    expect(result.state, kind).toBe("unknown");
    expect(patches, kind).toEqual([]);
    if (!kind.startsWith("late-")) expect(mutations, kind).toEqual([]);
    expect(progress("tasks-worker").live, kind).toBeUndefined();
  }
}, 120000);

test("a lost response, drift or failed proof can never repeat the same service write", async () => {
  const [{ moveNextPreviewService }, { independentMoves }] = await load();
  const fresh = await independentMoves();
  for (const kind of [
    "reply",
    "retained",
    "grant",
    "lease",
    "missing-at-readback",
    "record-failed",
    "record-lost",
  ]) {
    const { options, prior, hooks, patches, live, old, progress } = fresh();
    hooks.patched = () => {
      if (kind === "reply") throw new Error("uncertain");
      if (kind === "retained") old.clear();
      if (kind === "grant") live("api").policy.etag = "AQo=";
      if (kind === "lease") prior.run.lease.acquired = false;
      if (kind === "missing-at-readback")
        live("tasks-worker").service.etag = "";
    };
    let tried = 0;
    const request = async (url: string, init: RequestInit) => {
      const name = new URL(url).searchParams.get("name");
      if (name?.endsWith("/tasks-worker.json") && init.method === "POST") {
        tried++;
        if (kind === "record-failed")
          return new Response(null, { status: 500 });
        const answer = await options.request(url, init);
        if (kind === "record-lost") throw new Error("lost");
        return answer;
      }
      return options.request(url, init);
    };
    expect(
      (await moveNextPreviewService({ ...options, request })).state,
      kind
    ).toBe("unknown");
    expect(
      patches.map((event: { role: string }) => event.role),
      kind
    ).toEqual(["tasks-worker"]);
    prior.run.lease.acquired = true;
    if (kind === "record-lost") {
      expect(progress("tasks-worker").live).toBeDefined();
      expect((await moveNextPreviewService(options)).role).toBe(
        "scheduler-worker"
      );
    } else {
      expect(progress("tasks-worker").live, kind).toBeUndefined();
      expect((await moveNextPreviewService(options)).state, kind).toBe(
        "unknown"
      );
    }
    expect(
      patches.filter(
        (event: { role: string }) => event.role === "tasks-worker"
      ),
      kind
    ).toHaveLength(1);
    expect(tried).toBe(kind.startsWith("record-") ? 1 : 0);
  }
}, 120000);

test("the final runtime lookup cannot outlive service approval or a quiet branch", async () => {
  const [{ moveNextPreviewService }, { independentMoves }] = await load();
  const fresh = await independentMoves();
  for (const kind of [
    "permission",
    "publisher",
    "work",
    "head",
    "next role",
    "journal",
  ]) {
    const {
      prior,
      options,
      hooks,
      patches,
      mutations,
      live,
      backlog,
      progress,
    } = fresh();
    let allowed = true;
    let stopped = true;
    let changed = false;
    let underLease = false;
    hooks.approve = () => {
      if (mutations.length) underLease = true;
      return allowed;
    };
    hooks.during = (url: URL) => {
      if (
        !underLease ||
        changed ||
        url.hostname !== "iam.googleapis.com" ||
        !decodeURIComponent(url.pathname).startsWith(
          "/v1/projects/-/serviceAccounts/"
        )
      )
        return;
      changed = true;
      if (kind === "permission") allowed = false;
      if (kind === "publisher") stopped = false;
      if (kind === "work") backlog(true);
      if (kind === "head") prior.pr.head.sha = "c".repeat(40);
      if (kind === "next role")
        live("scheduler-worker").service.etag = '"simultaneous-change"';
      if (kind === "journal") progress("image").softDeleted.push("99");
    };
    const result = await moveNextPreviewService({
      ...options,
      verifyPublishersStopped: async () => stopped,
    });
    expect(changed, kind).toBe(true);
    expect(result.state, kind).toBe("unknown");
    expect(patches, kind).toEqual([]);
    expect(progress("tasks-worker").live, kind).toBeUndefined();
  }
}, 120000);

test("a later protected run needs its own review before moving the next role", async () => {
  const [
    { moveNextPreviewService, verifyMovedPreviewServices },
    { publishedChange },
  ] = await load();
  const { freshChangeReader } = await import(
    new URL("./preview-change-handoff.test-utils.mjs", import.meta.url).href
  );
  const scenario = await publishedChange();
  const { options, progress, patches, permissions, mutations, prior } =
    scenario;
  expect(await moveNextPreviewService(options)).toEqual({
    state: "service-updated",
    role: "tasks-worker",
  });
  const worker = structuredClone(progress("tasks-worker").live);
  const mark = mutations.length;
  const fresh = await freshChangeReader({ current: prior, readOnly: options });
  expect((await moveNextPreviewService(fresh.options)).state).toBe("unknown");
  expect(mutations).toHaveLength(mark);
  fresh.review();
  expect((await moveNextPreviewService(options)).state).toBe("unknown");
  expect(mutations).toHaveLength(mark);
  expect(await moveNextPreviewService(fresh.options)).toEqual({
    state: "service-updated",
    role: "scheduler-worker",
  });
  expect(permissions.at(-1)).toMatchObject({
    environment_id: prior.desired.environment_id,
    head_sha: prior.desired.version.head_sha,
    role: "scheduler-worker",
    previous_generation: worker.generation,
    run_id: fresh.options.env.GITHUB_RUN_ID,
    controller_sha: fresh.options.env.GITHUB_WORKFLOW_SHA,
  });
  const granted = progress("tasks-worker");
  const actual = JSON.parse(new TextDecoder().decode(worker.bytes));
  granted.live.bytes = new TextEncoder().encode(
    JSON.stringify({ ...actual, run_id: fresh.options.env.GITHUB_RUN_ID })
  );
  expect((await moveNextPreviewService(fresh.options)).state).toBe("unknown");
  expect(patches).toHaveLength(2);
  granted.live = worker;
  expect(await moveNextPreviewService(fresh.options)).toEqual({
    state: "service-updated",
    role: "api",
  });
  const { authorizeServiceChange: _, ...reader } = fresh.options;
  const recorded = mutations.length;
  expect(await verifyMovedPreviewServices(reader)).toEqual({
    state: "services-updated",
  });
  expect(mutations).toHaveLength(recorded);
  expect(patches.map((e: { role: string }) => e.role)).toEqual(
    previewRolloutOrder
  );
}, 90000);

test("the tasks worker must still match its update after the row and progress writes", async () => {
  const [{ moveNextPreviewService }, { independentMoves }] = await load();
  const fresh = await independentMoves();
  for (const boundary of ["service", "progress"]) {
    const { options, live, patches, mutations, progress } = fresh();
    let changed = false;
    const request = async (target: string, init: RequestInit) => {
      const response = await options.request(target, init);
      if (changed || init.method !== "POST" || !response.ok) return response;
      const name = new URL(target).searchParams.get("name");
      if (
        boundary === "service"
          ? mutations.length === 2 && mutations.at(-1) === name
          : name?.endsWith("/tasks-worker.json")
      ) {
        const { service } = live("tasks-worker");
        service.etag = '"independent-edit"';
        changed = true;
      }
      return response;
    };
    const result = await moveNextPreviewService({ ...options, request });
    expect(changed, boundary).toBe(true);
    expect(result.state, boundary).toBe("unknown");
    expect(Boolean(progress("tasks-worker").live), boundary).toBe(
      boundary === "progress"
    );
    expect(patches, boundary).toHaveLength(1);
    expect((await moveNextPreviewService(options)).state, boundary).toBe(
      "unknown"
    );
    expect(patches, boundary).toHaveLength(1);
  }
}, 120000);

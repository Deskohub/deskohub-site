import { expect, test } from "bun:test";
import { previewAction } from "./preview-environment.test-utils";

const { drainedForChange, handoffFixture } = await import(
  new URL("./preview-change-handoff.test-utils.mjs", import.meta.url).href
);
const { handoffPreviewApproval } = await previewAction(
  "preview-change-handoff"
);
const { createPreviewBuildController } = await previewAction(
  "preview-build-controller"
);

test("an existing preview cannot take the ordinary initial build path after handoff", async () => {
  const scenario = handoffFixture(await drainedForChange());
  const { current, options, readOnly } = scenario;
  expect((await handoffPreviewApproval(options)).state).toBe("change-approved");
  const original = current.run.candidate.entry.generation;
  const ordinary = createPreviewBuildController(readOnly);
  const result = await ordinary.claim();
  expect(result.state).toBe("refused");
  expect(current.run.candidate.entry.generation).toBe(original);
  expect(current.run.candidate.entry.record.owner).toBeNull();
}, 90000);

test("the approved incoming head claims one build and keeps the original quiet stage pinned through publication", async () => {
  const { buildAfterChange } = await import(
    new URL("./build-preview-change.test-utils.mjs", import.meta.url).href
  );
  const { createChangedBuildController } = await previewAction(
    "changed-build-controller"
  );
  const { publishChangedBuild } = await previewAction("build-publication");
  const { options, artifact, build, writes, issued, progress, prior } =
    await buildAfterChange();
  const controller = createChangedBuildController(options);
  const old = build.generation;
  const { prepareBuildReceipt } = await previewAction("build-receipt");
  const { receiptForJob } = await import(
    new URL("./preview-build-jobs.test-utils.mjs", import.meta.url).href
  );
  const claimed = await controller.claim();
  expect(claimed.state).toBe("claimed");
  const handoff = prepareBuildReceipt(claimed, "changed");
  const receive = () =>
    receiptForJob(handoff, "changed", options, prior.desired);
  const receipt = receive();
  expect(receipt).toEqual(claimed.receipt);
  expect(receipt).not.toBe(claimed.receipt);
  expect(
    receiptForJob(handoff, "initial", options, prior.desired)
  ).toBeUndefined();
  expect(
    receiptForJob(handoff, "changed", options, prior.previous)
  ).toBeUndefined();
  expect(receipt.generation).not.toBe(old);
  expect(build.record.owner.head_sha).toBe(prior.desired.version.head_sha);
  const checkpoint =
    await createChangedBuildController(options).beforeBuild(receipt);
  expect(checkpoint.state).toBe("verified");
  expect(checkpoint.output).toBe(
    "workspace-preview-pr-1-" +
      prior.desired.version.head_sha +
      "-1-" +
      receipt.generation
  );
  expect((await controller.claim()).state).toBe("refused");
  // A valid job handoff with another observed generation cannot authorize staging.
  const stale = prepareBuildReceipt(
    {
      ...claimed,
      receipt: {
        ...receipt,
        approvalGeneration: receipt.approvalGeneration === "1" ? "2" : "1",
      },
    },
    "changed"
  );
  const staleReceipt = receiptForJob(stale, "changed", options, prior.desired);
  expect(staleReceipt).toBeDefined();
  expect(
    (
      await publishChangedBuild({
        ...options,
        ...artifact,
        receipt: staleReceipt,
      })
    ).state
  ).toBe("refused");
  expect(issued).toEqual([]);
  expect(writes).toEqual(["build"]);
  expect(
    await publishChangedBuild({ ...options, ...artifact, receipt: receive() })
  ).toMatchObject({ state: "published" });
  expect(issued).toEqual(["stage", "push"]);
  expect(writes).toEqual(["build", "build", "build", "progress"]);
  expect(build.record.owner).toBeNull();
  const stored = JSON.parse(
    new TextDecoder().decode(progress("image").live.bytes)
  );
  expect(stored.build_generation).toBe(build.generation);
  expect(stored.head_sha).toBe(prior.desired.version.head_sha);
  expect((await controller.verifyPublication()).state).toBe("image-verified");
  expect((await controller.beforeBuild(receipt)).state).toBe("refused");
  expect(
    (await publishChangedBuild({ ...options, ...artifact, receipt: receive() }))
      .state
  ).toBe("refused");
  expect((await controller.claim()).state).toBe("refused");
  expect(writes).toEqual(["build", "build", "build", "progress"]);
  expect(issued).toEqual(["stage", "push"]);
}, 90000);

test("late changes to the previous deployment, review or task delivery stop an update before it claims the build", async () => {
  const { independentBuilds } = await import(
    new URL("./build-preview-change.test-utils.mjs", import.meta.url).href
  );
  const { createChangedBuildController } = await previewAction(
    "changed-build-controller"
  );
  const fresh = await independentBuilds();
  for (const kind of [
    "stale-generation",
    "owner",
    "head",
    "quiet",
    "rejected",
    "throw",
    "claim-race",
    "stage",
    "handoff",
    "unconfirmed",
    "image",
    "progress",
    "late-stop",
    "late-task",
    "late-approval",
    "authority-overlap",
    "missing",
  ]) {
    const {
      prior,
      options,
      hooks,
      writes,
      build,
      journal,
      ledger,
      backlog,
      progress,
      publish,
    } = await fresh();
    const { interventions, run, pr, mock } = prior;
    if (kind === "authority-overlap")
      options.progressAccessToken = options.approvalAccessToken;
    if (kind === "missing") delete options.authorizeChangeBuild;
    if (kind === "stale-generation") build.generation = "9239";
    if (kind === "head") pr.head.sha = "c".repeat(40);
    if (kind === "owner")
      build.record.owner = {
        run_id: "14",
        run_attempt: "1",
        workflow_sha: "d".repeat(40),
        head_sha: prior.desired.version.head_sha,
      };
    if (kind === "quiet") interventions.stopped = () => false;
    if (kind === "stage")
      mock.storage.objects.delete(run.prefix + "PreviewEnvironmentApi.json");
    if (kind === "unconfirmed") journal.softDeleted.push("87009");
    if (kind === "image") publish();
    if (kind === "progress") progress("tasks-worker").softDeleted.push("823");
    hooks.approve = async (target: { phase: string }) => {
      expect(target.phase).toBe("claim");
      if (kind === "rejected") return "true";
      if (kind === "throw") throw new Error("deny");
      if (kind === "handoff") journal.live.generation = "970131";
      if (kind === "claim-race") build.generation = "178001";
      if (kind === "late-approval") ledger.put(ledger.live().bytes, "8711");
      if (kind === "late-stop") interventions.stopped = () => false;
      if (kind === "late-task") backlog(true);
      return true;
    };
    const controller = createChangedBuildController(options);
    if (kind === "authority-overlap") expect(controller).toBeUndefined();
    else
      expect([kind, (await controller.claim()).state]).toEqual([
        kind,
        "refused",
      ]);
    expect([kind, writes]).toEqual([kind, []]);
  }
}, 120000);

test("only the holder can publish once and any ambiguous provider write blocks replay", async () => {
  const { independentBuilds } = await import(
    new URL("./build-preview-change.test-utils.mjs", import.meta.url).href
  );
  const { createChangedBuildController } = await previewAction(
    "changed-build-controller"
  );
  const { publishChangedBuild } = await previewAction("build-publication");
  const fresh = await independentBuilds();
  for (const kind of [
    "receipt",
    "owner",
    "occupied",
    "lost-review",
    "before-push",
    "reserve-lost",
    "review-lost",
    "push-lost",
    "rebound",
    "push-digest",
    "release-lost",
    "progress-lost",
    "ending-stop",
  ]) {
    const {
      options,
      artifact,
      build,
      prior,
      hooks,
      writes,
      issued,
      progress,
      backlog,
    } = await fresh();
    const controller = createChangedBuildController(options);
    const { receipt } = await controller.claim();
    expect(receipt).toBeDefined();
    if (kind === "receipt") receipt.changeGeneration = "77";
    if (kind === "owner") build.record.owner.run_id = "777";
    if (kind === "occupied") backlog(true);
    if (kind === "lost-review") prior.run.lease.acquired = false;
    hooks.stage = (file: { archive: string; archiveDigest: string }) => {
      if (kind === "before-push") backlog(true);
      return file;
    };
    hooks.uploaded = (result: Response) => {
      if (
        (kind === "reserve-lost" && writes.length === 2) ||
        (kind === "release-lost" && writes.length === 3)
      )
        throw new Error("lost reply");
      if (kind === "review-lost" && writes.length === 2)
        prior.run.lease.acquired = false;
      return result;
    };
    hooks.push = (publish: () => string) => {
      const digest = publish();
      if (kind === "push-lost") throw new Error("lost reply");
      if (kind === "rebound") prior.pr.head.sha = "c".repeat(40);
      if (kind === "push-digest") return "sha256:" + "d".repeat(64);
      return digest;
    };
    hooks.progress = (_url: URL, init: RequestInit, response: Response) => {
      if (kind === "progress-lost" && init.method === "POST")
        throw new Error("lost reply");
      return response;
    };
    hooks.approve = ({ phase }: { phase: string }) =>
      !(kind === "ending-stop" && phase === "confirm");
    const optionsWithArtifact = { ...options, ...artifact, receipt };
    expect([
      kind,
      (await publishChangedBuild(optionsWithArtifact)).state,
    ]).toEqual([kind, "refused"]);
    let transitions = 3;
    if (
      ["receipt", "owner", "occupied", "lost-review", "before-push"].includes(
        kind
      )
    )
      transitions = 1;
    if (
      [
        "reserve-lost",
        "review-lost",
        "push-lost",
        "rebound",
        "push-digest",
      ].includes(kind)
    )
      transitions = 2;
    expect([
      kind,
      writes.filter((step: string) => step === "build").length,
    ]).toEqual([kind, transitions]);
    expect([kind, issued.includes("push")]).toEqual([
      kind,
      transitions === 3 ||
        ["push-lost", "rebound", "push-digest"].includes(kind),
    ]);
    expect(!!progress("image").live).toBe(kind === "progress-lost");
    const before = structuredClone(writes);
    const saved = structuredClone(issued);
    expect((await publishChangedBuild(optionsWithArtifact)).state).toBe(
      "refused"
    );
    expect([kind, writes]).toEqual([kind, before]);
    expect(issued.filter((item: string) => item === "push")).toEqual(
      saved.filter((item: string) => item === "push")
    );
    const status = await controller.verifyPublication();
    expect([kind, status.state]).toEqual([
      kind,
      kind === "progress-lost" ? "image-verified" : "refused",
    ]);
    expect(writes).toEqual(before);
  }
}, 120000);

test("concurrent build and publish requests cannot consume the change twice, or verify another service", async () => {
  const { buildAfterChange } = await import(
    new URL("./build-preview-change.test-utils.mjs", import.meta.url).href
  );
  const { createChangedBuildController } = await previewAction(
    "changed-build-controller"
  );
  const { publishChangedBuild } = await previewAction("build-publication");
  const { options, artifact, build, prior, writes, issued, progress } =
    await buildAfterChange();
  const controller = createChangedBuildController(options);
  const attempts = await Promise.all([controller.claim(), controller.claim()]);
  expect(attempts.map(({ state }) => state).sort()).toEqual([
    "claimed",
    "refused",
  ]);
  const receipt = attempts.find(({ state }) => state === "claimed").receipt;
  expect(build.generation).toBe(receipt.generation);
  const publish = () =>
    publishChangedBuild({ ...options, ...artifact, receipt });
  const results = await Promise.all([publish(), publish()]);
  expect(results.map(({ state }) => state).sort()).toEqual([
    "published",
    "refused",
  ]);
  expect(issued.filter((item: string) => item === "push")).toEqual(["push"]);
  expect(writes.filter((step: string) => step === "progress")).toEqual([
    "progress",
  ]);
  const before = structuredClone(writes);
  const recorded = progress("image").live;
  const bytes = recorded.bytes;
  const data = JSON.parse(new TextDecoder().decode(bytes));
  for (const [field, altered] of Object.entries({
    run_id: "124579",
    controller_sha: "c".repeat(40),
    build_generation: "1407",
    change_generation: "72833",
    image_digest: "sha256:" + "4".repeat(64),
    after_digest: "6".repeat(64),
  })) {
    recorded.bytes = new TextEncoder().encode(
      JSON.stringify({ ...data, [field]: altered })
    );
    expect([field, (await controller.verifyPublication()).state]).toEqual([
      field,
      "refused",
    ]);
    recorded.bytes = bytes;
  }
  expect((await controller.verifyPublication()).state).toBe("image-verified");
  const service = prior.mock.running.values().next().value.service;
  service.etag = '"moved"';
  expect((await controller.verifyPublication()).state).toBe("refused");
  expect(writes).toEqual(before);
}, 120000);

test("the image cannot be built against a changed worker or a new requested route", async () => {
  const { buildAfterChange } = await import(
    new URL("./build-preview-change.test-utils.mjs", import.meta.url).href
  );
  const { createChangedBuildController } = await previewAction(
    "changed-build-controller"
  );
  const { options, prior, writes } = await buildAfterChange();
  const controller = createChangedBuildController(options);
  const { receipt } = await controller.claim();
  expect(receipt).toBeDefined();
  const worker = prior.desired.resources.services["tasks-worker"];
  const { service } = [...prior.mock.running.values()].find((item) =>
    item.service.name.endsWith(`/services/${worker}`)
  );
  const { etag } = service;
  service.etag = '"changed-during-the-build"';
  expect((await controller.beforeBuild(receipt)).state).toBe("refused");
  service.etag = etag;
  expect((await controller.beforeBuild(receipt)).state).toBe("verified");
  service.traffic[0].revision = "wrong-worker";
  expect((await controller.beforeBuild(receipt)).state).toBe("refused");
  expect(writes).toEqual(["build"]);
}, 60000);

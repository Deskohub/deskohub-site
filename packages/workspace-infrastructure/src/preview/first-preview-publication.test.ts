import { expect, test } from "bun:test";
import { previewAction } from "./preview-environment.test-utils";

const { firstPublicationWorld, publishFirstPreview } = await import(
  new URL("./first-preview-publication.test-utils.mjs", import.meta.url).href
);

type Journey = Awaited<ReturnType<typeof publishFirstPreview>>["journey"];

// Nothing beyond the PR exists until a step writes it.
const untouched = (journey: Journey) => {
  expect(journey.world.deployments.size).toBe(0);
  expect(journey.world.branches.size).toBe(0);
  expect(journey.ledger.versions).toHaveLength(0);
  expect(journey.slot.live).toBe(false);
  expect(journey.suite.registryState.objects.has(journey.registryRow)).toBe(
    false
  );
  expect(journey.repository()).toBeUndefined();
  expect(journey.suite.images).toEqual({});
  expect(journey.sandbox.writes).toEqual([]);
};

for (const flows of ["none", undefined]) {
  test(`a ${flows === "none" ? "label-only" : "selected-flow"} PR goes from its request to an observed first preview`, async () => {
    const journey = firstPublicationWorld(1, { flows });
    untouched(journey);
    const { observed, deploymentId } = await publishFirstPreview(journey);
    expect(observed).toEqual({
      state: "observed",
      pr_number: 1,
      head_sha: journey.desired.version.head_sha,
      generation: observed.generation,
      flows: flows ?? "admin",
      run_e2e: flows !== "none",
    });
    // The request created the deployment the approval, image and probe name.
    expect(journey.transport.posts).toHaveLength(1);
    expect(journey.state.requested).toBe(deploymentId);
    expect(
      journey
        .approvals()
        .approvals.map(
          (row: { vercel_deployment_id: string }) => row.vercel_deployment_id
        )
    ).toEqual([deploymentId]);
    expect(Object.keys(journey.suite.images)).toEqual([
      journey.desired.version.image_tag,
    ]);
    expect(journey.slot.writes).toHaveLength(1);
    expect(journey.registryWrites).toEqual([
      "lease",
      "creating",
      "creating",
      "create",
      "created",
      "release",
    ]);
    expect(journey.candidate.entry.record.owner).toBeNull();
    // An observation is read-only and repeats without another provider write.
    const writes = journey.sandbox.writes.length;
    expect((await journey.observe()).state).toBe("observed");
    expect(journey.sandbox.writes).toHaveLength(writes);
    expect((await journey.provision()).result.state).toBe("refused");
    expect(journey.sandbox.writes).toHaveLength(writes);
  }, 30_000);
}

test("nothing is published before the build has a ready registry, a claim and a recorded approval", async () => {
  const journey = firstPublicationWorld(1);
  await journey.initializeLedger();
  await journey.request();
  journey.integrate();
  // No approval yet: the build, registry and publication all stop.
  // Each review uses a new controller against the same provider records.
  const nextBuildReview = () => journey.controller().inspectInitialBuild();
  expect((await nextBuildReview()).state).toBe("refused");
  expect((await journey.initializeBuild()).reason).toBe("approval-unverified");
  expect((await journey.createRegistry()).state).toBe("refused");
  expect((await journey.inspect()).state).toBe("refused");
  expect((await journey.approve()).recorded.state).toBe("approved");
  // Approved, but no idle record or repository exists to claim.
  expect(await nextBuildReview()).toEqual({ state: "build-record-required" });
  expect(journey.slot.live).toBe(false);
  expect((await journey.claim()).claimed.state).toBe("refused");
  expect(await journey.initializeBuild()).toEqual({ state: "initialized" });
  expect(await nextBuildReview()).toEqual({ state: "repository-required" });
  expect((await journey.claim()).claimed.state).toBe("refused");
  expect(journey.repository()).toBeUndefined();
  expect((await journey.createRegistry()).state).toBe("repository-created");
  expect(await nextBuildReview()).toEqual({ state: "image-required" });
  expect(journey.candidate.entry.record.owner).toBeNull();
  const { claimed, verified } = await journey.claim();
  expect(verified.state).toBe("verified");
  expect((await nextBuildReview()).state).toBe("refused");
  const { readBuildHandoff } = await previewAction("build-inputs");
  const { receiptForJob } = await import(
    new URL("./preview-build-jobs.test-utils.mjs", import.meta.url).href
  );
  const { handoff } = journey.publication;
  const receive = (line: string) =>
    receiptForJob(line, "initial", journey.options, journey.desired);
  const proof = receive(handoff);
  expect(proof).toEqual(claimed.receipt);
  expect(proof).not.toBe(claimed.receipt);
  expect(readBuildHandoff(handoff)).toBeUndefined();
  expect(readBuildHandoff(verified.output)?.artifact_name).toBe(
    verified.output
  );
  expect(receive(verified.output)).toBeUndefined();
  const sibling = firstPublicationWorld(2);
  expect(
    receiptForJob(handoff, "initial", sibling.options, sibling.desired)
  ).toBeUndefined();
  expect((await journey.publish({ handoff: verified.output })).state).toBe(
    "refused"
  );
  expect(journey.suite.images).toEqual({});
  // A receipt from another generation, or a missing artifact, publishes nothing.
  const stale = {
    ...claimed.receipt,
    generation: String(Number(claimed.receipt.generation) + 1),
  };
  expect((await journey.publish({ receipt: stale })).state).toBe("refused");
  expect(
    (
      await journey.publish({
        receipt: claimed.receipt,
        stageArtifact: async () => undefined,
      })
    ).state
  ).toBe("refused");
  expect(journey.suite.images).toEqual({});
  // Without the image there is nothing to provision or observe.
  expect((await journey.provision()).result.state).toBe("refused");
  expect(journey.sandbox.writes).toEqual([]);
  // The unused receipt still publishes the exact image once.
  expect((await journey.publish({ receipt: claimed.receipt })).state).toBe(
    "published"
  );
  expect((await nextBuildReview()).state).toBe("refused");
  expect(await journey.inspect()).toEqual({
    state: "provision-required",
    action: "create",
  });
  // Closing the PR withdraws the request before any provider write.
  journey.pr.state = "closed";
  const closed = { state: "refused", reason: "pr-closed" };
  expect((await journey.provision()).result).toEqual(closed);
  expect(await journey.inspect()).toEqual(closed);
  expect(journey.sandbox.writes).toEqual([]);
  journey.pr.state = "open";
  expect((await journey.provision()).result.state).toBe(
    "publishing-configured"
  );
}, 30_000);

test("an observation without the database pin or frontend probe is refused", async () => {
  const { journey } = await publishFirstPreview(firstPublicationWorld(1));
  expect((await journey.observe({ database: undefined })).reason).toBe(
    "probe-unconfigured"
  );
  expect((await journey.observe({ sendFrontend: undefined })).reason).toBe(
    "probe-unconfigured"
  );
  expect((await journey.observe()).state).toBe("observed");
}, 30_000);

test("a lost image push reply consumes the claim and is never replayed", async () => {
  const journey = firstPublicationWorld(1);
  await publishFirstPreview(journey, { until: "claim" });
  const { receipt } = journey.publication.claimed;
  let pushes = 0;
  const lost = await journey.publish({
    receipt,
    pushImage: async (target: { desired: object }) => {
      pushes++;
      await journey.pushImage(target);
      throw new Error("synthetic lost reply");
    },
  });
  expect(lost).toEqual({ state: "refused", reason: "publication-unconfirmed" });
  expect(pushes).toBe(1);
  // The image exists, but the record never released it.
  expect(Object.keys(journey.suite.images)).toHaveLength(1);
  expect(journey.candidate.entry.record.owner).not.toBeNull();
  const replay = await journey.publish({
    receipt,
    pushImage: async () => {
      pushes++;
      return `sha256:${"b".repeat(64)}`;
    },
  });
  expect(replay.state).toBe("refused");
  expect(pushes).toBe(1);
  expect((await journey.inspect()).state).not.toBe("provision-required");
  expect((await journey.provision()).result.state).toBe("refused");
  expect(journey.sandbox.writes).toEqual([]);
}, 30_000);

test("a lost registry create reply is never replayed as a second create", async () => {
  const journey = firstPublicationWorld(1);
  await publishFirstPreview(journey, { until: "build" });
  journey.loseReply(
    (url: URL, init: RequestInit) =>
      url.hostname === "artifactregistry.googleapis.com" &&
      init.method === "POST"
  );
  expect(await journey.createRegistry()).toEqual({
    state: "refused",
    reason: "registry-unconfirmed",
  });
  // Google created the repository, but Alchemy never settled the row.
  expect(journey.repository()).toBeDefined();
  const unsettled = ["lease", "creating", "creating", "create", "release"];
  expect(journey.registryWrites).toEqual(unsettled);
  const unverified = { state: "refused", reason: "registry-unverified" };
  expect(await journey.createRegistry()).toEqual(unverified);
  expect((await journey.claim()).claimed).toEqual(unverified);
  expect(journey.registryWrites).toEqual(unsettled);
  expect(journey.candidate.entry.record.owner).toBeNull();
  expect(journey.suite.images).toEqual({});
}, 30_000);

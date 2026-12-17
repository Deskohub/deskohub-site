import { expect, test } from "bun:test";

const { updatedRegistry } = await import(
  new URL("./updated-registry.test-utils.mjs", import.meta.url).href
);
const { retirePreviewRegistry } = await import(
  new URL("./retire-preview-registry.mjs", import.meta.url).href
);
const { frontendFor } = await import(
  new URL("./preview-deployment-retirement.test-utils.mjs", import.meta.url)
    .href
);
const { releaseFixture } = await import(
  new URL("./approval-release.test-utils.mjs", import.meta.url).href
);
const { retireNextPreviewDeployment, verifyPreviewDeploymentsRemoved } =
  await import(
    new URL(
      "../../../../.github/actions/workspace-backend-preview/deployment-retirement-controller.mjs",
      import.meta.url
    ).href
  );
const { releasePreviewApproval, verifyReleasedPreview } = await import(
  new URL(
    "../../../../.github/actions/workspace-backend-preview/approval-release-controller.mjs",
    import.meta.url
  ).href
);

test.each(["merge", "close"])(
  "retire the updated preview's deployments before releasing its approval on %s",
  async (closure) => {
    const merged = closure === "merge";
    const prior = await updatedRegistry(merged);
    expect(await retirePreviewRegistry(prior.options)).toEqual({
      state: "registry-retired",
    });
    const frontend = frontendFor(prior);
    const {
      options,
      earlier,
      approved,
      deleted,
      events,
      scope,
      entries,
      writes,
      add,
    } = frontend;
    const old = scope.publication.history[0];
    const id = old.deployment_id;
    const withheld = async (overrides = {}) => {
      expect(
        (await retireNextPreviewDeployment({ ...options, ...overrides })).state
      ).toBe("unknown");
      expect(writes).toEqual([]);
      expect(deleted).toEqual([]);
    };
    await withheld({
      changeAccessToken: undefined,
      progressAccessToken: undefined,
    });
    await withheld({
      deploymentJournalAccessToken: options.progressAccessToken,
    });
    await withheld({ vercelRemovalAccessToken: options.changeAccessToken });
    const historical = entries.get(id);
    add(id, "8".repeat(40), 5000);
    await withheld();
    entries.delete(id);
    events.read = (url: URL) =>
      url.pathname.endsWith(`/${id}`)
        ? Response.json(historical.deployment)
        : undefined;
    await withheld();
    events.read = (url: URL) =>
      url.pathname.endsWith(`/${id}`)
        ? new Response(null, { status: 404 })
        : undefined;
    await withheld();
    events.read = undefined;
    // A deployment created before the PR exists can have no PR number
    // in either its Git source or its listing. Only its approved pair
    // of deployment ID and commit survives that omission.
    if (!merged) {
      Reflect.deleteProperty(historical.deployment.gitSource, "prId");
      Reflect.deleteProperty(historical.deployment.meta, "githubPrId");
      Reflect.deleteProperty(historical.listed.meta, "githubPrId");
      expect(historical.deployment.gitSource.prId).toBeUndefined();
      expect(historical.listed.meta.githubPrId).toBeUndefined();
    }
    entries.set(id, historical);
    for (const deployment of [id, earlier, approved]) {
      expect(await retireNextPreviewDeployment(options)).toEqual({
        state: "deployment-removed",
        deployment_id: deployment,
      });
    }
    expect(deleted).toEqual([id, earlier, approved]);
    expect(await verifyPreviewDeploymentsRemoved(options)).toEqual({
      state: "deployments-removed",
      merged,
      database: merged ? "absent" : "present",
    });
    const release = releaseFixture(frontend);
    const before = JSON.parse(release.ledger.live().bytes);
    const input = release.options;
    if (!merged) {
      expect(await releasePreviewApproval(input)).toEqual({
        state: "wait",
        reason: "integration-cleanup",
        database: "present",
        merged: false,
      });
      expect(release.changes).toEqual([]);
      prior.current.capture.retired = true;
    }
    const stop = async (overrides = {}) => {
      expect(
        (await releasePreviewApproval({ ...input, ...overrides })).state
      ).toBe("unknown");
      expect(release.changes).toEqual([]);
      expect(JSON.parse(release.ledger.live().bytes)).toEqual(before);
    };
    await stop({ approvalReleaseAccessToken: input.progressAccessToken });
    await stop({ approvalRetirementAccessToken: input.changeAccessToken });
    await stop({
      changeAccessToken: undefined,
      progressAccessToken: undefined,
    });
    const publishing = prior.current.progress("publishing");
    publishing.softDeleted.push("919411");
    await stop();
    publishing.softDeleted.length = 0;
    release.state.complete = false;
    await stop();
    release.state.complete = true;
    const terminal = { state: "cleanup-verified", merged, database: "absent" };
    let allowed = true;
    await stop({
      authorizeApprovalRelease: async () => {
        const answer = allowed;
        allowed = false;
        return answer;
      },
    });
    if (merged) {
      expect(await releasePreviewApproval(input)).toEqual(terminal);
    } else {
      release.hooks.changed = () => {
        throw new Error("ledger reply lost");
      };
      expect((await releasePreviewApproval(input)).state).toBe("unknown");
    }
    expect(release.changes).toEqual(["seal", "approval"]);
    const after = JSON.parse(release.ledger.live().bytes);
    expect(after.approvals).toEqual(
      before.approvals.filter(
        (item: { pr_number: string }) =>
          item.pr_number !== scope.approval.pr_number
      )
    );
    expect(after.approvals.length).toBeGreaterThan(0);
    const readonly = {
      ...input,
      approvalRetirementAccessToken: undefined,
      authorizeApprovalRelease: undefined,
      vercelRemovalAccessToken: undefined,
    };
    expect(await verifyReleasedPreview(readonly)).toEqual(terminal);
    const wrong = async (overrides = {}) =>
      expect(
        (await verifyReleasedPreview({ ...readonly, ...overrides })).state
      ).toBe("unknown");
    await wrong({
      changeAccessToken: undefined,
      progressAccessToken: undefined,
    });
    const generation = publishing.live.generation;
    publishing.live.generation = "39111122";
    await wrong();
    publishing.live.generation = generation;
    events.read = (url: URL) =>
      url.pathname.endsWith(`/${id}`)
        ? Response.json(historical.deployment)
        : undefined;
    await wrong();
    events.read = undefined;
    expect(await verifyReleasedPreview(readonly)).toEqual(terminal);
    expect((await releasePreviewApproval(input)).state).toBe("unknown");
    expect(release.changes).toEqual(["seal", "approval"]);
    expect(deleted).toEqual([id, earlier, approved]);
  },
  200000
);

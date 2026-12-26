import assert from "node:assert/strict";
import { describe, test } from "node:test";
import {
  desiredPreviewEnvironment,
  previewSandboxProject,
} from "../../../packages/workspace-cloud-run/src/preview-environment.mjs";
import { createLeaseReader } from "./coordinator-reader.mjs";
import { drainConfirmationKey, drainReceiptKey } from "./drain-record.mjs";
import { readPreviewApprovals } from "./approval-record.mjs";
import { publishPreviewBuild } from "./build-publication.mjs";
import {
  firstDeploymentScope,
  firstDeploymentWorld,
  readyFirstDeployment,
} from "./first-deployment-lifecycle.test-utils.mjs";
import { createPreviewBuildController } from "./preview-build-controller.mjs";
import {
  beforeRepository,
  concurrentPreviews,
  firstRollout,
  setup,
  sha,
} from "./provider-inventory.test-utils.mjs";
import { immutableRepository, publishedCollection, registryKey } from "./registry.test-utils.mjs";
import { previewRegistryRow } from "./registry-state.test-utils.mjs";
import { repositoryId } from "./target.mjs";

const sharedGrant = {
  role: "roles/cloudtasks.enqueuer",
  members: [`serviceAccount:workspace-api@${previewSandboxProject}.iam.gserviceaccount.com`],
};

const assertNoWrites = (journey, expectedSlotWrites = 0) => {
  assert.equal(journey.slot.writes.length, expectedSlotWrites);
  assert.deepEqual(journey.suite.writes, []);
  assert.deepEqual(journey.registryWrites, []);
};

/** Attach a created empty managed repository to a `firstDeploymentWorld`. */
const installEmptyRepository = async (journey) => {
  const { desired, suite, options } = journey;
  const guard = await journey.controller().prepareRegistry();
  assert.equal(guard.state, "prepared", guard.reason);
  assert.equal(await guard.beforeCreate(), true);

  const installed = withEmptyRepository({ desired, suite, options });
  const next = await installed.controller.prepareRegistry();
  assert.deepEqual(next, { state: "refused", reason: "registry-unverified" });
  return installed;
};

const emptyInitialRegistry = (suite, pr, metadata = {}, onRequest) =>
  withEmptyRepository({ ...beforeRepository(suite, pr, metadata), suite }, onRequest);

function withEmptyRepository(run, onRequest = () => {}) {
  const { suite, desired, options } = run;
  const repo = immutableRepository(desired);
  const rowKey = registryKey(desired);
  suite.repositories.set("/v1/" + repo.name, repo);
  suite.registryState.putObject(rowKey, previewRegistryRow(desired, repo.createTime));
  const baseRequest = options.request;
  const target = { ...run, repo, rowKey };
  const wrapped = {
    ...options,
    request: async (input, init) => {
      const url = new URL(input);
      const custom = await onRequest(url, init, target);
      if (custom) return custom;
      if (url.hostname === "artifactregistry.googleapis.com") {
        if (url.pathname === "/v1/" + repo.name) {
          const current = suite.repositories.get(url.pathname);
          return current ? Response.json(current) : new Response(null, { status: 404 });
        }
        if (url.pathname.startsWith("/v1/" + repo.name + "/")) {
          const collection = publishedCollection(url, suite.repositories, suite.images);
          if (collection) return collection;
        }
      }
      return baseRequest(input, init);
    },
  };
  return { ...target, options: wrapped, controller: createPreviewBuildController(wrapped) };
}

describe("inspectInitialBuild progression", () => {
  test("guides each gate of a first deployment without writing and refuses once claimed or published", async (t) => {
    const journey = firstDeploymentWorld();
    assert.equal((await journey.controller().inspectInitialBuild()).state, "refused");
    assert.deepEqual(await journey.initializeLedger(), { state: "initialized" });
    assert.equal((await journey.controller().inspectInitialBuild()).state, "refused");
    assert.equal((await journey.request()).answer.state, "requested");
    journey.integrate();
    assert.equal((await journey.controller().inspectInitialBuild()).reason, "approval-unverified");
    assertNoWrites(journey, 0);

    // 1. After approval and before build-record initialization.
    assert.equal((await journey.approve()).recorded?.state, "approved");
    const step1 = await journey.controller().inspectInitialBuild();
    assert.deepEqual(step1, { state: "build-record-required" });
    assertNoWrites(journey, 0);

    // Advisory objects are never accepted as plans or receipts.
    const ownController = journey.controller();
    assert.equal((await ownController.prepareProvision(step1)).state, "refused");
    assert.equal((await ownController.prepareProbe(step1)).state, "refused");
    assert.equal((await ownController.recheckRollout(step1)).state, "refused");
    assert.equal((await ownController.beforeBuild(step1)).state, "refused");

    // 2. Separate caller initializes the idle build record; re-check advances.
    assert.deepEqual(await journey.initializeBuild(), { state: "initialized" });
    const step2 = await journey.controller().inspectInitialBuild();
    assert.deepEqual(step2, { state: "repository-required" });
    assertNoWrites(journey, 1);

    // 3. Separate caller creates the empty managed repository; re-check advances.
    const { options: repoOptions, controller, repo, rowKey } = await installEmptyRepository(journey);
    const step3 = await controller.inspectInitialBuild();
    assert.deepEqual(step3, { state: "image-required" });
    assertNoWrites(journey, 1);

    // 4. Separate caller claims the build; inspection refuses while busy.
    const claimed = await controller.claim();
    assert.equal(claimed.state, "claimed", claimed.reason);
    assert.deepEqual(await controller.inspectInitialBuild(), { state: "refused", reason: "build-in-flight" });

    // 5. Separate caller publishes the image and releases; inspection refuses.
    const published = await publishPreviewBuild({
      ...repoOptions,
      receipt: claimed.receipt,
      readLease: createLeaseReader(repoOptions.connectCoordinator),
      readApprovals: () => readPreviewApprovals({
        accessToken: repoOptions.approvalAccessToken,
        request: repoOptions.request,
      }),
      stageArtifact: async () => ({ archive: "/synthetic/image.tar", archiveDigest: "a".repeat(64) }),
      pushImage: async () => journey.suite.publish(journey.candidate),
    });
    assert.equal(published.state, "published", published.reason);
    assert.deepEqual(await controller.inspectInitialBuild(), { state: "refused", reason: "image-already-published" });

    // The slot looks idle again, but the prior claim remains in version history.
    assert.equal(journey.candidate.entry.record.owner, null);
    journey.slot.old.push(claimed.receipt.generation);
    const writes = [...journey.suite.writes];
    const refused = { state: "refused", reason: "build-history-unverified" };
    delete journey.suite.images[journey.desired.version.image_tag];
    await t.test("a lost image cannot start a second first build", async () => {
      assert.deepEqual(await controller.inspectInitialBuild(), refused);
    });
    journey.suite.repositories.delete("/v1/" + repo.name);
    journey.suite.registryState.objects.delete(rowKey);
    await t.test("a lost registry cannot restart the first deployment", async () => {
      assert.deepEqual(await journey.controller().inspectInitialBuild(), refused);
    });
    assert.deepEqual(journey.suite.writes, writes);
    assert.deepEqual(journey.registryWrites, []);
  });

  test("concurrent PRs on the same head report their own independent stages", async () => {
    const scope = firstDeploymentScope([1, 2, 3]);
    const [a, b, c] = [1, 2, 3].map((pr) => firstDeploymentWorld(pr, { scope }));
    assert.deepEqual(await a.initializeLedger(), { state: "initialized" });
    for (const journey of [a, b, c]) {
      assert.equal((await journey.request()).answer.state, "requested");
      journey.integrate();
      assert.equal((await journey.approve()).recorded?.state, "approved");
    }
    assert.deepEqual(await b.initializeBuild(), { state: "initialized" });
    assert.deepEqual(await c.initializeBuild(), { state: "initialized" });
    const cRepo = await installEmptyRepository(c);

    const results = await Promise.all([
      a.controller().inspectInitialBuild(),
      b.controller().inspectInitialBuild(),
      cRepo.controller.inspectInitialBuild(),
    ]);
    assert.deepEqual(results, [
      { state: "build-record-required" },
      { state: "repository-required" },
      { state: "image-required" },
    ]);
    assert.equal(a.slot.writes.length, 0);
    assert.equal(b.slot.writes.length, 1);
    assert.equal(c.slot.writes.length, 1);
    assert.deepEqual(scope.suite.writes, []);
  });
});

describe("inspectInitialBuild refuses unreadable, historical, partial, and previous states", () => {
  test("an unreadable slot or build history never proves build-record-required", async () => {
    for (const [label, fault] of [
      ...[true, false].map((live) => [live ? "unreadable live record" : "unreadable metadata with empty history", (journey) => {
        journey.slot.live = live;
        const original = journey.options.request;
        const buildPath = "/storage/v1/b/deskohub-workspace-sandbox-preview-environments-state/o/" +
          encodeURIComponent(journey.candidate.entry.name);
        return {
          ...journey.options,
          request: (input, init) => new URL(input).pathname === buildPath
            ? new Response(null, { status: 503 })
            : original(input, init),
        };
      }]),
      ["noncurrent build history", (journey) => {
        journey.slot.old.push("99");
        return journey.options;
      }],
      ["soft-deleted build history", (journey) => {
        journey.slot.deleted.push("78");
        return journey.options;
      }],
      ["unreadable versions listing", (journey) => {
        const original = journey.options.request;
        return {
          ...journey.options,
          request: (input, init) => {
            const url = new URL(input);
            if (url.searchParams.get("prefix") === journey.candidate.entry.name &&
                url.searchParams.get("versions") === "true") {
              return new Response(null, { status: 403 });
            }
            return original(input, init);
          },
        };
      }],
      ["truncated softDeleted listing", (journey) => {
        const original = journey.options.request;
        return {
          ...journey.options,
          request: (input, init) => {
            const url = new URL(input);
            if (url.searchParams.get("prefix") === journey.candidate.entry.name &&
                url.searchParams.get("softDeleted") === "true") {
              return Response.json({ items: [], nextPageToken: "more" });
            }
            return original(input, init);
          },
        };
      }],
      ["sandbox project failure", (journey) => {
        const original = journey.options.request;
        return {
          ...journey.options,
          request: (input, init) => {
            const url = new URL(input);
            if (url.host === "cloudresourcemanager.googleapis.com" && url.pathname.startsWith("/v3/projects/")) {
              return new Response(null, { status: 503 });
            }
            return original(input, init);
          },
        };
      }],
      ["project queue enqueuer grant", (journey) => {
        journey.suite.projectPolicy.bindings = [sharedGrant];
        return journey.options;
      }],
      ["registry state row without repository", (journey) => {
        journey.suite.registryState.putObject(journey.registryRow, previewRegistryRow(
          journey.desired,
          immutableRepository(journey.desired).createTime,
        ));
        return journey.options;
      }],
      ["soft-deleted closure receipt", (journey) => {
        journey.journal.at(drainReceiptKey(journey.desired.environment_id)).softDeleted.push("919");
        return journey.options;
      }],
    ]) {
      const journey = await readyFirstDeployment();
      assert.equal((await journey.approve()).recorded?.state, "approved");
      const opts = fault(journey);
      const result = await createPreviewBuildController(opts).inspectInitialBuild();
      assert.equal(result.state, "refused", label);
      assertNoWrites(journey, 0);
    }
  });

  for (const step of ["repository-required", "image-required"]) {
    test(step + " depends on both histories confirming the original idle generation twice", async () => {
      const journey = await readyFirstDeployment();
      assert.equal((await journey.approve()).recorded.state, "approved");
      assert.deepEqual(await journey.initializeBuild(), { state: "initialized" });
      const { options } = step === "image-required" ? await installEmptyRepository(journey) : journey;
      const { entry } = journey.candidate;
      const original = entry.generation;
      const refused = { state: "refused", reason: "build-history-unverified" };
      for (const [label, flag, reply] of [
        ["unreadable history", "versions", () => new Response(null, { status: 503 })],
        ["missing generation", "versions", () => Response.json({})],
        ["another generation", "versions", () => { entry.generation = "554"; }],
        ["partial history", "softDeleted", () => Response.json({ nextPageToken: "more" })],
        ["record replaced after listing versions", "softDeleted", () => { entry.generation = "556"; }],
        ["soft-deleted generation", "softDeleted", () => { journey.slot.deleted.push("555"); }],
      ]) {
        let reads = 0;
        const controller = createPreviewBuildController({
          ...options,
          request(input, init) {
            const url = new URL(input);
            if (url.searchParams.get("prefix") === entry.name && url.searchParams.has(flag) && ++reads === 2) {
              const fault = reply();
              if (fault) return fault;
            }
            return options.request(input, init);
          },
        });
        assert.deepEqual(await controller.inspectInitialBuild(), refused, label);
        assert.equal(reads, 2, label);
        entry.generation = original;
        journey.slot.deleted.length = 0;
      }
      assert.deepEqual(await createPreviewBuildController(options).inspectInitialBuild(), { state: step });
      assertNoWrites(journey, 1);
    });
  }

  test("repository-required refuses busy, unreadable, partial-registry, or non-empty stages", async () => {
    const cleanSuite = setup();
    const clean = beforeRepository(cleanSuite, 1);
    assert.deepEqual(await clean.controller.inspectInitialBuild(), { state: "repository-required" });
    assert.deepEqual(cleanSuite.writes, []);

    for (const [label, mutate, expectedReason] of [
      ["busy build", ({ candidate }) => {
        candidate.entry.record.owner = {
          run_id: "501", run_attempt: "1", workflow_sha: sha("f"), head_sha: sha("a"),
        };
      }, "build-unverified"],
      ["unreadable build record", ({ candidate }) => {
        candidate.entry.unavailable = true;
      }, "build-unverified"],
      ["registry row without repository", ({ desired }, _, suite) => {
        suite.registryState.putObject(
          registryKey(desired),
          previewRegistryRow(desired, immutableRepository(desired).createTime),
        );
      }, "registry-unverified"],
      ["preview stage residue", (_, data) => {
        data.stage = { items: [{ name: "unexpected" }] };
      }, "stage-not-verified-empty"],
      ["record stage residue", ({ desired }, data) => {
        data.recordStage = () => ({
          items: [{ name: "DeskohubWorkspacePreviewRecord/" + desired.environment_id + "/deployment-record.json" }],
        });
      }, "stage-not-verified-empty"],
      ["leftover Cloud Run service", (_, data) => {
        data.services = { services: [{}] };
      }, "preview-not-verified-empty"],
      ["leftover service account", (_, data) => {
        data.accounts = { accounts: [{}] };
      }, "preview-not-verified-empty"],
      ["leftover secret", (_, data) => {
        data.secrets = { secrets: [{}] };
      }, "preview-not-verified-empty"],
      ["project queue enqueuer", (_, data) => {
        data.grants = { etag: "test", bindings: [sharedGrant] };
      }, "project-queue-enqueuer"],
      ["disabled federation pool", (_, __, suite) => {
        suite.federation.pool.disabled = true;
      }, "frontend-federation-unverified"],
    ]) {
      const suite = setup();
      const data = {};
      const run = beforeRepository(suite, 1, data);
      mutate(run, data, suite);
      assert.deepEqual(await run.controller.inspectInitialBuild(), { state: "refused", reason: expectedReason }, label);
      assert.deepEqual(suite.writes, []);
    }
  });

  test("an image-required rollout error alone never proves an initial build: refuses retained tags, serving updates, residue, busy/crashed builds, and published images", async () => {
    // 1. Retained previous-head tag in the repository while current head tag is absent.
    {
      const suite = setup();
      const run = emptyInitialRegistry(suite, 1);
      const previous = desiredPreviewEnvironment({
        repository_id: repositoryId,
        pr_number: 1,
        head_ref: run.desired.branch.head_ref,
        head_sha: sha("c"),
      });
      suite.publish({ requested: { environment: previous } });
      // Ordinary rollout planning sees only the missing current tag and says "image-required".
      assert.deepEqual(await run.controller.planRollout(), { state: "refused", reason: "image-required" });
      // Initial build inspection rejects the retained tag in the repository.
      assert.deepEqual(await run.controller.inspectInitialBuild(), { state: "refused", reason: "registry-unverified" });
      assert.deepEqual(suite.writes, []);
    }

    // 2. Previous serving deployment updating to a new unbuilt head.
    {
      const { runs: [own], suite } = concurrentPreviews(undefined, true, [sha("a"), sha("a")]);
      // Remove the new head's image so planRollout sees build_image: true ("image-required").
      delete suite.images[own.desired.version.image_tag];
      assert.deepEqual(await own.controller.planRollout(), { state: "refused", reason: "image-required" });
      assert.deepEqual(await own.controller.inspectInitialBuild(), {
        state: "refused", reason: "preview-not-verified-empty",
      });
      assert.deepEqual(suite.writes, []);
    }

    // 3. Published image on an otherwise empty first rollout.
    {
      const suite = setup();
      const run = firstRollout(suite, 1);
      assert.equal((await run.controller.planRollout()).action, "provision");
      assert.deepEqual(await run.controller.inspectInitialBuild(), {
        state: "refused", reason: "image-already-published",
      });
      assert.deepEqual(suite.writes, []);
    }

    // 4. Busy build, crashed build, untagged image, unreadable OCI manifest, and empty-stage residue.
    for (const [label, setupFault, expectedReason] of [
      ["active same-head build", ({ candidate }) => {
        candidate.entry.record.owner = {
          run_id: "501", run_attempt: "1", workflow_sha: sha("f"), head_sha: sha("a"),
        };
      }, "build-in-flight"],
      ["active stale-head build", ({ candidate }) => {
        candidate.entry.record.owner = {
          run_id: "501", run_attempt: "1", workflow_sha: sha("f"), head_sha: sha("b"),
        };
      }, "stale-build-in-flight"],
      ["crashed completed build awaiting release", ({ candidate }, _, setOverride) => {
        candidate.entry.record.owner = {
          run_id: "499", run_attempt: "1", workflow_sha: sha("f"), head_sha: sha("a"),
        };
        setOverride((url) => url.host === "api.github.com" && url.pathname.includes("/actions/runs/499")
          ? Response.json({
              ...candidate.run,
              id: 499,
              status: "completed",
              conclusion: "failure",
            })
          : undefined);
      }, "evidence-unknown"],
      ["untagged image in repository", (_, __, setOverride) => {
        setOverride((url) => url.pathname.endsWith("/dockerImages")
          ? Response.json({ dockerImages: [{ name: "bad", uri: "bad", tags: [] }] })
          : undefined);
      }, "registry-unverified"],
      ["unreadable OCI manifest", (_, __, setOverride) => {
        setOverride((url) => url.host.endsWith("-docker.pkg.dev")
          ? new Response(null, { status: 500 })
          : undefined);
      }, "evidence-unknown"],
      ["preview stage residue", (_, data) => {
        data.stage = { items: [{ name: "unexpected" }] };
      }, "stage-not-verified-empty"],
      ["record stage residue", ({ desired }, data) => {
        data.recordStage = () => ({
          items: [{ name: "DeskohubWorkspacePreviewRecord/" + desired.environment_id + "/deployment-record.json" }],
        });
      }, "stage-not-verified-empty"],
      ["leftover revision", (_, data) => {
        data.revisions = { revisions: [{}] };
      }, "preview-not-verified-empty"],
      ["leftover account", (_, data) => {
        data.accounts = { accounts: [{}] };
      }, "preview-not-verified-empty"],
      ["leftover secret", (_, data) => {
        data.secrets = { secrets: [{}] };
      }, "preview-not-verified-empty"],
      ["project queue enqueuer", (_, data) => {
        data.grants = { etag: "test", bindings: [sharedGrant] };
      }, "project-queue-enqueuer"],
      ["unready Vercel deployment", ({ desired }, _, __, suite) => {
        for (const deployment of suite.world.deployments.values()) {
          if (deployment.gitSource?.sha === desired.version.head_sha) deployment.readyState = "BUILDING";
        }
      }, "evidence-unknown"],
      ["initializing Neon branch", (_, __, ___, suite) => {
        suite.world.branches.get("br-pr-1").current_state = "init";
      }, "binding-changed"],
      ["regional Cloud Run revision referencing image repo", ({ desired }, __, setOverride) => {
        setOverride((url) => {
          if (url.searchParams.get("fields")?.startsWith("revisions(") &&
              url.searchParams.get("fields").includes("containers")) {
            const { region, project, image_repository } = desired.resources;
            const name = `projects/${project}/locations/${region}/services/sibling/revisions/sibling-old`;
            const image = image_repository + "@sha256:" + "f".repeat(64);
            return Response.json({ revisions: [{ name, containers: [{ image }] }] });
          }
        });
      }, "image-references-unverified"],
    ]) {
      const suite = setup();
      const data = {};
      let override = () => {};
      const run = emptyInitialRegistry(suite, 1, data, (url, init, current) => override(url, init, current));
      setupFault(run, data, (fn) => { override = fn; }, suite);
      const result = await run.controller.inspectInitialBuild();
      assert.deepEqual(result, { state: "refused", reason: expectedReason }, label);
      assert.deepEqual(suite.writes, []);
    }
  });
});

describe("inspectInitialBuild two-pass drift and generation stability", () => {
  for (const step of ["repository-required", "image-required"]) {
    for (const [label, change] of [
      ["the PR closes", (journey) => { journey.pr.state = "closed"; }],
      ["the lease ends", (journey) => { journey.lease.acquired = false; }],
      ["the approval is replaced", (journey) => { journey.ledger.put(journey.ledger.live().bytes); }],
      ["the deployment confirmation changes", (journey) => {
        journey.journal.at(journey.transport.confirmation).softDeleted.push("919");
      }],
      ["the database endpoint changes", (journey) => {
        const { neon_branch_id } = journey.approvals().approvals[0];
        journey.world.endpoints.get(neon_branch_id)[0].id = "ep-replacement";
      }],
    ]) {
      test(step + " stops if " + label + " during the final history read", async () => {
        const journey = await readyFirstDeployment();
        assert.equal((await journey.approve()).recorded.state, "approved");
        assert.deepEqual(await journey.initializeBuild(), { state: "initialized" });
        const { options } = step === "image-required" ? await installEmptyRepository(journey) : journey;
        let reads = 0;
        let changed = false;
        const controller = createPreviewBuildController({
          ...options,
          request(input, init) {
            const query = new URL(input).searchParams;
            if (query.get("prefix") === journey.candidate.entry.name &&
                query.has("softDeleted") && ++reads === 2) {
              change(journey);
              changed = true;
            }
            return options.request(input, init);
          },
        });
        const result = await controller.inspectInitialBuild();
        assert.equal(changed, true);
        assert.deepEqual(result, { state: "refused", reason: "checkpoint-stale" });
        assertNoWrites(journey, 1);
      });
    }
  }

  test("refuses drift between fresh passes during build-record-required", async () => {
    for (const [label, drift] of [
      ["build record created between passes", (journey) => {
        journey.slot.live = true;
        journey.candidate.entry.generation = "9001";
      }],
      ["approval record generation rewritten with same row", (journey) => {
        journey.ledger.put(journey.ledger.live().bytes);
      }],
      ["branch lease lost", (journey) => {
        journey.lease.acquired = false;
      }],
      ["live PR demand changed", (journey) => {
        journey.pr.body = "## E2E flows\n- payments\n";
      }],
      ["deployment confirmation generation replaced", (journey) => {
        const entry = journey.journal.at(journey.transport.confirmation);
        entry.live = { ...entry.live, generation: String(BigInt(entry.live.generation) + 1n) };
      }],
      ["deployment confirmation soft-deleted", (journey) => {
        journey.journal.at(journey.transport.confirmation).softDeleted.push("919");
      }],
      ["closure confirmation soft-deleted", (journey) => {
        journey.journal.at(drainConfirmationKey(journey.desired.environment_id)).softDeleted.push("919");
      }],
      ["Neon writer endpoint replaced", (journey) => {
        Object.assign(journey.world.endpoints.get(journey.state.binding.neon_branch_id)[0], {
          id: "ep-replaced", host: "ep-replaced.eu-central-1.aws.neon.tech",
        });
      }],
      ["sandbox bucket IAM dirty in second pass", (_, setOverride) => {
        setOverride((url) => url.pathname.endsWith("/iam")
          ? Response.json({ etag: "CAESAA==", version: 1, bindings: [{ role: "roles/storage.admin", members: ["allUsers"] }] })
          : undefined);
      }],
    ]) {
      const journey = await readyFirstDeployment();
      assert.equal((await journey.approve()).recorded?.state, "approved");
      let versionLists = 0;
      let override = () => {};
      const baseRequest = journey.options.request;
      const controller = createPreviewBuildController({
        ...journey.options,
        request: async (input, init) => {
          const url = new URL(input);
          const custom = override(url, init);
          if (custom) return custom;
          const response = await baseRequest(input, init);
          // Two versions=true listings happen in Pass 1 (before and after scans); trigger drift right after Pass 1.
          if (url.searchParams.get("prefix") === journey.candidate.entry.name &&
              url.searchParams.get("versions") === "true" &&
              ++versionLists === 2) {
            drift(journey, (fn) => { override = fn; });
          }
          return response;
        },
      });
      const result = await controller.inspectInitialBuild();
      assert.equal(result.state, "refused", label);
      assertNoWrites(journey, 0);
    }
  });

  test("refuses drift between fresh passes during repository-required", async () => {
    for (const [label, drift] of [
      ["idle build record generation bumped", ({ candidate }) => {
        candidate.entry.generation = "454";
      }],
      ["approval record generation bumped", ({ approvalRecord }) => {
        approvalRecord.generation = "988";
      }],
      ["managed repository created between passes", ({ desired }, suite, setOverride) => {
        const repo = immutableRepository(desired);
        suite.repositories.set("/v1/" + repo.name, repo);
        suite.registryState.putObject(registryKey(desired), previewRegistryRow(desired, repo.createTime));
        setOverride((url) => {
          if (url.hostname === "artifactregistry.googleapis.com") {
            if (url.pathname === "/v1/" + repo.name) return Response.json(repo);
            if (url.pathname.startsWith("/v1/" + repo.name + "/")) {
              return publishedCollection(url, suite.repositories, suite.images);
            }
          }
        });
      }],
      ["active run completed", ({ candidate }) => {
        candidate.run.status = "completed";
        candidate.run.conclusion = "cancelled";
      }],
      ["human environment review revoked", (_, __, setOverride) => {
        setOverride((url) => url.pathname.endsWith("/approvals") ? Response.json([]) : undefined);
      }],
      ["branch lease lost", ({ lease }) => {
        lease.acquired = false;
      }],
      ["live PR demand changed", (_, suite) => {
        suite.world.prs.get(1).body = "## E2E flows\n- payments\n";
      }],
      ["Neon writer endpoint replaced", (_, suite) => {
        Object.assign(suite.world.endpoints.get("br-pr-1")[0], {
          id: "ep-replaced", host: "ep-replaced.eu-central-1.aws.neon.tech",
        });
      }],
    ]) {
      const suite = setup();
      let registryReads = 0;
      let override = () => {};
      const run = beforeRepository(suite, 1, {}, (url, init, current) => {
        const custom = override(url, init);
        if (custom) return custom;
        // Pass 1 performs two Artifact Registry reads (rolloutContext and emptyStage); drift on entry to Pass 2.
        if (url.hostname === "artifactregistry.googleapis.com" && ++registryReads === 3) {
          drift(current, suite, (fn) => { override = fn; });
          return override(url, init);
        }
      });
      const result = await run.controller.inspectInitialBuild();
      assert.equal(result.state, "refused", label);
      assert.deepEqual(suite.writes, []);
    }
  });

  test("refuses drift between fresh passes during image-required", async () => {
    for (const [label, drift, expectedReason] of [
      ["build record generation bumped", ({ candidate }) => {
        candidate.entry.generation = "454";
      }, "initial-build-changed"],
      ["approval record generation bumped", ({ approvalRecord }) => {
        approvalRecord.generation = "988";
      }, "checkpoint-stale"],
      ["registry state row generation rewritten", ({ desired, repo, rowKey }, suite) => {
        suite.registryState.putObject(rowKey, previewRegistryRow(desired, repo.createTime));
      }, "initial-build-changed"],
      ["repository recreated with new createTime", ({ desired, repo, rowKey }, suite) => {
        const recreated = { ...repo, createTime: "2026-12-02T10:00:00Z" };
        suite.repositories.set("/v1/" + repo.name, recreated);
        suite.registryState.putObject(rowKey, previewRegistryRow(desired, recreated.createTime));
      }, "initial-build-changed"],
      ["image published between passes", ({ candidate }, suite) => {
        suite.publish(candidate);
      }, "image-already-published"],
      ["active run completed", ({ candidate }) => {
        candidate.run.status = "completed";
        candidate.run.conclusion = "cancelled";
      }, "checkpoint-stale"],
      ["branch lease lost", ({ lease }) => {
        lease.acquired = false;
      }, "checkpoint-stale"],
      ["live PR demand changed", (_, suite) => {
        suite.world.prs.get(1).body = "## E2E flows\n- payments\n";
      }, "checkpoint-stale"],
      ["Neon writer endpoint replaced", (_, suite) => {
        Object.assign(suite.world.endpoints.get("br-pr-1")[0], {
          id: "ep-replaced", host: "ep-replaced.eu-central-1.aws.neon.tech",
        });
      }, "initial-build-changed"],
    ]) {
      const suite = setup();
      let repoReads = 0;
      let drifted = false;
      const run = emptyInitialRegistry(suite, 1, {}, (url, _, current) => {
        // Pass 1 reads the repository policy 4 times:
        // rolloutContext, createdRepository(before), createdRepository(after), sameRepository.
        // Trigger drift on entry to Pass 2 (the 5th policy read, after Pass 1's stillCurrent succeeded).
        if (!drifted && url.hostname === "artifactregistry.googleapis.com" &&
            url.pathname === "/v1/" + immutableRepository(current.desired).name &&
            ++repoReads === 5) {
          drifted = true;
          drift(current, suite);
        }
      });
      const result = await run.controller.inspectInitialBuild();
      assert.deepEqual(result, { state: "refused", reason: expectedReason }, label);
      assert.deepEqual(suite.writes, []);
    }
  });
});

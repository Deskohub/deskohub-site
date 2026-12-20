import { expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import {
  previewEnvironmentState,
  previewRecordStack,
  previewSandboxProject,
} from "@deskohub/workspace-cloud-run/preview-environment";
import { sandboxServiceAccount } from "../config/stack-config.test-utils";
import { previewAction } from "./preview-environment.test-utils";
import {
  onLastRead,
  type TransportCall,
} from "./preview-review-observations.test-utils";

const previewReviewUrl = new URL(
  "../../scripts/preview-review.mjs",
  import.meta.url
);
const previewReviewScript = fileURLToPath(previewReviewUrl);
const previewReviewModule = await import(previewReviewUrl.href);
const { previewReviewHost } = await import(
  new URL("./review-preview-job.test-utils.mjs", import.meta.url).href
);
const { observeTransport, readerInput } = await import(
  new URL("./preview-review.test-utils.mjs", import.meta.url).href
);
const { createRequestedFoundation } = await import(
  new URL("./create-requested-foundation.mjs", import.meta.url).href
);
const { firstPublicationWorld, publishFirstPreview } = await import(
  new URL("./first-preview-publication.test-utils.mjs", import.meta.url).href
);
const { sha } = await previewAction("provider-inventory.test-utils");

const timeout = 120_000;
const leakPattern =
  /stub-|synthetic-|vercel\.app|postgres|authorization|bearer|dpl_|br-stub|sha256:/i;

type ReviewOutcome = {
  state: string;
  reason?: string;
};

const sharedEnqueuer = {
  role: "roles/cloudtasks.enqueuer",
  members: [
    `serviceAccount:${sandboxServiceAccount("workspace-api", previewSandboxProject)}`,
  ],
};

function assertSafeInitialProvisionOutcome(result: ReviewOutcome) {
  expect(JSON.stringify(result)).not.toMatch(leakPattern);
  const expectedKeys =
    result.state === "initial-provision-required"
      ? ["state"]
      : ["reason", "state"];
  expect(Object.keys(result).sort()).toEqual(expectedKeys);
}

test("the offline command succeeds only for settled advice or a request without demand", () => {
  const { previewReviewExitCode } = previewReviewModule;
  for (const state of [
    "request-frontend",
    "review-binding",
    "binding-recorded",
    "build-record-required",
    "repository-required",
    "image-required",
    "initial-provision-required",
    "verify-closed-drain",
  ]) {
    expect(previewReviewExitCode({ state })).toBe(0);
  }
  expect(previewReviewExitCode({ state: "skipped", reason: "no-demand" })).toBe(
    0
  );
  for (const outcome of [
    { state: "refused", reason: "image-required" },
    { state: "skipped", reason: "other" },
    { state: "wait", reason: "queue-draining" },
    { state: "alert", reason: "database-retired-with-work" },
    { state: "unknown" },
    undefined,
  ]) {
    expect(previewReviewExitCode(outcome)).toBe(1);
  }
});

test(
  "the initial provision review accepts only a published first image on an empty stage and preserves existing choices",
  async () => {
    for (const flows of [undefined, "none"] as const) {
      const world = firstPublicationWorld(1, { flows, installed: true });
      const transport = observeTransport(world.transport.options.request);
      const baseInput = () =>
        readerInput(world.transport.options, { request: transport.request });
      const review = async (input = baseInput()) => {
        const host = previewReviewHost("initial-provision", input);
        const fromCommand = await host.command();
        const fromJob = await host.run();
        expect(fromCommand).toEqual(fromJob);
        expect(host.calls.closed).toBe(host.calls.sessions);
        assertSafeInitialProvisionOutcome(fromCommand);
        return { result: fromCommand, calls: host.calls };
      };

      // Before ledger, frontend request, integration, or approval -> refused, zero writes.
      expect((await review()).result).toEqual({
        state: "refused",
        reason: "approval-unverified",
      });
      expect(await world.initializeLedger()).toEqual({ state: "initialized" });
      expect((await review()).result).toEqual({
        state: "refused",
        reason: "approval-unverified",
      });
      expect((await world.request()).answer?.state).toBe("requested");
      world.integrate();
      expect((await review()).result).toEqual({
        state: "refused",
        reason: "approval-unverified",
      });
      expect(transport.writes).toBeEmpty();
      expect(world.slot.writes).toBeEmpty();
      expect(world.registryWrites).toBeEmpty();

      // After approval, before build record -> refused; existing request and initial-build choices preserved.
      expect((await world.approve()).recorded?.state).toBe("approved");
      expect(await previewReviewHost("request", baseInput()).command()).toEqual(
        {
          state: "binding-recorded",
          next: "reviewed-inspection",
          pr_number: 1,
          head_sha: sha("a"),
        }
      );
      expect(
        await previewReviewHost("initial-build", baseInput()).command()
      ).toEqual({
        state: "build-record-required",
      });
      expect((await review()).result).toEqual({
        state: "refused",
        reason: "build-unverified",
      });

      // After build record initialization, before repository -> refused (repository-required is not initial-provision-required).
      expect(await world.initializeBuild()).toEqual({ state: "initialized" });
      expect(
        await previewReviewHost("initial-build", baseInput()).command()
      ).toEqual({
        state: "repository-required",
      });
      expect((await review()).result).toEqual({
        state: "refused",
        reason: "repository-required",
      });
      expect(world.registryWrites).toBeEmpty();

      // After empty managed repository creation, before image publication -> refused (image-required).
      expect((await world.createRegistry()).state).toBe("repository-created");
      const registryWritesAfterCreate = [...world.registryWrites];
      expect(
        await previewReviewHost("initial-build", baseInput()).command()
      ).toEqual({
        state: "image-required",
      });
      expect((await review()).result).toEqual({
        state: "refused",
        reason: "image-required",
      });

      // Claimed (in-flight build) -> refused (build-in-flight).
      const { claimed, verified } = await world.claim();
      expect(claimed.state).toBe("claimed");
      expect(verified.state).toBe("verified");
      expect((await review()).result).toEqual({
        state: "refused",
        reason: "build-in-flight",
      });
      expect(transport.writes).toBeEmpty();

      // Published & released first image with empty stage -> initial-provision-required.
      expect((await world.publish()).state).toBe("published");
      const ready = await review();
      expect(ready.result).toEqual({ state: "initial-provision-required" });
      expect(ready.calls.pull).toBeGreaterThan(1);
      expect(ready.calls.sessions).toBeGreaterThan(0);
      expect(ready.calls.requests).toBeGreaterThan(0);
      expect(transport.writes).toBeEmpty();
      expect(world.registryWrites).toEqual(registryWritesAfterCreate);

      // Advice grants no authority: never accepted by any controller gate.
      const controller = world.controller();
      expect((await controller.prepareProvision(ready.result)).state).toBe(
        "refused"
      );
      expect((await controller.recheckProvision(ready.result)).state).toBe(
        "refused"
      );
      expect((await controller.beginFoundation(ready.result)).state).toBe(
        "refused"
      );
      expect((await controller.prepareProbe(ready.result)).state).toBe(
        "refused"
      );
      expect((await controller.recheckRollout(ready.result)).state).toBe(
        "refused"
      );
      expect((await controller.beforeBuild(ready.result)).state).toBe(
        "refused"
      );

      // Existing open-review choices remain unaffected at the published-first-image stage.
      expect(await previewReviewHost("request", baseInput()).command()).toEqual(
        {
          state: "binding-recorded",
          next: "reviewed-inspection",
          pr_number: 1,
          head_sha: sha("a"),
        }
      );
      expect(
        await previewReviewHost("initial-build", baseInput()).command()
      ).toEqual({
        state: "refused",
        reason: "image-already-published",
      });

      // After provisioning (serving/reuse) -> refuses without installation reader and refuses zero-IO with it.
      const { result: provisioned } = await world.provision();
      expect(provisioned.state).toBe("publishing-configured");

      const provisionedTransport = observeTransport(
        world.publication.provisioned.options.request
      );
      const provisionedOptions = {
        ...world.transport.options,
        ...world.publication.provisioned.options,
        request: provisionedTransport.request,
      };
      const reuseInput = readerInput(provisionedOptions);
      delete reuseInput.bindingJournalToken;
      expect((await review(reuseInput)).result).toEqual({
        state: "refused",
        reason: "provision-not-required",
      });
      expect(provisionedTransport.writes).toBeEmpty();

      const installedHost = previewReviewHost(
        "initial-provision",
        readerInput(provisionedOptions)
      );
      expect(await installedHost.command()).toEqual({
        state: "refused",
        reason: "controller-unconfigured",
      });
      expect(await installedHost.run()).toEqual({
        state: "refused",
        reason: "controller-unconfigured",
      });
      expect(installedHost.calls).toEqual({
        sessions: 0,
        closed: 0,
        pull: 0,
        requests: 0,
      });
      expect(transport.writes).toBeEmpty();
    }
  },
  timeout
);

test(
  "the Node command loads without provisioning dependencies and rejects unrelated readers",
  () => {
    const world = firstPublicationWorld(1, { installed: true });
    // Offline Node-only CLI host compatibility check (loads pure .mjs graph without Bun/TS).
    const nodeModeOff = spawnSync(
      "node",
      [previewReviewScript, "initial-provision"],
      {
        env: { PATH: process.env.PATH, WORKSPACE_PREVIEW_MODE: "off" },
        encoding: "utf8",
      }
    );
    expect(nodeModeOff.error).toBeUndefined();
    expect(nodeModeOff.status).toBe(1);
    expect(JSON.parse(nodeModeOff.stdout)).toEqual({
      state: "refused",
      reason: "mode-off",
    });

    const nodeExtraReader = spawnSync(
      "node",
      [previewReviewScript, "initial-provision"],
      {
        env: {
          PATH: process.env.PATH,
          ...previewReviewHost(
            "initial-provision",
            readerInput(world.transport.options)
          ).settings,
          WORKSPACE_PREVIEW_BINDING_READER: "synthetic-extra-binding-reader",
        },
        encoding: "utf8",
      }
    );
    expect(nodeExtraReader.error).toBeUndefined();
    expect(nodeExtraReader.status).toBe(1);
    expect(JSON.parse(nodeExtraReader.stdout)).toEqual({
      state: "refused",
      reason: "controller-unconfigured",
    });
  },
  timeout
);

test(
  "refuses project-queue enqueuers, partial or already opened stages, and mid-flight stage or image drift",
  async () => {
    const world = firstPublicationWorld(1, { installed: true });
    await publishFirstPreview(world, { until: "publish" });
    const envId = world.desired.environment_id;
    const envStagePrefix = `${previewEnvironmentState.stack}/${envId}/`;
    const recordStagePrefix = `${previewRecordStack}/${envId}/`;
    const [firstQueueName] = Object.values(world.desired.resources.queues);
    expect(firstQueueName).toBeString();
    const firstServiceName = world.desired.resources.services.api;

    let hook: ((call: TransportCall) => Response | undefined) | undefined;
    const transport = observeTransport(
      world.transport.options.request,
      (call: TransportCall) => hook?.(call)
    );
    const runProvisionReview = () =>
      previewReviewHost(
        "initial-provision",
        readerInput(world.transport.options, { request: transport.request })
      ).command();

    expect(await runProvisionReview()).toEqual({
      state: "initial-provision-required",
    });
    const baselineReads: TransportCall[] = transport.calls.slice();

    const declined = async (reason?: string) => {
      const result = await runProvisionReview();
      assertSafeInitialProvisionOutcome(result);
      expect(result.state).toBe("refused");
      if (reason !== undefined) expect(result.reason).toBe(reason);
      expect(transport.writes).toBeEmpty();
    };

    // Project-level cloudtasks.enqueuer grant refuses before and after recheckProvision.
    world.suite.projectPolicy.bindings = [sharedEnqueuer];
    await declined("project-queue-enqueuer");
    world.suite.projectPolicy.bindings = [];

    // Project IAM policy read error refuses fail-closed.
    const isProjectPolicy = (call: TransportCall) =>
      call.host === "cloudresourcemanager.googleapis.com" &&
      call.path.endsWith(":getIamPolicy");
    hook = (call) =>
      isProjectPolicy(call) ? new Response(null, { status: 503 }) : undefined;
    await declined("project-queue-unverified");
    hook = undefined;

    // Project-level enqueuer appearing only on the final post-recheck policy read refuses.
    hook = onLastRead(baselineReads, isProjectPolicy, () => {
      world.suite.projectPolicy.bindings = [sharedEnqueuer];
    });
    await declined("project-queue-enqueuer");
    world.suite.projectPolicy.bindings = [];
    hook = undefined;

    // Already opened Alchemy stage (environment stack or record stack) refuses.
    for (const prefix of [envStagePrefix, recordStagePrefix]) {
      hook = (call) =>
        call.host === "storage.googleapis.com" && call.prefix === prefix
          ? Response.json({ items: [{ name: `${prefix}lease.json` }] })
          : undefined;
      await declined("stage-not-verified-empty");
      hook = undefined;
    }

    // Mid-flight stage opening during recheckProvision (last environment stage listing) refuses.
    const isEnvStage = (call: TransportCall) =>
      call.host === "storage.googleapis.com" && call.prefix === envStagePrefix;
    let remainingEnvStage = baselineReads.filter(isEnvStage).length;
    expect(remainingEnvStage).toBeGreaterThanOrEqual(4);
    hook = (call) => {
      if (isEnvStage(call) && --remainingEnvStage === 0) {
        return Response.json({
          items: [{ name: `${envStagePrefix}lease.json` }],
        });
      }
      return undefined;
    };
    await declined("stage-not-verified-empty");
    hook = undefined;

    // Cloud Run revision residue, IAM account residue, Secret Manager secret residue, and PR project grant residue refuse.
    const residueCases: Array<
      [string, (call: TransportCall) => Response | undefined]
    > = [
      [
        "cloud run revision residue",
        (call) =>
          call.host === "run.googleapis.com" &&
          call.path.endsWith("/services/-/revisions")
            ? Response.json({
                revisions: [
                  {
                    name: `projects/${previewSandboxProject}/locations/europe-west1/services/${firstServiceName}/revisions/${firstServiceName}-00001`,
                    labels: world.desired.resources.labels,
                  },
                ],
              })
            : undefined,
      ],
      [
        "iam service account residue",
        (call) =>
          call.host === "iam.googleapis.com" &&
          call.path.endsWith("/serviceAccounts")
            ? Response.json({
                accounts: [
                  {
                    name: `projects/${previewSandboxProject}/serviceAccounts/${world.desired.resources.service_accounts.api}`,
                    email: world.desired.resources.service_accounts.api,
                    projectId: previewSandboxProject,
                  },
                ],
              })
            : undefined,
      ],
      [
        "secret manager residue",
        (call) =>
          call.host === "secretmanager.googleapis.com" &&
          call.path.endsWith("/secrets")
            ? Response.json({
                secrets: [
                  {
                    name: `projects/${previewSandboxProject}/secrets/${envId}-database-url`,
                  },
                ],
              })
            : undefined,
      ],
    ];
    for (const [, responder] of residueCases) {
      hook = responder;
      await declined("preview-not-verified-empty");
      hook = undefined;
    }

    // PR-scoped project IAM grant residue refuses.
    world.suite.projectPolicy.bindings = [
      {
        role: "roles/viewer",
        members: [
          `serviceAccount:${world.desired.resources.service_accounts.api}`,
        ],
      },
    ];
    await declined("preview-not-verified-empty");
    world.suite.projectPolicy.bindings = [];

    // Partial stage with a real foundation applied (queues, accounts, secret, Alchemy rows present, no services yet) refuses.
    const partialWorld = firstPublicationWorld(1, { installed: false });
    await publishFirstPreview(partialWorld, { until: "publish" });
    const partialRun = partialWorld.sandbox.forBuild({
      ...partialWorld,
      options: partialWorld.options,
    });
    expect(await createRequestedFoundation(partialRun.options)).toEqual({
      state: "foundation-created",
      pr_number: 1,
      head_sha: sha("a"),
    });
    const partialTransport = observeTransport(partialRun.options.request);
    const partialResult = await previewReviewHost(
      "initial-provision",
      readerInput(
        { ...partialWorld.transport.options, ...partialRun.options },
        { request: partialTransport.request }
      )
    ).command();
    assertSafeInitialProvisionOutcome(partialResult);
    expect(partialResult).toEqual({
      state: "refused",
      reason: "evidence-unknown",
    });
    expect(partialTransport.writes).toBeEmpty();

    // Partial stage with a subset of Cloud Run services already running refuses without trying to recover or update.
    const partialServicesWorld = firstPublicationWorld(1, { installed: false });
    await publishFirstPreview(partialServicesWorld, { until: "provision" });
    const servicesToDrop = Object.entries(
      partialServicesWorld.desired.resources.services
    )
      .filter(([role]) => role !== "api")
      .map(
        ([, name]) =>
          `projects/${previewSandboxProject}/locations/europe-west1/services/${name}`
      );
    for (const key of servicesToDrop) {
      partialServicesWorld.sandbox.running.delete(key);
    }
    const partialServicesTransport = observeTransport(
      partialServicesWorld.publication.provisioned.options.request
    );
    const partialServicesResult = await previewReviewHost(
      "initial-provision",
      readerInput(
        {
          ...partialServicesWorld.transport.options,
          ...partialServicesWorld.publication.provisioned.options,
        },
        { request: partialServicesTransport.request }
      )
    ).command();
    assertSafeInitialProvisionOutcome(partialServicesResult);
    expect(partialServicesResult).toEqual({
      state: "refused",
      reason: "initial-provision-required",
    });
    expect(partialServicesTransport.writes).toBeEmpty();

    // Mid-flight image removal during the final manifest verification (tag-moving) refuses without rebuilding.
    const imageTag = world.desired.version.image_tag;
    const savedImage = world.suite.images[imageTag];
    const isManifest = (call: TransportCall) =>
      call.host === "europe-west1-docker.pkg.dev" &&
      call.path.includes(`/manifests/${imageTag}`);
    hook = onLastRead(baselineReads, isManifest, () => {
      delete world.suite.images[imageTag];
    });
    await declined("evidence-unknown");
    world.suite.images[imageTag] = savedImage;

    // Image disappearing between planRollout and prepareProvision refuses as image-required without rebuilding.
    let manifestReads = 0;
    hook = (call) => {
      if (isManifest(call) && ++manifestReads === 3) {
        delete world.suite.images[imageTag];
      }
      return undefined;
    };
    await declined("image-required");
    world.suite.images[imageTag] = savedImage;
    hook = undefined;

    // Verify existing queue read error fails closed (never infers absent).
    hook = (call) =>
      call.host === "cloudtasks.googleapis.com" &&
      call.path.endsWith(`/queues/${firstQueueName}`)
        ? new Response(null, { status: 503 })
        : undefined;
    await declined("evidence-unknown");
    hook = undefined;

    // Clean baseline recovers once faults are cleared.
    expect(await runProvisionReview()).toEqual({
      state: "initial-provision-required",
    });
  },
  timeout
);

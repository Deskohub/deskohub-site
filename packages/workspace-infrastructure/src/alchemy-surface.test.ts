import { describe, expect, test } from "bun:test";
import { existsSync } from "node:fs";
import * as ArtifactRegistry from "@alchemy.run/gcp/ArtifactRegistry";
import * as CloudScheduler from "@alchemy.run/gcp/CloudScheduler";
import * as CloudTasks from "@alchemy.run/gcp/CloudTasks";
import * as IAM from "@alchemy.run/gcp/IAM";
import * as Logging from "@alchemy.run/gcp/Logging";
import * as Monitoring from "@alchemy.run/gcp/Monitoring";
import * as Run from "@alchemy.run/gcp/Run";
import * as Storage from "@alchemy.run/gcp/Storage";
import { testEmailAddress } from "@deskohub/test-email";
import { isOutput } from "alchemy/Output";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Redacted from "effect/Redacted";
import packageJson from "../package.json";
import {
  decodeWorkspaceStackConfig,
  ImageDigest,
  type WorkspaceStackConfig,
} from "./config/stack-config";
import {
  previewConfig,
  productionConfig,
  sandboxConfig,
  sandboxConfigInput,
} from "./config/stack-config.test-utils";
import { workspaceQueueContracts } from "./contracts/queue-contracts";
import { workspaceScheduleContracts } from "./contracts/schedule-contracts";
import { alchemyStackCommand } from "./release/alchemy-service-apply";
import { ReleaseServiceReadback } from "./release/release-platform";
import { workersServing } from "./release/release-readback.test-utils";
import { promote, settleApply, stage } from "./release/release-reconciler";
import {
  emptyReleaseRecord,
  GitSha,
  type ReleaseRecord,
} from "./release/release-record";
import {
  makeInMemoryReleaseRecordStore,
  ReleaseRecordStore,
} from "./release/release-record-store";
import { requireStackWriter } from "./release/release-writer";
import {
  heldBy,
  runAsHolder,
  testWriterToken,
} from "./release/release-writer.test-utils";
import { CloudRunDomainMapping } from "./resources/cloud-run-domain-mapping";
import {
  alertPolicyDeclarations,
  artifactRepositoryProps,
  mobileUpdatesBucketProps,
  mobileUpdatesPublisherGrant,
  secretAccessorGrants,
  serviceInvokerGrants,
} from "./resources/platform-declarations";
import { queueProps } from "./resources/queue-declarations";
import { scheduleJobProps } from "./resources/schedule-declarations";
import {
  apiServiceProps,
  apiTemplateSpecFingerprint,
  templateSpecAnnotation,
  webhooksServiceProps,
  workerServiceProps,
} from "./resources/service-declarations";
import { workloadUrl, workspaceImagePinTag } from "./resources/workload-names";
import { evaluate } from "./stack-evaluation.test-utils";
import { workspaceSurfaceClassification } from "./surface-classification";
import {
  declareRecordedWorkspaceServices,
  declareWorkspaceFoundation,
  declareWorkspaceServices,
} from "./workspace-stack";

const countBy = (values: ReadonlyArray<string>) => {
  const counts: Record<string, number> = {};
  for (const value of values) {
    counts[value] = (counts[value] ?? 0) + 1;
  }
  return counts;
};

const installedVersion = async (name: string) =>
  (
    await Bun.file(
      new URL(`../node_modules/${name}/package.json`, import.meta.url)
    ).json()
  ).version;

const now = DateTime.makeUnsafe("2026-11-22T10:00:00Z");
const digest = ImageDigest.make(`sha256:${"1".repeat(64)}`);

/** A record whose first release is serving. */
const servingRecord = () => {
  const staged = Effect.runSync(
    stage(emptyReleaseRecord, {
      expectedGeneration: 0,
      sha: GitSha.make("a".repeat(40)),
      imageDigest: digest,
      origin: "cloud-run",
      liveTemplate: null,
      now,
    })
  );
  const pending = Effect.runSync(
    promote(staged.record, {
      expectedGeneration: 1,
      releaseId: staged.releaseId,
      now,
      candidateReadback: null,
    })
  );
  return Effect.runSync(
    settleApply(pending, {
      expectedGeneration: 2,
      readback: {
        servingRevision: "workspace-api-r1-aaaaaaa",
        servingImageDigest: digest,
        trafficGeneration: 1,
      },
      workers: workersServing(digest),
      now,
    })
  );
};

/** A readback for declarations that must not consult the live services. */
const unconsultedReadback = ReleaseServiceReadback.of({
  service: () => Effect.die(new Error("the declaration read a live service")),
  revision: () => Effect.die(new Error("the declaration read a live revision")),
});

describe("Alchemy beta.87 surface", () => {
  test("pins exact versions and installs exactly them", async () => {
    expect(packageJson.dependencies).toEqual({
      "@alchemy.run/docker": "2.0.0-beta.87",
      "@alchemy.run/gcp": "2.0.0-beta.87",
      "@deskohub/workspace-cloud-run": "workspace:*",
      "@deskohub/workspace-rpc": "workspace:*",
      "@distilled.cloud/gcp": "1.0.0-rc.20",
      "@effect/platform-bun": "4.1.4",
      "@effect/platform-node": "4.1.4",
      alchemy: "2.0.0-beta.87",
      effect: "4.1.4",
      pg: "8.23.1",
    });
    expect(await installedVersion("pg")).toBe("8.23.1");
    expect(await installedVersion("@alchemy.run/docker")).toBe("2.0.0-beta.87");
    expect(await installedVersion("@alchemy.run/gcp")).toBe("2.0.0-beta.87");
    expect(await installedVersion("@distilled.cloud/gcp")).toBe("1.0.0-rc.20");
    expect(await installedVersion("alchemy")).toBe("2.0.0-beta.87");
    expect(await installedVersion("effect")).toBe("4.1.4");
  });

  test("names only resource types the stack's providers define", () => {
    const constructors = new Map<string, { readonly Type: string }>(
      Object.entries({
        "GCP.ArtifactRegistry.Repository": ArtifactRegistry.Repository,
        "GCP.CloudScheduler.Job": CloudScheduler.Job,
        "GCP.CloudTasks.Queue": CloudTasks.Queue,
        "GCP.IAM.Member": IAM.Member,
        "GCP.Logging.Metric": Logging.Metric,
        "GCP.Monitoring.AlertPolicy": Monitoring.AlertPolicy,
        "GCP.Storage.Bucket": Storage.Bucket,
        // The package's own provider, registered in alchemy.run.ts.
        "DeskohubWorkspace.CloudRunDomainMapping": CloudRunDomainMapping,
      })
    );
    const alchemyOwned = workspaceSurfaceClassification.flatMap((item) =>
      item.owner.kind === "alchemy" ? [item.owner.resourceType] : []
    );
    for (const resourceType of alchemyOwned) {
      if (resourceType === "GCP.Run.Service") {
        expect(Run.Service).toBeFunction();
        continue;
      }
      expect(constructors.get(resourceType)?.Type).toBe(resourceType);
    }
    // No load balancer, CDN, Cloud Armor or log exclusion fronts the
    // IAM-private services, and nothing is owned by Terraform.
    expect(alchemyOwned.filter((type) => /^GCP\.Compute\./.test(type))).toEqual(
      []
    );
    expect(
      new Set(workspaceSurfaceClassification.map((item) => item.owner.kind))
    ).toEqual(
      new Set(["alchemy", "owner-bootstrap", "release-flow", "deferred"])
    );
  });

  test("grants each queue's producers enqueue access on that queue alone", async () => {
    const enqueuers = async (config: typeof sandboxConfig) => {
      const evaluated = await evaluate(declareWorkspaceFoundation(config));
      expect(evaluated.exit._tag).toBe("Success");
      return Object.fromEntries(
        Object.entries(evaluated.resources).filter(
          ([, entry]) =>
            entry.Type === "GCP.IAM.Member" &&
            entry.Props.role === "roles/cloudtasks.enqueuer"
        )
      );
    };
    const {
      apiRuntime,
      tasksWorkerRuntime,
      schedulerWorkerRuntime,
      webhooksRuntime,
    } = sandboxConfig.serviceAccounts;
    const dormant = await enqueuers(sandboxConfig);
    expect(
      Object.fromEntries(
        Object.entries(dormant).map(([id, entry]) => [id, entry.Props.member])
      )
    ).toEqual({
      WorkspaceEmailCampaignSendEnqueuerApi: `serviceAccount:${apiRuntime}`,
      WorkspaceEmailCampaignSendEnqueuerSchedulerWorker: `serviceAccount:${schedulerWorkerRuntime}`,
      WorkspaceEmailAutomationUnitEnqueuerSchedulerWorker: `serviceAccount:${schedulerWorkerRuntime}`,
      WorkspaceEmailAutomationUnitEnqueuerTasksWorker: `serviceAccount:${tasksWorkerRuntime}`,
      WorkspaceFioAccountPollEnqueuerApi: `serviceAccount:${apiRuntime}`,
      WorkspaceFioAccountPollEnqueuerTasksWorker: `serviceAccount:${tasksWorkerRuntime}`,
      WorkspaceLatePaymentRecoveryEnqueuerTasksWorker: `serviceAccount:${tasksWorkerRuntime}`,
      WorkspaceLatePaymentRecoveryEnqueuerSchedulerWorker: `serviceAccount:${schedulerWorkerRuntime}`,
      WorkspaceLatePaymentRecoveryEnqueuerApi: `serviceAccount:${apiRuntime}`,
      WorkspaceLatePaymentRecoveryEnqueuerWebhooks: `serviceAccount:${webhooksRuntime}`,
      WorkspacePaidFulfillmentEnqueuerApi: `serviceAccount:${apiRuntime}`,
      WorkspacePaidFulfillmentEnqueuerTasksWorker: `serviceAccount:${tasksWorkerRuntime}`,
      WorkspacePaidFulfillmentEnqueuerSchedulerWorker: `serviceAccount:${schedulerWorkerRuntime}`,
      WorkspacePaidFulfillmentEnqueuerWebhooks: `serviceAccount:${webhooksRuntime}`,
      WorkspaceReservationHoldCleanupEnqueuerApi: `serviceAccount:${apiRuntime}`,
      WorkspaceReservationHoldCleanupEnqueuerTasksWorker: `serviceAccount:${tasksWorkerRuntime}`,
      WorkspaceReservationHoldCleanupEnqueuerSchedulerWorker: `serviceAccount:${schedulerWorkerRuntime}`,
    });
    for (const entry of Object.values(dormant)) {
      expect(entry.Props.kind).toBe("cloudtasks.queue");
      expect(isOutput(entry.Props.name)).toBe(true);
    }

    const enabled = await enqueuers({
      ...sandboxConfig,
      cacheInvalidationFrontendOrigin: "https://frontend.workspace.test",
    });
    for (const [workload, account] of [
      ["Api", apiRuntime],
      ["TasksWorker", tasksWorkerRuntime],
      ["SchedulerWorker", schedulerWorkerRuntime],
      ["Webhooks", webhooksRuntime],
    ]) {
      expect(
        enabled[`WorkspaceCacheInvalidationEnqueuer${workload}`]?.Props.member
      ).toBe(`serviceAccount:${account}`);
    }
    expect(Object.keys(enabled)).toHaveLength(Object.keys(dormant).length + 4);
  });

  test("lets each queue publisher act as the tasks invoker", async () => {
    const { exit, resources } = await evaluate(
      declareWorkspaceFoundation(productionConfig)
    );
    expect(exit._tag).toBe("Success");
    const { projectId, serviceAccounts } = productionConfig;
    const actAs = Object.fromEntries(
      Object.entries(resources).filter(
        ([, entry]) =>
          entry.Type === "GCP.IAM.Member" &&
          entry.Props.role === "roles/iam.serviceAccountUser"
      )
    );
    const tasksInvoker = {
      kind: "iam.serviceAccount",
      name: `projects/${projectId}/serviceAccounts/${serviceAccounts.tasksInvoker}`,
      role: "roles/iam.serviceAccountUser",
    };
    expect(actAs).toEqual({
      TasksInvokerActAsApi: expect.objectContaining({
        Props: {
          ...tasksInvoker,
          member: `serviceAccount:${serviceAccounts.apiRuntime}`,
        },
      }),
      TasksInvokerActAsTasksWorker: expect.objectContaining({
        Props: {
          ...tasksInvoker,
          member: `serviceAccount:${serviceAccounts.tasksWorkerRuntime}`,
        },
      }),
      TasksInvokerActAsSchedulerWorker: expect.objectContaining({
        Props: {
          ...tasksInvoker,
          member: `serviceAccount:${serviceAccounts.schedulerWorkerRuntime}`,
        },
      }),
      TasksInvokerActAsWebhooks: expect.objectContaining({
        Props: {
          ...tasksInvoker,
          member: `serviceAccount:${serviceAccounts.webhooksRuntime}`,
        },
      }),
    });
  });

  test("registers every foundation resource under a distinct logical ID", async () => {
    const enabled = await evaluate(
      declareWorkspaceFoundation({ ...sandboxConfig, schedulesEnabled: true })
    );
    expect(enabled.exit._tag).toBe("Success");
    const types = Object.values(enabled.resources).map((entry) => entry.Type);
    expect(countBy(types)).toEqual({
      "GCP.ArtifactRegistry.Repository": 1,
      "GCP.Storage.Bucket": 1,
      // Mobile updates grants, one enqueuer grant per queue producer and one
      // tasks invoker actAs grant per queue publisher.
      "GCP.IAM.Member": 24,
      "GCP.CloudTasks.Queue": 7,
      "GCP.CloudScheduler.Job": 10,
      "GCP.Monitoring.AlertPolicy": 4,
    });
    // The publisher and API reader grants name the declared bucket's output.
    for (const id of [
      "MobileUpdatesPublisher",
      "MobileUpdatesPublisherRead",
      "MobileUpdatesApiRead",
    ]) {
      expect(isOutput(enabled.resources[id]?.Props.name)).toBe(true);
    }
    expect(enabled.resources.MobileUpdatesPublisherRead?.Props.role).toBe(
      "roles/storage.legacyObjectReader"
    );
    expect(enabled.resources.MobileUpdatesApiRead?.Props).toMatchObject({
      role: "roles/storage.objectViewer",
      member: `serviceAccount:${sandboxConfig.serviceAccounts.apiRuntime}`,
    });
  });

  test("declares no Scheduler job where schedules are not authorized", async () => {
    const disabled = await evaluate(declareWorkspaceFoundation(sandboxConfig));
    expect(disabled.exit._tag).toBe("Success");
    expect(
      Object.values(disabled.resources).filter(
        (entry) => entry.Type === "GCP.CloudScheduler.Job"
      )
    ).toEqual([]);
  });

  test("declares the paused proof tick job only for a run-suffixed sandbox", async () => {
    const proofRun = await evaluate(
      declareWorkspaceFoundation(
        Effect.runSync(
          decodeWorkspaceStackConfig({
            ...sandboxConfigInput,
            disposableQueueSuffix: "r42-1",
          })
        )
      )
    );
    expect(proofRun.exit._tag).toBe("Success");
    const jobs = Object.values(proofRun.resources).filter(
      (entry) => entry.Type === "GCP.CloudScheduler.Job"
    );
    const schedulerUrl = workloadUrl(sandboxConfig, "scheduler-worker");
    expect(jobs.map((job) => job.Props)).toEqual([
      expect.objectContaining({
        jobId: "workspace-proof-tick-r42-1",
        paused: true,
        httpTarget: expect.objectContaining({
          uri: `${schedulerUrl}/api/cron/workspace/proof-tick`,
          oidcToken: {
            serviceAccountEmail: sandboxConfig.serviceAccounts.schedulerInvoker,
            audience: schedulerUrl,
          },
        }),
      }),
    ]);
    const production = await evaluate(
      declareWorkspaceFoundation(productionConfig)
    );
    expect(
      Object.values(production.resources).some(
        (entry) => entry.Props.jobId?.startsWith("workspace-proof-") === true
      )
    ).toBe(false);
  });

  test("registers API-only RPC monitoring in production without enabling schedules", async () => {
    const { exit, resources } = await evaluate(
      declareWorkspaceFoundation(productionConfig)
    );
    expect(exit._tag).toBe("Success");
    expect(
      Object.values(resources).some(
        ({ Type }) => Type === "GCP.CloudScheduler.Job"
      )
    ).toBe(false);
    const filter =
      'resource.type = "cloud_run_revision" AND resource.labels.service_name = "workspace-api" AND jsonPayload.event = "rpc_outcome"';
    expect(resources.RpcTypedFailures?.Props.filter).toBe(
      `${filter} AND jsonPayload.annotations.rpcOutcome = "typed_failure"`
    );
    expect(isOutput(resources.RpcTypedFailureAlert?.Props.conditions)).toBe(
      true
    );
    expect(resources.RpcTypedFailureAlert?.Props.severity).toBe("WARNING");
    expect(resources.RpcDefectAlert?.Props).toMatchObject({
      severity: "ERROR",
      conditions: [
        {
          conditionMatchedLog: {
            filter: `${filter} AND jsonPayload.annotations.rpcOutcome = "defect"`,
          },
        },
      ],
    });
  });

  test("fails closed for preview services until IAP exists", async () => {
    const preview = await evaluate(
      declareWorkspaceServices(previewConfig, servingRecord(), now)
    );
    expect(preview.exit._tag).toBe("Failure");
    expect(preview.resources).toEqual({});
  });

  test("orders service grants by output references", async () => {
    const initial = await evaluate(
      declareWorkspaceServices(sandboxConfig, emptyReleaseRecord, now)
    );
    expect(initial.exit._tag).toBe("Success");
    expect(initial.resources).toEqual({});

    const served = await evaluate(
      Effect.gen(function* () {
        yield* declareWorkspaceFoundation(sandboxConfig);
        return yield* declareWorkspaceServices(
          sandboxConfig,
          servingRecord(),
          now
        );
      })
    );
    expect(served.exit._tag).toBe("Success");
    const { resources } = served;
    expect(
      countBy(Object.values(resources).map((entry) => entry.Type))
    ).toMatchObject({
      "GCP.Run.Service": 4,
      // Twenty-four foundation grants, four invokers and two secret accessors.
      "GCP.IAM.Member": 30,
    });
    for (const id of [
      "TasksWorkerInvoker",
      "SchedulerWorkerInvoker",
      "FrontendApiInvoker",
      "DeployerApiInvoker",
    ]) {
      expect(isOutput(resources[id]?.Props.name)).toBe(true);
    }
    const secretOf = (id: string) =>
      resources[id]?.Props.template.containers[0].env.find(
        (env: { name: string }) => env.name === "DATABASE_URL"
      )?.valueSource.secretKeyRef;
    for (const id of ["WorkspaceApi", "WorkspaceTasksWorker"]) {
      expect(isOutput(secretOf(id)?.secret)).toBe(true);
      expect(secretOf(id)?.version).toBe("3");
    }
    expect(secretOf("WorkspaceSchedulerWorker")).toBeUndefined();
  });

  test("lets only the frontend, and in the sandbox the deployer, invoke the API", async () => {
    const invokersOf = async (config: WorkspaceStackConfig) => {
      const served = await evaluate(
        declareWorkspaceServices(config, servingRecord(), now)
      );
      expect(served.exit._tag).toBe("Success");
      return Object.entries(served.resources)
        .filter(([, entry]) => entry.Props.role === "roles/run.invoker")
        .map(([id, entry]) => ({
          id,
          service: Bun.inspect(entry.Props.name),
          member: entry.Props.member,
        }));
    };
    expect(await invokersOf(sandboxConfig)).toEqual([
      {
        id: "TasksWorkerInvoker",
        service: "WorkspaceTasksWorker.name",
        member: `serviceAccount:${sandboxConfig.serviceAccounts.tasksInvoker}`,
      },
      {
        id: "SchedulerWorkerInvoker",
        service: "WorkspaceSchedulerWorker.name",
        member: `serviceAccount:${sandboxConfig.serviceAccounts.schedulerInvoker}`,
      },
      {
        id: "FrontendApiInvoker",
        service: "WorkspaceApi.name",
        member: `serviceAccount:${sandboxConfig.serviceAccounts.frontendInvoker}`,
      },
      {
        id: "DeployerApiInvoker",
        service: "WorkspaceApi.name",
        member: `serviceAccount:${sandboxConfig.serviceAccounts.deployer}`,
      },
    ]);
    const production = await invokersOf(productionConfig);
    expect(production.map((grant) => grant.id)).toEqual([
      "TasksWorkerInvoker",
      "SchedulerWorkerInvoker",
      "FrontendApiInvoker",
      "DeployerApiInvoker",
    ]);
    // No service is public through IAM, and no grant names the webhooks
    // service: its invoker check is off instead.
    const grants = [...(await invokersOf(sandboxConfig)), ...production];
    expect(
      grants.filter((grant) =>
        /allUsers|allAuthenticatedUsers/.test(grant.member)
      )
    ).toEqual([]);
    expect(
      grants.filter((grant) => grant.service.includes("WorkspaceWebhooks"))
    ).toEqual([]);
  });

  test("turns the invoker IAM check off for the webhooks service alone", async () => {
    for (const config of [sandboxConfig, productionConfig]) {
      const served = await evaluate(
        declareWorkspaceServices(config, servingRecord(), now)
      );
      expect(served.exit._tag).toBe("Success");
      const services = Object.entries(served.resources).filter(
        ([, entry]) => entry.Type === "GCP.Run.Service"
      );
      expect(
        Object.fromEntries(
          services.map(([id, entry]) => [id, entry.Props.invokerIamDisabled])
        )
      ).toEqual({
        WorkspaceApi: false,
        WorkspaceTasksWorker: false,
        WorkspaceSchedulerWorker: false,
        WorkspaceWebhooks: true,
      });
      // Nothing anywhere in the stack names a public principal.
      expect(Bun.inspect(served.resources)).not.toMatch(
        /allUsers|allAuthenticatedUsers/
      );
    }
  });

  test("maps the webhooks custom domain and advertises its origin only when each is configured", async () => {
    const declared = async (config: WorkspaceStackConfig) => {
      const served = await evaluate(
        declareWorkspaceServices(config, servingRecord(), now)
      );
      expect(served.exit._tag).toBe("Success");
      return served;
    };
    const webhooksOrigins = (
      resources: Awaited<ReturnType<typeof declared>>["resources"]
    ) =>
      Object.fromEntries(
        Object.entries(resources)
          .filter(([, entry]) => entry.Type === "GCP.Run.Service")
          .map(([id, entry]) => [
            id,
            entry.Props.template.containers[0].env.find(
              (env: { name: string }) =>
                env.name === "WORKSPACE_WEBHOOKS_ORIGIN"
            )?.value,
          ])
      );

    const unmapped = await declared(productionConfig);
    expect(
      Object.values(unmapped.resources).filter(
        (entry) => entry.Type === "DeskohubWorkspace.CloudRunDomainMapping"
      )
    ).toEqual([]);
    expect(Object.values(webhooksOrigins(unmapped.resources))).toEqual([
      undefined,
      undefined,
      undefined,
      undefined,
    ]);

    const mapped = await declared({
      ...productionConfig,
      webhooksCustomDomain: "webhooks.workspace.deskohub.cz",
    });
    const mapping = mapped.resources.WebhooksDomainMapping;
    expect(mapping?.Type).toBe("DeskohubWorkspace.CloudRunDomainMapping");
    expect(mapping?.Props).toMatchObject({
      project: productionConfig.projectId,
      region: productionConfig.region,
      domain: "webhooks.workspace.deskohub.cz",
    });
    // The mapping routes to the declared service, so it follows it.
    expect(Bun.inspect(mapping?.Props.routeName)).toBe(
      "WorkspaceWebhooks.serviceId"
    );
    // The mapped domain is advertised only once its origin is configured,
    // after its certificate is issued.
    expect(Object.values(webhooksOrigins(mapped.resources))).toEqual([
      undefined,
      undefined,
      undefined,
      undefined,
    ]);
    const advertised = await declared({
      ...productionConfig,
      webhooksCustomDomain: "webhooks.workspace.deskohub.cz",
      webhooksOrigin: "https://webhooks.workspace.deskohub.cz",
    });
    expect(webhooksOrigins(advertised.resources)).toEqual({
      WorkspaceApi: "https://webhooks.workspace.deskohub.cz",
      WorkspaceTasksWorker: "https://webhooks.workspace.deskohub.cz",
      WorkspaceSchedulerWorker: "https://webhooks.workspace.deskohub.cz",
      WorkspaceWebhooks: "https://webhooks.workspace.deskohub.cz",
    });
  });

  test("keeps exactly the release-owned resources out of the foundation apply", async () => {
    const config: WorkspaceStackConfig = {
      ...productionConfig,
      webhooksCustomDomain: "webhooks.workspace.deskohub.cz",
    };
    const served = await evaluate(
      declareWorkspaceServices(config, servingRecord(), now)
    );
    expect(served.exit._tag).toBe("Success");
    const command = alchemyStackCommand(config, {
      action: "deploy",
      generation: null,
      writer: Redacted.make("synthetic-writer"),
      scope: "foundation",
    });
    if (command._tag !== "StandardCommand") {
      throw new Error("expected an Alchemy CLI command");
    }
    const excluded = command.args.filter(
      (_, index) => command.args[index - 1] === "--exclude"
    );
    expect(excluded.toSorted()).toEqual(
      Object.keys(served.resources).toSorted()
    );
  });

  test("a restore to a baseline without the webhooks service declares none of it", async () => {
    const config: WorkspaceStackConfig = {
      ...productionConfig,
      webhooksCustomDomain: "webhooks.workspace.deskohub.cz",
      secrets: [
        ...productionConfig.secrets,
        {
          consumers: ["api", "webhooks"],
          environmentVariable: "RESEND_WEBHOOK_SECRET",
          secretId: "workspace-resend-webhook-secret",
          version: "2",
        },
      ],
    };
    const served = await evaluate(
      declareWorkspaceServices(config, servingRecord(), now, {
        withoutWebhooks: true,
      })
    );
    expect(served.exit._tag).toBe("Success");
    const ids = Object.keys(served.resources);
    expect(ids).toEqual(
      expect.arrayContaining([
        "WorkspaceApi",
        "WorkspaceTasksWorker",
        "WorkspaceSchedulerWorker",
        "SecretAccess-workspace-resend-webhook-secret-api",
      ])
    );
    // No service, mapping or secret grant of the webhooks workload.
    expect(ids.filter((id) => /Webhooks|-webhooks$/.test(id))).toEqual([]);
  });

  test("declares services only from the record at the fenced generation", async () => {
    const record = servingRecord();
    const fromStore = (expectedGeneration: number | null) =>
      Effect.gen(function* () {
        const store = yield* makeInMemoryReleaseRecordStore(
          heldBy(record, expectedGeneration === null ? "deploy" : "deliver")
        );
        return yield* declareRecordedWorkspaceServices(
          sandboxConfig,
          runAsHolder(expectedGeneration)
        ).pipe(
          Effect.provideService(ReleaseRecordStore, store),
          Effect.provideService(ReleaseServiceReadback, unconsultedReadback)
        );
      });

    const stale = await evaluate(fromStore(record.generation - 1));
    expect(stale.exit._tag).toBe("Failure");
    expect(String(stale.exit)).toContain("StaleReleaseGeneration");
    expect(stale.resources).toEqual({});

    for (const fenced of [record.generation, null]) {
      const applied = await evaluate(fromStore(fenced));
      expect(applied.exit._tag).toBe("Success");
      expect(
        Object.values(applied.resources).filter(
          (entry) => entry.Type === "GCP.Run.Service"
        )
      ).toHaveLength(4);
    }
  });

  test("a teardown declares no services, even from a pre-rename record", async () => {
    const serving = servingRecord();
    const active = serving.active;
    if (active === null) {
      throw new Error("expected a serving record");
    }
    const preRename: ReleaseRecord = {
      ...serving,
      active: { ...active, revision: "workspace-web-r1-aaaaaaa" },
    };
    const run = (operation: "deploy" | "destroy") =>
      evaluate(
        Effect.gen(function* () {
          const store = yield* makeInMemoryReleaseRecordStore(
            heldBy(preRename, operation)
          );
          return yield* declareRecordedWorkspaceServices(
            sandboxConfig,
            runAsHolder(null)
          ).pipe(
            Effect.provideService(ReleaseRecordStore, store),
            Effect.provideService(ReleaseServiceReadback, unconsultedReadback)
          );
        })
      );
    const deploy = await run("deploy");
    expect(String(deploy.exit)).toContain("ReleaseRecordNamesOtherService");
    expect(deploy.resources).toEqual({});
    const destroy = await run("destroy");
    expect(destroy.exit._tag).toBe("Success");
    expect(destroy.resources).toEqual({});
  });

  test("a plain deploy refuses a pending traffic change but keeps a candidate", async () => {
    const plain = (record: ReleaseRecord) =>
      evaluate(
        Effect.gen(function* () {
          const store = yield* makeInMemoryReleaseRecordStore(
            heldBy(record, "deploy")
          );
          return yield* declareRecordedWorkspaceServices(
            sandboxConfig,
            runAsHolder(null)
          ).pipe(
            Effect.provideService(ReleaseRecordStore, store),
            Effect.provideService(ReleaseServiceReadback, unconsultedReadback)
          );
        })
      );
    const serving = servingRecord();
    const { record: candidate, releaseId } = Effect.runSync(
      stage(serving, {
        expectedGeneration: serving.generation,
        sha: GitSha.make("b".repeat(40)),
        imageDigest: digest,
        origin: "cloud-run",
        liveTemplate: null,
        now,
      })
    );
    const pending = Effect.runSync(
      promote(candidate, {
        expectedGeneration: candidate.generation,
        releaseId,
        now,
        candidateReadback: candidate.candidate,
      })
    );

    const staged = await plain(candidate);
    expect(staged.exit._tag).toBe("Success");
    const refused = await plain(pending);
    expect(String(refused.exit)).toContain("ReleaseApplyPending");
    expect(refused.resources).toEqual({});
  });

  test("a plan declares the API template its following deploy decides", async () => {
    const record = servingRecord();
    // Cloud Run runs the release's template from an older spec.
    const olderSpec = ReleaseServiceReadback.of({
      service: (workload) =>
        Effect.succeed(
          workload === "api"
            ? {
                workload,
                uri: workloadUrl(sandboxConfig, "api"),
                urls: [workloadUrl(sandboxConfig, "api")],
                ingress: "INGRESS_TRAFFIC_ALL",
                invokerIamDisabled: false,
                terminalConditionState: "CONDITION_SUCCEEDED",
                reconciling: false,
                traffic: [
                  { revision: "workspace-api-r1-aaaaaaa", percent: 100 },
                ],
                revisionDigests: { "workspace-api-r1-aaaaaaa": digest },
                annotations: {},
                templateRevision: "workspace-api-r1-aaaaaaa",
                templateImageDigest: digest,
                templateSpecFingerprint: "spec-older",
                templateReady: true,
              }
            : null
        ),
      revision: () => Effect.succeed(null),
    });
    const declareAs = (operation: "plan" | "deploy") =>
      evaluate(
        Effect.gen(function* () {
          const store = yield* makeInMemoryReleaseRecordStore(
            heldBy(record, operation)
          );
          const services = yield* declareRecordedWorkspaceServices(
            sandboxConfig,
            runAsHolder(null)
          ).pipe(
            Effect.provideService(ReleaseRecordStore, store),
            Effect.provideService(ReleaseServiceReadback, olderSpec)
          );
          return { services, stored: (yield* store.read).record };
        })
      );

    const planned = await declareAs("plan");
    expect(planned.exit._tag).toBe("Success");
    const template = planned.resources.WorkspaceApi?.Props.template;
    expect(template?.revision).toBe(
      `workspace-api-r1-aaaaaaa-t${record.generation + 1}`
    );
    expect(template?.annotations?.[templateSpecAnnotation]).toBe(
      apiTemplateSpecFingerprint(sandboxConfig, digest)
    );
    // The plan persisted nothing; a deploy persists the decision first.
    if (planned.exit._tag === "Success") {
      expect(planned.exit.value.stored).toEqual(heldBy(record, "plan"));
    }
    const deployed = await declareAs("deploy");
    expect(deployed.resources.WorkspaceApi?.Props.template?.revision).toBe(
      "workspace-api-r1-aaaaaaa"
    );
  });

  test("refuses an empty record while the API service is live", async () => {
    const liveApi = (live: boolean) =>
      ReleaseServiceReadback.of({
        service: (workload) =>
          Effect.succeed(
            live && workload === "api"
              ? {
                  workload,
                  uri: workloadUrl(sandboxConfig, "api"),
                  urls: [workloadUrl(sandboxConfig, "api")],
                  ingress: "INGRESS_TRAFFIC_ALL",
                  invokerIamDisabled: false,
                  terminalConditionState: "CONDITION_SUCCEEDED",
                  reconciling: false,
                  traffic: [
                    { revision: "workspace-api-r3-aaaaaaa", percent: 100 },
                  ],
                  revisionDigests: {},
                  annotations: {},
                }
              : null
          ),
        revision: () => Effect.succeed(null),
      });
    const declare = (live: boolean) =>
      evaluate(
        Effect.gen(function* () {
          const store = yield* makeInMemoryReleaseRecordStore(
            heldBy(emptyReleaseRecord, "deploy")
          );
          return yield* declareRecordedWorkspaceServices(
            sandboxConfig,
            runAsHolder(null)
          ).pipe(
            Effect.provideService(ReleaseRecordStore, store),
            Effect.provideService(ReleaseServiceReadback, liveApi(live))
          );
        })
      );

    const lost = await declare(true);
    expect(lost.exit._tag).toBe("Failure");
    expect(String(lost.exit)).toContain("ReleaseRecordLost");
    expect(lost.resources).toEqual({});

    const fresh = await declare(false);
    expect(fresh.exit._tag).toBe("Success");
    expect(fresh.resources).toEqual({});
  });

  test("declares no preview services and refuses a fenced preview apply", async () => {
    const preview = (expectedGeneration: number | null) =>
      evaluate(
        Effect.gen(function* () {
          const store = yield* makeInMemoryReleaseRecordStore(servingRecord());
          return yield* declareRecordedWorkspaceServices(previewConfig, {
            writer: Option.none(),
            generation: expectedGeneration,
          }).pipe(
            Effect.provideService(ReleaseRecordStore, store),
            Effect.provideService(ReleaseServiceReadback, unconsultedReadback)
          );
        })
      );
    const plain = await preview(null);
    expect(plain.exit._tag).toBe("Success");
    expect(plain.resources).toEqual({});
    const fenced = await preview(2);
    expect(fenced.exit._tag).toBe("Failure");
    expect(fenced.resources).toEqual({});
  });

  test("the stack refuses a run without the held lock's token", async () => {
    const record = heldBy(servingRecord(), "deploy");
    const check = (
      config: typeof sandboxConfig,
      writer: Option.Option<Redacted.Redacted<string>>
    ) =>
      Effect.runPromiseExit(
        Effect.gen(function* () {
          const store = yield* makeInMemoryReleaseRecordStore(record);
          return yield* requireStackWriter(config, writer).pipe(
            Effect.provideService(ReleaseRecordStore, store)
          );
        })
      );
    expect(String(await check(sandboxConfig, Option.none()))).toContain(
      "ReleaseWriterRequired"
    );
    expect(
      String(await check(sandboxConfig, Option.some(Redacted.make("other"))))
    ).toContain("ReleaseWriterLost");
    expect(
      (await check(sandboxConfig, Option.some(testWriterToken)))._tag
    ).toBe("Success");
    // Preview needs no lock and never reads the record.
    const preview = await Effect.runPromiseExit(
      requireStackWriter(previewConfig, Option.none()).pipe(
        Effect.provideService(
          ReleaseRecordStore,
          ReleaseRecordStore.of({
            read: Effect.die("preview read the record"),
            write: () => Effect.die("preview wrote the record"),
          })
        )
      )
    );
    expect(preview._tag).toBe("Success");
  });

  test("the lock's operation decides whether the stack run is fenced", async () => {
    const record = servingRecord();
    const declare = (
      operation: "deploy" | "deliver",
      generation: number | null
    ) =>
      evaluate(
        Effect.gen(function* () {
          const store = yield* makeInMemoryReleaseRecordStore(
            heldBy(record, operation)
          );
          return yield* declareRecordedWorkspaceServices(
            sandboxConfig,
            runAsHolder(generation)
          ).pipe(
            Effect.provideService(ReleaseRecordStore, store),
            Effect.provideService(ReleaseServiceReadback, unconsultedReadback)
          );
        })
      );
    // An inherited generation never turns a plain deploy into a fenced one.
    const inherited = await declare("deploy", record.generation);
    expect(String(inherited.exit)).toContain("ReleaseWriterModeMismatch");
    expect(inherited.resources).toEqual({});
    const unfenced = await declare("deliver", null);
    expect(String(unfenced.exit)).toContain("ReleaseWriterModeMismatch");
    expect(unfenced.resources).toEqual({});
  });

  test("plans private workers by digest with distinct audiences", () => {
    const tasks = workerServiceProps(sandboxConfig, "tasks-worker", digest);
    const scheduler = workerServiceProps(
      sandboxConfig,
      "scheduler-worker",
      digest
    );
    expect(tasks).toMatchObject({
      serviceId: "workspace-tasks-worker",
      ingress: "INGRESS_TRAFFIC_ALL",
      invokerIamDisabled: false,
      customAudiences: [
        "https://workspace-tasks-worker-123456789012.europe-west1.run.app",
      ],
      template: {
        serviceAccount: sandboxConfig.serviceAccounts.tasksWorkerRuntime,
        timeout: "300s",
        scaling: { minInstanceCount: 0, maxInstanceCount: 1 },
      },
    });
    expect(tasks.template?.containers?.[0]).toMatchObject({
      image: `europe-west1-docker.pkg.dev/deskohub-ws-sandbox/workspace/workspace@${digest}`,
      env: [
        { name: "WORKSPACE_SERVICE_ROLE", value: "tasks-worker" },
        { name: "WORKSPACE_DEPLOYMENT_STAGE", value: "sandbox" },
        {
          name: "WORKSPACE_TASKS_AUDIENCE",
          value: tasks.customAudiences?.[0],
        },
        {
          name: "WORKSPACE_TASKS_INVOKER_EMAIL",
          value: sandboxConfig.serviceAccounts.tasksInvoker,
        },
        // The worker publishes its own fio wakes and payment follow-ups.
        { name: "WORKSPACE_TASKS_PROJECT_ID", value: sandboxConfig.projectId },
        { name: "WORKSPACE_TASKS_LOCATION", value: sandboxConfig.region },
        {
          name: "DATABASE_URL",
          valueSource: {
            secretKeyRef: {
              secret:
                "projects/deskohub-ws-sandbox/secrets/workspace-database-url",
              version: "3",
            },
          },
        },
      ],
    });
    expect(scheduler.customAudiences).not.toEqual(tasks.customAudiences);
    // The secret is not granted to the scheduler worker.
    expect(scheduler.template?.containers?.[0]).toMatchObject({
      env: [
        { name: "WORKSPACE_SERVICE_ROLE", value: "scheduler-worker" },
        { name: "WORKSPACE_DEPLOYMENT_STAGE", value: "sandbox" },
        {
          name: "WORKSPACE_SCHEDULER_AUDIENCE",
          value: scheduler.customAudiences?.[0],
        },
        {
          name: "WORKSPACE_SCHEDULER_INVOKER_EMAIL",
          value: sandboxConfig.serviceAccounts.schedulerInvoker,
        },
        // Scheduled campaign sends enqueue onto the tasks worker.
        { name: "WORKSPACE_TASKS_PROJECT_ID", value: sandboxConfig.projectId },
        { name: "WORKSPACE_TASKS_LOCATION", value: sandboxConfig.region },
        {
          name: "WORKSPACE_TASKS_AUDIENCE",
          value: tasks.customAudiences?.[0],
        },
        {
          name: "WORKSPACE_TASKS_INVOKER_EMAIL",
          value: sandboxConfig.serviceAccounts.tasksInvoker,
        },
      ],
    });
  });

  test("plans the public webhooks service from the serving image without an audience", () => {
    const webhooks = webhooksServiceProps(sandboxConfig, digest);
    expect(webhooks).toMatchObject({
      serviceId: "workspace-webhooks",
      ingress: "INGRESS_TRAFFIC_ALL",
      invokerIamDisabled: true,
      defaultUriDisabled: false,
      template: {
        serviceAccount: sandboxConfig.serviceAccounts.webhooksRuntime,
        timeout: "300s",
        scaling: { minInstanceCount: 0, maxInstanceCount: 1 },
      },
    });
    expect(webhooks.customAudiences).toBeUndefined();
    expect(webhooks.template?.containers?.[0]).toMatchObject({
      image: `europe-west1-docker.pkg.dev/deskohub-ws-sandbox/workspace/workspace@${digest}`,
      env: [
        { name: "WORKSPACE_SERVICE_ROLE", value: "webhooks" },
        { name: "WORKSPACE_DEPLOYMENT_STAGE", value: "sandbox" },
        // Payment webhooks enqueue fulfillment and recovery tasks.
        { name: "WORKSPACE_TASKS_PROJECT_ID", value: sandboxConfig.projectId },
        { name: "WORKSPACE_TASKS_LOCATION", value: sandboxConfig.region },
        {
          name: "WORKSPACE_TASKS_AUDIENCE",
          value:
            "https://workspace-tasks-worker-123456789012.europe-west1.run.app",
        },
        {
          name: "WORKSPACE_TASKS_INVOKER_EMAIL",
          value: sandboxConfig.serviceAccounts.tasksInvoker,
        },
      ],
    });
  });

  test("workers accept the invokers their queues and schedules sign as", () => {
    const record = servingRecord();
    const [queueContract] = workspaceQueueContracts;
    const [scheduleContract] = workspaceScheduleContracts;
    if (queueContract === undefined || scheduleContract === undefined) {
      throw new Error("expected a queue and a schedule contract");
    }
    const queueTarget = queueProps(sandboxConfig, queueContract);
    const jobTarget = scheduleJobProps(sandboxConfig, scheduleContract);
    const environment = (workload: "tasks-worker" | "scheduler-worker") => {
      const [app] =
        workerServiceProps(sandboxConfig, workload, digest).template
          ?.containers ?? [];
      const env = app !== undefined && "env" in app ? (app.env ?? []) : [];
      return Object.fromEntries(env.map(({ name, value }) => [name, value]));
    };
    expect(environment("tasks-worker")).toMatchObject({
      WORKSPACE_TASKS_AUDIENCE: queueTarget.httpTarget?.oidcToken?.audience,
      WORKSPACE_TASKS_INVOKER_EMAIL:
        queueTarget.httpTarget?.oidcToken?.serviceAccountEmail,
    });
    expect(environment("scheduler-worker")).toMatchObject({
      WORKSPACE_SCHEDULER_AUDIENCE: jobTarget.httpTarget?.oidcToken?.audience,
      WORKSPACE_SCHEDULER_INVOKER_EMAIL:
        jobTarget.httpTarget?.oidcToken?.serviceAccountEmail,
    });
    // The API publishes paid fulfillment and campaign sends as the Cloud
    // Tasks invoker and takes no Scheduler invoker identity.
    const api = JSON.stringify(
      apiServiceProps(sandboxConfig, record, now)?.template?.containers?.[0]
    );
    expect(api).toContain("WORKSPACE_TASKS_INVOKER_EMAIL");
    expect(api).not.toContain("WORKSPACE_SCHEDULER_");
  });

  test("sets Info and exports OTLP only when configured in production", () => {
    const config = Effect.runSync(
      decodeWorkspaceStackConfig({
        ...productionConfig,
        posthogOtlp: {
          ingestHost: "https://ingest.example.test",
          projectToken: "phc_synthetic",
        },
      })
    );
    const configured = apiServiceProps(config, servingRecord(), now);
    const unconfigured = apiServiceProps(
      productionConfig,
      servingRecord(),
      now
    );
    expect(configured?.template?.containers?.[0]).toMatchObject({
      env: expect.arrayContaining([
        { name: "WORKSPACE_DEPLOYMENT_STAGE", value: "production" },
        { name: "WORKSPACE_LOG_LEVEL", value: "Info" },
        { name: "POSTHOG_INGEST_HOST", value: "https://ingest.example.test" },
        { name: "NEXT_PUBLIC_POSTHOG_PROJECT_TOKEN", value: "phc_synthetic" },
        { name: "POSTHOG_LOGS_EXPORT", value: "production-only" },
        { name: "POSTHOG_TRACES_EXPORT", value: "production-only" },
      ]),
    });
    expect(JSON.stringify(unconfigured?.template)).not.toContain("POSTHOG_");
  });

  test("wires configured plain backend settings in production only, to every backend workload", () => {
    const config = Effect.runSync(
      decodeWorkspaceStackConfig({
        ...productionConfig,
        backendEnvironment: {
          NEXI_API_ORIGIN: "https://nexi.example.test",
          FIO_QR_PAYMENTS_ENABLED: "true",
          DOTYPOS_BRANCH_ID: "branch-1",
          EMAIL_CAMPAIGN_FROM: testEmailAddress("campaigns"),
          EMAIL_CAMPAIGN_REPLY_TO: testEmailAddress("hello"),
          EMAIL_CAMPAIGN_ADMIN_INBOX: testEmailAddress("admin"),
        },
      })
    );
    const plain = (env: ReadonlyArray<{ name?: string | undefined }>) =>
      env
        .flatMap(({ name }) => (name === undefined ? [] : [name]))
        .filter((name) =>
          ["NEXI_", "FIO_", "DOTYPOS_", "EMAIL_CAMPAIGN_"].some((prefix) =>
            name.startsWith(prefix)
          )
        );
    const envOf = (
      props: ReturnType<typeof workerServiceProps> | undefined
    ) => {
      const [app] = props?.template?.containers ?? [];
      return app !== undefined && "env" in app ? (app.env ?? []) : [];
    };
    expect(plain(envOf(apiServiceProps(config, servingRecord(), now)))).toEqual(
      [
        "DOTYPOS_BRANCH_ID",
        "EMAIL_CAMPAIGN_ADMIN_INBOX",
        "EMAIL_CAMPAIGN_FROM",
        "EMAIL_CAMPAIGN_REPLY_TO",
        "FIO_QR_PAYMENTS_ENABLED",
        "NEXI_API_ORIGIN",
      ]
    );
    expect(
      plain(envOf(workerServiceProps(config, "tasks-worker", digest)))
    ).toEqual([
      "DOTYPOS_BRANCH_ID",
      "EMAIL_CAMPAIGN_ADMIN_INBOX",
      "EMAIL_CAMPAIGN_FROM",
      "EMAIL_CAMPAIGN_REPLY_TO",
      "FIO_QR_PAYMENTS_ENABLED",
      "NEXI_API_ORIGIN",
    ]);
    expect(
      plain(envOf(workerServiceProps(config, "scheduler-worker", digest)))
    ).toEqual([
      "DOTYPOS_BRANCH_ID",
      "EMAIL_CAMPAIGN_ADMIN_INBOX",
      "EMAIL_CAMPAIGN_FROM",
      "EMAIL_CAMPAIGN_REPLY_TO",
      "FIO_QR_PAYMENTS_ENABLED",
      "NEXI_API_ORIGIN",
    ]);
    expect(
      envOf(workerServiceProps(config, "tasks-worker", digest))
    ).toContainEqual({
      name: "NEXI_API_ORIGIN",
      value: "https://nexi.example.test",
    });
    expect(
      envOf(workerServiceProps(config, "scheduler-worker", digest))
    ).toContainEqual({
      name: "EMAIL_CAMPAIGN_FROM",
      value: testEmailAddress("campaigns"),
    });
    // Unconfigured production revisions keep their current templates.
    for (const props of [
      apiServiceProps(productionConfig, servingRecord(), now),
      workerServiceProps(productionConfig, "tasks-worker", digest),
    ]) {
      expect(plain(envOf(props))).toEqual([]);
    }
  });

  test("rejects plain backend settings production would misread", () => {
    for (const [name, value] of [
      ["WORKSPACE_PAYMENT_PROVIDER", "mock"],
      ["FIO_QR_PAYMENTS_ENABLED", "yes"],
      ["NEXI_API_ORIGIN", "http://nexi.example.test"],
      ["DOTYPOS_API_TIMEOUT", "0"],
      ["EMAIL_CAMPAIGN_FROM", `Deskohub <${testEmailAddress("campaigns")}>`],
      ["EMAIL_CAMPAIGN_ADMIN_INBOX", "not-an-address"],
    ] as const) {
      const backendEnvironment = { [name]: value };
      expect(
        Effect.runSyncExit(
          decodeWorkspaceStackConfig({
            ...productionConfig,
            backendEnvironment,
          })
        )._tag
      ).toBe("Failure");
    }
  });

  test("gives every production workload the public origin its links use", () => {
    const origin = (
      props: ReturnType<typeof workerServiceProps> | undefined
    ) => {
      const [app] = props?.template?.containers ?? [];
      return (app !== undefined && "env" in app ? (app.env ?? []) : []).find(
        ({ name }) => name === "WORKSPACE_PUBLIC_ORIGIN"
      );
    };
    for (const props of [
      apiServiceProps(productionConfig, servingRecord(), now),
      workerServiceProps(productionConfig, "tasks-worker", digest),
      workerServiceProps(productionConfig, "scheduler-worker", digest),
      webhooksServiceProps(productionConfig, digest),
    ]) {
      expect(origin(props)).toEqual({
        name: "WORKSPACE_PUBLIC_ORIGIN",
        value: "https://workspace.deskohub.cz",
      });
    }
  });

  test("gives the API Cloud Tasks publishing settings for paid fulfillment and campaign sends", () => {
    const envOf = (config: typeof sandboxConfig) =>
      JSON.stringify(
        apiServiceProps(config, servingRecord(), now)?.template?.containers
      );
    expect(envOf(sandboxConfig)).toContain("WORKSPACE_TASKS_PROJECT_ID");
    expect(
      envOf({
        ...sandboxConfig,
        cacheInvalidationFrontendOrigin: "https://frontend.workspace.test",
      })
    ).toContain("WORKSPACE_TASKS_PROJECT_ID");
  });

  test("runs the app alone on port 8080 with a /healthz startup probe", () => {
    const record = servingRecord();
    for (const props of [
      apiServiceProps(sandboxConfig, record, now),
      workerServiceProps(sandboxConfig, "tasks-worker", digest),
      workerServiceProps(sandboxConfig, "scheduler-worker", digest),
    ]) {
      const containers = props?.template?.containers ?? [];
      expect(containers).toHaveLength(1);
      expect(containers[0]).toMatchObject({
        image: `europe-west1-docker.pkg.dev/deskohub-ws-sandbox/workspace/workspace@${digest}`,
        ports: [{ containerPort: 8080 }],
        resources: {
          limits: { memory: "1Gi" },
          cpuIdle: true,
          startupCpuBoost: true,
        },
        startupProbe: { httpGet: { path: "/healthz", port: 8080 } },
      });
      // Telemetry leaves the app directly; no collector sidecar or
      // loopback exporter is wired.
      expect(JSON.stringify(containers)).not.toContain("OTLP");
      expect(JSON.stringify(containers)).not.toContain("TRACE_PROJECT");
    }
  });

  test("plans the API service from the release record only", () => {
    expect(
      apiServiceProps(sandboxConfig, emptyReleaseRecord, now)
    ).toBeUndefined();
    const staged = Effect.runSync(
      stage(emptyReleaseRecord, {
        expectedGeneration: 0,
        sha: GitSha.make("a".repeat(40)),
        imageDigest: digest,
        origin: "cloud-run",
        liveTemplate: null,
        now,
      })
    );
    const pending = Effect.runSync(
      promote(staged.record, {
        expectedGeneration: 1,
        releaseId: staged.releaseId,
        now,
        candidateReadback: null,
      })
    );
    const api = apiServiceProps(sandboxConfig, pending, now);
    // The default run.app URL stays on; IAM, not ingress, keeps it private.
    expect(api).toMatchObject({
      defaultUriDisabled: false,
      serviceId: "workspace-api",
      ingress: "INGRESS_TRAFFIC_ALL",
      invokerIamDisabled: false,
      template: { revision: "workspace-api-r1-aaaaaaa" },
      traffic: [{ revision: "workspace-api-r1-aaaaaaa", percent: 100 }],
    });
  });

  test("cleanup keeps every image the release flow pins, whatever its age", () => {
    const policies = Object.values(
      artifactRepositoryProps(sandboxConfig).cleanupPolicies ?? {}
    );
    const pinTag = workspaceImagePinTag(digest);
    // A version a KEEP policy matches is kept even when DELETE matches it.
    const keepsPinned = policies.filter(
      (policy) =>
        policy?.action === "KEEP" &&
        policy.condition?.tagState === "TAGGED" &&
        policy.condition.olderThan === undefined &&
        policy.condition.packageNamePrefixes === undefined &&
        policy.condition.versionNamePrefixes === undefined &&
        (policy.condition.tagPrefixes ?? []).some((prefix) =>
          pinTag.startsWith(prefix)
        )
    );
    expect(keepsPinned).toHaveLength(1);
    const pinOwner = workspaceSurfaceClassification.find(({ capability }) =>
      capability.includes("rollback pin")
    )?.owner;
    expect(pinOwner?.kind).toBe("release-flow");
    for (const { owner } of workspaceSurfaceClassification) {
      if (owner.kind === "release-flow" || owner.kind === "owner-bootstrap") {
        expect(
          existsSync(new URL(`../../../${owner.path}`, import.meta.url))
        ).toBe(true);
      }
    }
  });

  test("plans platform resources with least-privilege grants", () => {
    expect(artifactRepositoryProps(sandboxConfig)).toMatchObject({
      format: "DOCKER",
      dockerConfig: { immutableTags: false },
      cleanupPolicyDryRun: false,
      cleanupPolicies: {
        "keep-pinned": {
          action: "KEEP",
          condition: { tagState: "TAGGED", tagPrefixes: ["pinned-"] },
        },
        "keep-recent": {
          action: "KEEP",
          mostRecentVersions: { keepCount: 10 },
        },
        "delete-old": {
          action: "DELETE",
          condition: { tagState: "ANY", olderThan: "1209600s" },
        },
      },
    });
    expect(mobileUpdatesBucketProps(sandboxConfig)).toMatchObject({
      location: "EUROPE-WEST1",
      versioning: true,
      uniformBucketLevelAccess: true,
      forceDestroy: true,
    });
    expect(mobileUpdatesBucketProps(productionConfig).forceDestroy).toBe(false);
    expect(
      [
        ...serviceInvokerGrants(sandboxConfig),
        ...secretAccessorGrants(sandboxConfig),
        mobileUpdatesPublisherGrant(sandboxConfig),
      ].map(({ props }) => [
        props.name.split("/").at(-1),
        props.role,
        props.member,
      ])
    ).toEqual([
      [
        "workspace-tasks-worker",
        "roles/run.invoker",
        `serviceAccount:${sandboxConfig.serviceAccounts.tasksInvoker}`,
      ],
      [
        "workspace-scheduler-worker",
        "roles/run.invoker",
        `serviceAccount:${sandboxConfig.serviceAccounts.schedulerInvoker}`,
      ],
      [
        "workspace-api",
        "roles/run.invoker",
        `serviceAccount:${sandboxConfig.serviceAccounts.frontendInvoker}`,
      ],
      [
        "workspace-api",
        "roles/run.invoker",
        `serviceAccount:${sandboxConfig.serviceAccounts.deployer}`,
      ],
      [
        "workspace-database-url",
        "roles/secretmanager.secretAccessor",
        `serviceAccount:${sandboxConfig.serviceAccounts.apiRuntime}`,
      ],
      [
        "workspace-database-url",
        "roles/secretmanager.secretAccessor",
        `serviceAccount:${sandboxConfig.serviceAccounts.tasksWorkerRuntime}`,
      ],
      [
        "deskohub-ws-sandbox-mobile-updates",
        "roles/storage.objectCreator",
        `serviceAccount:${sandboxConfig.serviceAccounts.mobileUpdatesPublisher}`,
      ],
    ]);
    expect(alertPolicyDeclarations(sandboxConfig).map(({ id }) => id)).toEqual([
      "CacheInvalidationExhaustedAlert",
      "QueueBacklogAlert",
      "ServerErrorRateAlert",
      "SchedulerFailureAlert",
    ]);
  });
});

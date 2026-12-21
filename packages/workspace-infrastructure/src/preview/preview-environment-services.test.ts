import { expect, test } from "bun:test";
import { previewProbeRoute } from "@deskohub/workspace-cloud-run/preview-api-routes";
import {
  previewAccountLogicalIds,
  previewDatabaseSecretLogicalIds,
  previewFrontendGrantLogicalId,
  previewFrontendPool,
  previewQueueLogicalIds,
  previewQueueTopics,
  previewSandboxProjectNumber,
  previewServiceInvokerLogicalIds,
  previewServiceLogicalIds,
  previewSettingsSecretLogicalIds,
} from "@deskohub/workspace-cloud-run/preview-environment";
import { verifyPreviewEnvironmentProof } from "@deskohub/workspace-cloud-run/preview-environment-proof";
import {
  backendRevisionHeader,
  cloudRunRevisionHeader,
  previewDatabaseEndpoint,
  previewGenerationHeader,
} from "@deskohub/workspace-cloud-run/preview-generation";
import {
  exchangePreviewProbe,
  type PreviewProbeTransport,
  PreviewProbeTransportService,
} from "@deskohub/workspace-cloud-run/preview-probe-exchange";
import { previewProofIdentity } from "@deskohub/workspace-cloud-run/preview-proof-target";
import { previewTaskRouting } from "@deskohub/workspace-cloud-run/preview-task-destination";
import { sha256Hex } from "@deskohub/workspace-cloud-run/sha256";
import * as Alchemy from "alchemy";
import { adopt } from "alchemy/AdoptPolicy";
import { upstream } from "alchemy/Output";
import * as Effect from "effect/Effect";
import { HttpRouter } from "effect/http";
import * as Redacted from "effect/Redacted";
import {
  previewAction as action,
  serviceOutputsFor as outputs,
  outputsFor,
  resolve,
  scope,
} from "./preview-environment.test-utils";
import {
  type PreviewServiceBindings,
  previewProbeBinding,
} from "./preview-environment-target";
import { checkPreviewRpcIsolation } from "./preview-rpc.test-utils";

const { planPreviewRollout, observePreviewRollout } =
  await action("rollout-plan");
const {
  input: planInput,
  inventoryOf,
  observation,
  absent,
} = await action("rollout-plan.test-utils");
const { exactApprovalRow } = await action("approval-record");
const { sandbox: queueSandbox, now } = await action("queue.test-utils");
const { readPreviewFrontendAccess } = await action("frontend-access");
const { readQueueGrantState } = await action("queue-grant-state");
const { previewStateKey } = await action("preview-state");
const { observePreviewQueues, observeDrainQueues, observeQueueGrantTargets } =
  await action("queue-inventory");
const { readPreviewDatabaseAccess } = await action("secret-version");
const { observePreviewServices } = await action("cloud-run-inventory");
const { readPreviewServiceIdentities } = await action("service-state");
const { desiredFor, sandbox, digest, accessToken, putServiceRow } =
  await action("cloud-run.test-utils");

import { evaluate } from "../stack-evaluation.test-utils";

import { declarePreviewEnvironmentDatabase } from "./preview-environment-database";
import type {
  PreviewQueueMode,
  PreviewQueueTopic,
} from "./preview-environment-queues";
import {
  declareAfterPreviewDrain,
  declareClosingPreviewServices,
  declarePreviewEnvironmentServices,
  type PreviewClosingAdmission,
} from "./preview-environment-services";
import {
  lostEdges,
  planGraph,
  registerPreview,
} from "./preview-environment-services.test-utils";

const databaseFor = (pr: number, pooled = false) =>
  `postgresql://ep-synthetic-${pr}${pooled ? "-pooler" : ""}.example.neon.tech/neondb`;

const inputFor = async (pr: number): Promise<PreviewServiceBindings> => {
  const env = scope(pr);
  const sha = "a".repeat(40);
  const endpoint = previewDatabaseEndpoint(databaseFor(pr));
  if (!endpoint) throw new Error("Invalid synthetic endpoint");
  const current = observation(pr, sha);
  // Only the API is missing. The desired stack must retain both workers.
  const rollout = await planPreviewRollout(
    planInput(
      pr,
      sha,
      inventoryOf({
        ...current,
        services: { ...current.services, api: absent },
      })
    )
  );
  expect(rollout.services).toEqual([
    { role: "api", name: env.services.api, change: "create" },
  ]);
  return {
    callback: { originDigest: sha256Hex(`https://workspace-${pr}.vercel.app`) },
    approval: exactApprovalRow({
      repository_id: "1015951989",
      pr_number: String(pr),
      head_sha: sha,
      head_ref: `feat/pr-${pr}`,
      vercel_deployment_id: `dpl_pr${pr}`,
      neon_project_id: "test-sandbox",
      neon_branch_id: `br-pr-${pr}`,
    }),
    rollout,
    database: {
      secretId: `${env.environment_id}-database`,
      version: "4",
      endpoint,
      neonProjectId: "test-sandbox",
      neonBranchId: `br-pr-${pr}`,
    },
  };
};
const declare = (
  input: PreviewServiceBindings,
  pr = 1878,
  mode: PreviewQueueMode = "publishing"
) => {
  const { stack, stage } = scope(pr).state;
  return evaluate(
    declarePreviewEnvironmentServices(input, mode).pipe(
      Effect.provideService(Alchemy.Stage, stage)
    ),
    { name: stack, stage }
  );
};
const ids = {
  api: "PreviewEnvironmentApi",
  "tasks-worker": "PreviewEnvironmentTasksWorker",
  "scheduler-worker": "PreviewEnvironmentSchedulerWorker",
};
test("never adopts any publishing or draining resource, even under an ambient adopt policy", async () => {
  const input = await inputFor(1878);
  const { stack, stage } = scope(1878).state;
  for (const mode of ["publishing", "draining"] as const) {
    const { exit, resources } = await evaluate(
      declarePreviewEnvironmentServices(input, mode).pipe(
        adopt(true),
        Effect.provideService(Alchemy.Stage, stage)
      ),
      { name: stack, stage }
    );
    expect(exit._tag).toBe("Success");
    expect(Object.keys(resources).sort()).toEqual(
      Object.keys((await declare(input, 1878, mode)).resources).sort()
    );
    expect(new Set(Object.values(resources).map((r) => r.Type))).toEqual(
      new Set([
        "GCP.IAM.ServiceAccount",
        "GCP.CloudTasks.Queue",
        "GCP.IAM.Member",
        "GCP.SecretManager.Secret",
        "GCP.Run.Service",
      ])
    );
    for (const entry of Object.values(resources)) {
      expect(entry.Adopt).toBe(false);
    }
  }
});

test("the inventory accepts the resolved bindings of concurrent publishing and draining stacks", async () => {
  const world = sandbox();
  const tasks = queueSandbox();
  await Promise.all(
    [1878, 1879].map(async (pr) => {
      const input = await inputFor(pr);
      const mode = pr === 1878 ? "publishing" : "draining";
      const desired = desiredFor(pr, input.approval.head_sha);
      const { exit, resources } = await declare(input, pr, mode);
      expect(exit._tag).toBe("Success");
      const simulated = outputs(pr);
      for (const [role, id] of Object.entries(ids)) {
        const props = await resolve(resources[id]?.Props, simulated);
        const grant = await resolve(
          resources[`${id}Invoker`]?.Props,
          simulated
        );
        const { service, revision, policy } = world.put(desired, role, {});
        expect(grant).toEqual({
          kind: "run.service",
          name: service.name,
          role: "roles/run.invoker",
          member: policy.bindings[0]?.members[0],
        });
        expect(props.serviceId).toBe(desired.resources.services[role]);
        expect(props.template.revision).toBe(revision.name.split("/").at(-1));
        Object.assign(service, {
          labels: props.labels,
          invokerIamDisabled: props.invokerIamDisabled,
          trafficStatuses: [
            { ...service.trafficStatuses[0], ...props.traffic[0] },
          ],
        });
        expect(props.template.containers[0].env).toContainEqual({
          name: "WORKSPACE_PREVIEW_DATABASE_ENDPOINT",
          value: input.database.endpoint,
        });
        Object.assign(revision, props.template);
        putServiceRow(tasks, desired, id, { service, revision }, props);
        Object.assign(policy, {
          bindings: [{ role: grant.role, members: [grant.member] }],
        });
      }
      const result = await observePreviewServices({
        desired,
        accessToken,
        request: world.request,
      });
      const identities = await readPreviewServiceIdentities({
        desired,
        accessToken,
        request: tasks.request,
        now,
        services: result,
      });
      for (const role of Object.keys(ids)) {
        expect(identities?.[role]?.uid).toBe(result[role].value.service_uid);
        expect(result[role]).toMatchObject({
          state: "present",
          value: {
            ready: true,
            image_digest: input.rollout.image_digest,
            deployment_id: input.rollout.deployment_id,
            database_branch_id: input.database.neonBranchId,
            commit_sha: input.approval.head_sha,
          },
        });
      }
      // Keep synthetic provider state and build the direct policies from the
      // actual IAM members. An omitted grant must never be filled by a fixture.
      const secretGrants = await resolve(
        Object.values(resources)
          .filter((entry) => entry.Props.kind === "secretmanager.secret")
          .map((entry) => entry.Props),
        simulated
      );
      const databaseAccess = await readPreviewDatabaseAccess({
        desired,
        accessToken,
        request: async (url: string) => {
          const path = new URL(url).pathname;
          const byRole = new Map<string, string[]>();
          for (const grant of secretGrants) {
            if (path !== `/v1/${grant.name}:getIamPolicy`) continue;
            const members = byRole.get(grant.role) ?? [];
            members.push(grant.member);
            byRole.set(grant.role, members);
          }
          return Response.json({
            etag: "database-policy",
            bindings: Array.from(byRole, ([role, members]) => ({
              role,
              members,
            })),
          });
        },
      });
      expect(databaseAccess).toBe("database-policy");
      tasks.deploy(desired);
      const grants = [];
      for (const [logicalId, entry] of Object.entries(resources)) {
        if (
          entry.Props.kind !== "cloudtasks.queue" &&
          entry.Props.kind !== "iam.serviceAccount"
        )
          continue;
        const props = await resolve(entry.Props, simulated);
        grants.push(props);
        tasks.putObject(previewStateKey(desired.environment_id, logicalId), {
          resourceType: entry.Type,
          logicalId,
          fqn: logicalId,
          status: "created",
          props,
          attr: { ...props },
        });
      }
      for (const queue of Object.values(scope(pr).queues)) {
        const name = `projects/${desired.resources.project}/locations/${desired.resources.region}/queues/${queue}`;
        const members = grants
          .filter(
            (grant) =>
              grant.name === name && grant.role === "roles/cloudtasks.enqueuer"
          )
          .map((grant) => grant.member);
        tasks.queuePolicies.get(name).etag = "AQID";
        tasks.queuePolicies.get(name).bindings = members.length
          ? [{ role: "roles/cloudtasks.enqueuer", members }]
          : [];
      }
      const options = { desired, accessToken, request: tasks.request, now };
      const email = desired.resources.service_accounts["frontend-invoker"];
      const account = `projects/${desired.resources.project}/serviceAccounts/${email}`;
      tasks.invokerPolicies.set(email, {
        etag: "AQID",
        bindings: grants
          .filter((grant) => grant.name === account)
          .map(({ role, member }) => ({ role, members: [member] })),
      });
      const access = await readPreviewFrontendAccess({
        ...options,
        deploymentId: input.approval.vercel_deployment_id,
      });
      expect(access?.etag).toBe("AQID");
      expect(access?.generation).toBe(
        tasks.objects.get(
          previewStateKey(desired.environment_id, previewFrontendGrantLogicalId)
        ).generation
      );
      const recorded = await readQueueGrantState({
        ...options,
        queues: await observeQueueGrantTargets(options),
      });
      expect(recorded).toBeDefined();
      for (const topic of Object.keys(scope(pr).queues)) {
        expect(Object.keys(recorded[topic]).length > 0).toBe(
          mode === "publishing"
        );
      }
      const queues = await observePreviewQueues(options);
      if (mode === "draining") {
        const drained = await observeDrainQueues(options);
        for (const topic of Object.keys(scope(pr).queues)) {
          expect(drained[topic]).toEqual({
            state: "present",
            value: { pending: false, enqueuers: "absent" },
          });
          expect(queues[topic]).toEqual({
            state: "unknown",
            reason: "queue-grants-missing",
          });
        }
      }
      const replan = await planPreviewRollout(
        planInput(
          pr,
          input.approval.head_sha,
          inventoryOf(
            observation(
              pr,
              input.approval.head_sha,
              {
                services: result,
                queues,
              },
              input.database
            )
          )
        )
      );
      if (mode === "draining") {
        expect(replan).toEqual({
          state: "refused",
          reason: "evidence-unknown",
        });
        return;
      }
      expect(replan).toMatchObject({
        state: "planned",
        action: "reuse",
        services: [],
        queues: [],
        image: input.rollout.image,
      });
    })
  );
});

test("provider IDs wider than the API runtime accepts cannot reach a service", async () => {
  const input = await inputFor(1878);
  for (const length of [60, 61]) {
    const id = `br-${"a".repeat(length)}`;
    const approval = exactApprovalRow({
      ...input.approval,
      neon_branch_id: id,
    });
    expect(approval).toBeDefined();
    const { exit, resources } = await declare({
      approval,
      callback: input.callback,
      rollout: { ...input.rollout, database_branch_id: id },
      database: { ...input.database, neonBranchId: id },
    });
    expect(exit._tag).toBe(length === 60 ? "Success" : "Failure");
    if (length === 61) expect(resources).toEqual({});
  }
});

test("inconsistent plans and secret pins fail before registering any resources", async () => {
  const input = await inputFor(1878);
  const sibling = await inputFor(1879);
  for (const invalid of [
    { ...input, approval: sibling.approval },
    { ...input, rollout: sibling.rollout },
    { ...input, database: sibling.database },
    ...[
      { repository_id: "1" },
      { pr_number: "01878" },
      { head_ref: "main" },
      { head_ref: "HEAD" },
      { head_ref: "feat/.bad" },
      { head_ref: "refs/heads/pr" },
    ].map((change) => ({
      ...input,
      approval: { ...input.approval, ...change },
    })),
    ...[
      { action: "reuse" },
      { state: "refused" },
      { build_generation: "0" },
      { head_sha: "b".repeat(40) },
      { deployment_id: "dpl_other" },
      { database_branch_id: "br-other" },
      { image_digest: digest("e") },
      { image: "other:latest" },
    ].map((change) => ({ ...input, rollout: { ...input.rollout, ...change } })),
    ...[
      { endpoint: "https://example.invalid" },
      { endpoint: "f".repeat(63) },
      { endpoint: "A".repeat(64) },
      { version: "latest" },
      { version: "0" },
      { version: 4 },
      { secretId: sibling.database.secretId },
      { neonBranchId: "br-other" },
      { neonProjectId: "other" },
    ].map((change) => ({
      ...input,
      database: { ...input.database, ...change },
    })),
  ]) {
    const { exit, resources } = await declare(
      JSON.parse(JSON.stringify(invalid))
    );
    expect(exit._tag).toBe("Failure");
    expect(resources).toEqual({});
  }
});

test("sibling outputs and swapped accounts cannot satisfy service or invoker dependencies", async () => {
  const { resources } = await declare(await inputFor(1878));
  const own = outputs(1878);
  const other = outputs(1879);
  for (const [id, changes] of [
    [
      "PreviewEnvironmentApi",
      {
        PreviewEnvironmentDatabaseSecretAccessorApi: {
          ...own.PreviewEnvironmentDatabaseSecretAccessorApi,
          name: other.PreviewEnvironmentDatabaseSecretAccessorApi.name,
        },
      },
    ],
    [
      "PreviewEnvironmentApi",
      {
        PreviewEnvironmentDatabaseSecretAccessorApi:
          other.PreviewEnvironmentDatabaseSecretAccessorApi,
      },
    ],
    [
      "PreviewEnvironmentApi",
      {
        PreviewEnvironmentDatabaseSecretAccessorApi:
          own.PreviewEnvironmentDatabaseSecretAccessorWorker,
      },
    ],
    [
      "PreviewEnvironmentApi",
      {
        PreviewEnvironmentSettingsSecretAccessorApi: {
          ...own.PreviewEnvironmentSettingsSecretAccessorApi,
          name: other.PreviewEnvironmentSettingsSecretAccessorApi.name,
        },
      },
    ],
    [
      "PreviewEnvironmentApi",
      {
        PreviewEnvironmentSettingsSecretAccessorApi:
          other.PreviewEnvironmentSettingsSecretAccessorApi,
      },
    ],
    [
      "PreviewEnvironmentApi",
      {
        PreviewEnvironmentSettingsSecretAccessorApi:
          own.PreviewEnvironmentSettingsSecretAccessorWorker,
      },
    ],
    [
      "PreviewEnvironmentApi",
      {
        PreviewEnvironmentSettingsSecretAccessorApi:
          own.PreviewEnvironmentDatabaseSecretAccessorApi,
      },
    ],
    [
      "PreviewEnvironmentApi",
      {
        PreviewEnvironmentSettingsSecretAccessorApi: {
          ...own.PreviewEnvironmentSettingsSecretAccessorApi,
          name: `projects/759037106025/secrets/${scope(1878).environment_id}-settings`,
        },
      },
    ],
    [
      "PreviewEnvironmentTasksWorker",
      {
        PreviewEnvironmentSettingsSecretAccessorWorker: {
          ...own.PreviewEnvironmentSettingsSecretAccessorWorker,
          name: other.PreviewEnvironmentSettingsSecretAccessorWorker.name,
        },
      },
    ],
    [
      "PreviewEnvironmentTasksWorker",
      {
        PreviewEnvironmentSettingsSecretAccessorWorker:
          other.PreviewEnvironmentSettingsSecretAccessorWorker,
      },
    ],
    [
      "PreviewEnvironmentTasksWorker",
      {
        PreviewEnvironmentSettingsSecretAccessorWorker:
          own.PreviewEnvironmentSettingsSecretAccessorApi,
      },
    ],
    [
      "PreviewEnvironmentTasksWorker",
      {
        PreviewEnvironmentSettingsSecretAccessorWorker:
          own.PreviewEnvironmentDatabaseSecretAccessorWorker,
      },
    ],
    [
      "PreviewEnvironmentTasksWorker",
      {
        PreviewEnvironmentSettingsSecretAccessorWorker: {
          ...own.PreviewEnvironmentSettingsSecretAccessorWorker,
          name: `projects/other-project/secrets/${scope(1878).environment_id}-settings`,
        },
      },
    ],
    [
      "PreviewEnvironmentApi",
      {
        PreviewEnvironmentAccountApi:
          outputsFor(1879).PreviewEnvironmentAccountApi,
      },
    ],
    [
      "PreviewEnvironmentApiInvoker",
      {
        PreviewEnvironmentApi: {
          name: "projects/other/locations/europe-west1/services/other",
        },
      },
    ],
    [
      "PreviewEnvironmentApiInvoker",
      {
        PreviewEnvironmentAccountFrontendInvoker:
          outputsFor(1878).PreviewEnvironmentAccountTasksInvoker,
      },
    ],
  ] as const) {
    await expect(
      resolve(resources[id]?.Props, { ...own, ...changes })
    ).rejects.toThrow();
  }
});

test("only api and tasks-worker depend on their settings accessors, accepting numbered sandbox names", async () => {
  const input = await inputFor(1878);
  for (const mode of ["publishing", "draining"] as const) {
    const stack = await open(input, 1878, mode);
    expect(stack.exit._tag).toBe("Success");
    const graph = planGraph(stack);
    expect(graph.upstream.get(previewServiceLogicalIds.api)).toEqual(
      [
        previewAccountLogicalIds.api,
        previewDatabaseSecretLogicalIds.accessors.api,
        previewSettingsSecretLogicalIds.accessors.api,
      ].sort()
    );
    expect(
      graph.upstream.get(previewServiceLogicalIds["tasks-worker"])
    ).toEqual(
      [
        previewAccountLogicalIds.worker,
        previewDatabaseSecretLogicalIds.accessors.worker,
        previewSettingsSecretLogicalIds.accessors.worker,
      ].sort()
    );
    expect(
      graph.upstream.get(previewServiceLogicalIds["scheduler-worker"])
    ).toEqual(
      [
        previewAccountLogicalIds.worker,
        previewDatabaseSecretLogicalIds.accessors.worker,
      ].sort()
    );
    expect(
      graph.downstream.get(previewSettingsSecretLogicalIds.secret)
    ).toEqual(
      [
        previewSettingsSecretLogicalIds.accessors.api,
        previewSettingsSecretLogicalIds.accessors.worker,
      ].sort()
    );
    expect(
      graph.downstream.get(previewSettingsSecretLogicalIds.accessors.api)
    ).toEqual([previewServiceLogicalIds.api]);
    expect(
      graph.downstream.get(previewSettingsSecretLogicalIds.accessors.worker)
    ).toEqual([previewServiceLogicalIds["tasks-worker"]]);
    expect(
      Object.values(stack.resources).filter((entry) =>
        entry.Type.startsWith("GCP.SecretManager.")
      )
    ).toHaveLength(2);
    const own = outputs(1878);
    const numberedSettings = `projects/${previewSandboxProjectNumber}/secrets/${scope(1878).environment_id}-settings`;
    const apiResolved = await resolve(
      stack.resources[previewServiceLogicalIds.api]?.Props,
      {
        ...own,
        [previewSettingsSecretLogicalIds.accessors.api]: {
          ...own[previewSettingsSecretLogicalIds.accessors.api],
          name: numberedSettings,
        },
      }
    );
    expect(apiResolved.template.containers[0].env).toContainEqual({
      name: "WORKSPACE_PREVIEW_APPLICATION_SETTINGS",
      valueSource: {
        secretKeyRef: {
          secret: `${scope(1878).environment_id}-settings`,
          version: "1",
        },
      },
    });
    const tasksResolved = await resolve(
      stack.resources[previewServiceLogicalIds["tasks-worker"]]?.Props,
      {
        ...own,
        [previewSettingsSecretLogicalIds.accessors.worker]: {
          ...own[previewSettingsSecretLogicalIds.accessors.worker],
          name: numberedSettings,
        },
      }
    );
    expect(tasksResolved.template.containers[0].env).toContainEqual({
      name: "WORKSPACE_PREVIEW_APPLICATION_SETTINGS",
      valueSource: {
        secretKeyRef: {
          secret: `${scope(1878).environment_id}-settings`,
          version: "1",
        },
      },
    });
    // The scheduler template has no settings binding. The worker account is shared.
    const schedulerResolved = await resolve(
      stack.resources[previewServiceLogicalIds["scheduler-worker"]]?.Props,
      {
        ...own,
        [previewSettingsSecretLogicalIds.accessors.worker]: undefined,
      }
    );
    expect(
      schedulerResolved.template.containers[0].env.find(
        (entry: { name: string }) =>
          entry.name === "WORKSPACE_PREVIEW_APPLICATION_SETTINGS"
      )
    ).toBeUndefined();
  }
});

// The controller's prepared result: a real raw reuse plan for the unchanged
// stack, plus the database pin it found serving that stack.
const preparedProbe = async (input: PreviewServiceBindings) => {
  const pr = Number(input.approval.pr_number);
  const sha = input.approval.head_sha;
  const observed = observation(pr, sha, {}, input.database);
  const { rollout, servingDatabase } = await observePreviewRollout(
    planInput(pr, sha, inventoryOf(observed))
  );
  expect(rollout).toMatchObject({
    state: "planned",
    action: "reuse",
    services: [],
    queues: [],
    image: input.rollout.image,
  });
  return {
    approval: input.approval,
    database: input.database,
    state: "prepared",
    deploymentOrigin: `https://workspace-${pr}.vercel.app`,
    rollout,
    servingDatabase,
  } as const;
};

test("only a coherent prepared reuse result can bind a probe", async () => {
  const input = await preparedProbe(await inputFor(1878));
  const sibling = await preparedProbe(await inputFor(1879));
  const binding = await Effect.runPromise(previewProbeBinding(input));
  expect(Object.keys(binding).sort()).toEqual(["deploymentOrigin", "expected"]);
  expect(binding.expected.databaseEndpoint).toBe(input.database.endpoint);
  expect(JSON.stringify(binding)).not.toContain("postgresql://");
  const { servingDatabase: _, ...unpinned } = input;
  for (const invalid of [
    unpinned,
    ...[
      { state: "planned" },
      { deploymentOrigin: "https://site-git-pr.vercel.app" },
      { deploymentOrigin: "https://site.vercel.app/path" },
      { approval: sibling.approval },
      { database: sibling.database },
      { rollout: sibling.rollout },
      { servingDatabase: sibling.servingDatabase },
      ...[
        { action: "provision" },
        { queues: [{}] },
        { services: [{}] },
        { deployment_id: "dpl_other" },
      ].map((change) => ({ rollout: { ...input.rollout, ...change } })),
      ...[
        { version: undefined },
        { endpoint: undefined },
        { version: "5" },
        { version: "latest" },
        { version: "0" },
        { version: 4 },
        { endpoint: sibling.servingDatabase.endpoint },
        { endpoint: "https://example.invalid" },
        { endpoint: "A".repeat(64) },
      ].map((change) => ({
        servingDatabase: { ...input.servingDatabase, ...change },
      })),
    ].map((changes) => ({ ...input, ...changes })),
  ]) {
    expect(
      (
        await Effect.runPromiseExit(
          previewProbeBinding(JSON.parse(JSON.stringify(invalid)))
        )
      )._tag
    ).toBe("Failure");
  }
});

const runProbe = (
  input: Parameters<typeof exchangePreviewProbe>[0],
  send: PreviewProbeTransport
) =>
  Effect.runPromise(
    exchangePreviewProbe(input).pipe(
      Effect.provideService(PreviewProbeTransportService, send),
      Effect.orElseSucceed(() => undefined)
    )
  );

test("all resolved roles prove one approved generation per PR even at the same head", async () => {
  const deployments = await Promise.all(
    [1878, 1879].map(async (pr) => {
      const input = await inputFor(pr);
      const binding = await Effect.runPromise(
        previewProbeBinding(await preparedProbe(input))
      );
      return { pr, input, ...binding };
    })
  );
  const exchanges = await Promise.all(
    deployments.map(async ({ pr, input, expected, deploymentOrigin }) => {
      const sibling = deployments.find((other) => other.pr !== pr);
      if (!sibling) throw new Error("Missing sibling");
      const { resources, exit } = await declare(input, pr);
      expect(exit._tag).toBe("Success");
      const identity = previewProofIdentity(expected);
      const siblingIdentity = previewProofIdentity(sibling.expected);
      if (!identity || !siblingIdentity)
        throw new Error("Missing synthetic identity");
      const host = `workspace-${pr}.vercel.app`;
      const frontend = {
        expected,
        deploymentOrigin,
        env: {
          VERCEL_ENV: "preview",
          VERCEL_GIT_PROVIDER: "github",
          VERCEL_GIT_REPO_ID: input.approval.repository_id,
          VERCEL_URL: host,
          VERCEL_DEPLOYMENT_ID: input.approval.vercel_deployment_id,
          VERCEL_GIT_COMMIT_REF: input.approval.head_ref,
          VERCEL_GIT_COMMIT_SHA: input.approval.head_sha,
        },
        databaseUrl: Redacted.make(databaseFor(pr)),
      };
      const grant = await resolve(
        resources[`${ids.api}Invoker`]?.Props,
        outputs(pr)
      );
      const topic = "workspace-paid-fulfillment";
      const queue = await resolve(
        resources[previewQueueLogicalIds[topic]]?.Props,
        outputs(pr)
      );
      const tasks = await resolve(
        resources[ids["tasks-worker"]]?.Props,
        outputs(pr)
      );
      const tasksGrant = await resolve(
        resources[`${ids["tasks-worker"]}Invoker`]?.Props,
        outputs(pr)
      );
      const tasksHost = `${tasks.serviceId}-759037106024.${tasks.location}.run.app`;
      let apiResponse: Response | undefined;
      let apiRuntime: Parameters<typeof previewProbeRoute>[0] | undefined;
      for (const role of ["api", "tasks-worker", "scheduler-worker"] as const) {
        const props = await resolve(resources[ids[role]]?.Props, outputs(pr));
        const env = {
          ...Object.fromEntries(
            props.template.containers[0].env
              .filter((item: { name: string }) => item.name !== "DATABASE_URL")
              .map((item: { name: string; value: string }) => [
                item.name,
                item.value,
              ])
          ),
          K_REVISION: props.template.revision,
          K_SERVICE: props.serviceId,
        };
        const runtime = {
          expected,
          env,
          databaseUrl: Redacted.make(databaseFor(pr, true)),
        };
        const proof = verifyPreviewEnvironmentProof({ ...runtime, role });
        if (!proof) throw new Error("Missing runtime proof");
        const destination = previewTaskRouting({ ...runtime, role })?.(topic);
        expect(destination).toEqual({
          projectId: scope(pr).project,
          location: tasks.location,
          workerUrl: `https://${tasks.traffic[0].tag}---${tasksHost}`,
          audience: `https://${tasksHost}`,
          invokerServiceAccountEmail: tasksGrant.member.replace(
            "serviceAccount:",
            ""
          ),
          previewGeneration: proof.generation,
          queueId: queue.queueId,
        });
        expect(
          previewTaskRouting({ ...runtime, role, expected: sibling.expected })
        ).toBeUndefined();
        expect(
          verifyPreviewEnvironmentProof({
            expected: sibling.expected,
            role,
            env,
            databaseUrl: Redacted.make(databaseFor(sibling.pr)),
          })
        ).toBeUndefined();
        expect(proof).toEqual({
          commitSha: expected.commitSha,
          cloudRunRevision: props.template.revision,
          workerTag: identity.desired.version.revision_tag,
          generation: identity.generation,
        });
        expect(
          verifyPreviewEnvironmentProof({
            expected,
            role,
            env,
            databaseUrl: Redacted.make(databaseFor(sibling.pr)),
          })
        ).toBeUndefined();
        const server = HttpRouter.toWebHandler(previewProbeRoute(runtime), {
          disableLogger: true,
        });
        try {
          const serviceHost = `${props.serviceId}-759037106024.${props.location}.run.app`;
          const url = `https://${props.traffic[0].tag}---${serviceHost}/api/internal/backend-preview`;
          if (role !== "api") {
            const response = await server.handler(
              new Request(url, {
                headers: { [previewGenerationHeader]: proof.generation },
              })
            );
            expect(response.status).toBe(503);
            // Even a well-formed worker proof cannot stand in for the API.
            expect(
              await runProbe(frontend, async () =>
                Response.json(proof, {
                  headers: {
                    [backendRevisionHeader]: proof.commitSha,
                    [cloudRunRevisionHeader]: proof.cloudRunRevision,
                    [previewGenerationHeader]: proof.generation,
                  },
                })
              )
            ).toBeUndefined();
            continue;
          }
          const received = await runProbe(frontend, async (request) => {
            if (
              grant.member !== `serviceAccount:${request.invoker}` ||
              request.audience !== `https://${serviceHost}` ||
              request.url !== url
            )
              return new Response(null, { status: 403 });
            return server.handler(new Request(request.url, request.init));
          });
          expect(received).toEqual(proof);
          const wrongGeneration = await server.handler(
            new Request(url, {
              headers: {
                [previewGenerationHeader]: siblingIdentity.generation,
              },
            })
          );
          expect(wrongGeneration.status).toBe(503);
          expect(await wrongGeneration.text()).toBe("");
          // Effect routes HEAD to GET by default. Only GET may return proof headers.
          const head = await server.handler(
            new Request(url, {
              method: "HEAD",
              headers: { [previewGenerationHeader]: identity.generation },
            })
          );
          expect(head.status).toBe(503);
          expect(head.headers.get(previewGenerationHeader)).toBeNull();
          apiRuntime = runtime;
          apiResponse = await server.handler(
            new Request(url, {
              headers: { [previewGenerationHeader]: identity.generation },
            })
          );
          expect(apiResponse.status).toBe(200);
        } finally {
          await server.dispose();
        }
      }
      if (!apiResponse || !apiRuntime) throw new Error("Missing API proof");
      return {
        frontend,
        apiResponse,
        runtime: apiRuntime,
        generation: identity.generation,
      };
    })
  );
  const [first, second] = exchanges;
  if (!first || !second) throw new Error("Missing PR pair");
  await checkPreviewRpcIsolation(first, second);
  for (const own of exchanges) {
    const sibling = exchanges.find((other) => other !== own);
    if (!sibling) throw new Error("Missing sibling exchange");
    expect(own.generation).not.toBe(sibling.generation);
    expect(
      await runProbe(own.frontend, async () => sibling.apiResponse)
    ).toBeUndefined();
  }
});

const withDeployment = (
  input: PreviewServiceBindings,
  deploymentId: string
): PreviewServiceBindings => ({
  ...input,
  approval: exactApprovalRow({
    ...input.approval,
    vercel_deployment_id: deploymentId,
  }),
  rollout: { ...input.rollout, deployment_id: deploymentId },
});

const frontendGrant = (pr: number, deploymentId: string) => {
  const env = scope(pr);
  return {
    kind: "iam.serviceAccount",
    name: `projects/deskohub-workspace-sandbox/serviceAccounts/${env.service_accounts["frontend-invoker"]}`,
    role: "roles/iam.workloadIdentityUser",
    member: `principal://iam.googleapis.com/${previewFrontendPool}/subject/${deploymentId}`,
  };
};

test("only the checked deployment may act as its own PR's frontend invoker, while publishing or draining", async () => {
  for (const mode of ["publishing", "draining"] as const) {
    const grants = await Promise.all(
      [1878, 1879].map(async (pr) => {
        const input = await inputFor(pr);
        const { exit, resources } = await declare(input, pr, mode);
        expect(exit._tag).toBe("Success");
        // Resolve every declared member before looking for identity grants.
        const members = await Promise.all(
          Object.entries(resources)
            .filter(([, entry]) => entry.Type === "GCP.IAM.Member")
            .map(async ([id, entry]) => ({
              id,
              ...(await resolve(entry.Props, outputs(pr))),
            }))
        );
        expect(
          members
            .filter(
              (member) =>
                member.role === "roles/iam.workloadIdentityUser" ||
                !member.member.startsWith("serviceAccount:")
            )
            .map((member) => member.id)
        ).toEqual([previewFrontendGrantLogicalId]);
        const entry = resources[previewFrontendGrantLogicalId];
        expect(entry?.Type).toBe("GCP.IAM.Member");
        expect(Object.keys(upstream(entry?.Props.name)).sort()).toEqual(
          [
            previewAccountLogicalIds["frontend-invoker"],
            ...Object.values(previewServiceLogicalIds).map(
              (id) => `${id}Invoker`
            ),
          ].sort()
        );
        // No grant reaches the project or another account's keys.
        for (const other of Object.values(resources)) {
          expect(other.Type).not.toBe("GCP.IAM.ServiceAccountKey");
          if (other.Type === "GCP.IAM.Member") {
            expect(other.Props.kind).not.toBe("project");
          }
        }
        const grant = await resolve(entry?.Props, outputs(pr));
        expect(grant).toEqual(
          frontendGrant(pr, input.approval.vercel_deployment_id)
        );
        return grant;
      })
    );
    // Siblings at the same head never share a principal or an account.
    const [first, second] = grants;
    expect(first?.member).not.toBe(second?.member);
    expect(first?.name).not.toBe(second?.name);
  }
});

test("a new deployment moves the grant to its own subject under the same logical ID", async () => {
  const input = await inputFor(1878);
  const before = await declare(input);
  const after = await declare(withDeployment(input, "dpl_Redeployed1878"));
  expect(after.exit._tag).toBe("Success");
  expect(Object.keys(after.resources).sort()).toEqual(
    Object.keys(before.resources).sort()
  );
  expect(
    await resolve(
      after.resources[previewFrontendGrantLogicalId]?.Props,
      outputs(1878)
    )
  ).toEqual(frontendGrant(1878, "dpl_Redeployed1878"));
  // The approval and the rollout must name the same deployment.
  const { exit, resources } = await declare({
    ...input,
    rollout: { ...input.rollout, deployment_id: "dpl_Redeployed1878" },
  });
  expect(exit._tag).toBe("Failure");
  expect(resources).toEqual({});
});

test("only the PR's own frontend invoker output can receive the deployment's identity", async () => {
  const { resources } = await declare(await inputFor(1878));
  const props = resources[previewFrontendGrantLogicalId]?.Props;
  const own = outputs(1878);
  const id = previewAccountLogicalIds["frontend-invoker"];
  const accountOf = (
    pr: number,
    role: "frontend-invoker" | "tasks-invoker"
  ) => {
    const env = scope(pr);
    const email = env.service_accounts[role];
    return { email, name: `projects/${env.project}/serviceAccounts/${email}` };
  };
  const account = accountOf(1878, "frontend-invoker");
  const sibling = accountOf(1879, "frontend-invoker");
  const tasks = accountOf(1878, "tasks-invoker");
  expect(outputsFor(1878)[id]).toEqual(account);
  for (const changed of [
    sibling,
    tasks,
    { ...account, email: sibling.email },
    { ...account, name: sibling.name },
    { ...account, email: undefined },
    {
      ...account,
      name: `projects/759037106024/serviceAccounts/${account.email}`,
    },
    {
      ...account,
      name: `projects/-/serviceAccounts/${account.email}`,
    },
    { ...account, name: `${account.name}/keys/synthetic` },
    { ...account, email: account.email.toUpperCase() },
  ]) {
    await expect(resolve(props, { ...own, [id]: changed })).rejects.toThrow(
      "Unexpected preview frontend invoker"
    );
  }
});

test("the frontend grant waits for all three invokers of this environment", async () => {
  const { resources } = await declare(await inputFor(1878));
  const props = resources[previewFrontendGrantLogicalId]?.Props;
  const own = outputs(1878);
  const sibling: ReturnType<typeof outputsFor> = outputs(1879);
  for (const id of Object.values(previewServiceLogicalIds)) {
    const key = `${id}Invoker`;
    for (const substitute of [
      sibling[key],
      { name: "projects/unexpected" },
      { name: "" },
    ]) {
      await expect(
        resolve(props, { ...own, [key]: substitute })
      ).rejects.toThrow("Unexpected preview service grant");
    }
  }
});

const modes = ["publishing", "draining"] as const;
const admissions = ["frontend-withdrawn", "api-closed"] as const;
const frontendAccount = previewAccountLogicalIds["frontend-invoker"];
const apiGrant = previewServiceInvokerLogicalIds.api;
const workerGrants = [
  previewServiceInvokerLogicalIds["tasks-worker"],
  previewServiceInvokerLogicalIds["scheduler-worker"],
];
const withdrawn = {
  "frontend-withdrawn": [previewFrontendGrantLogicalId],
  "api-closed": [previewFrontendGrantLogicalId, apiGrant],
} satisfies Record<PreviewClosingAdmission, ReadonlyArray<string>>;

const closing = (
  input: PreviewServiceBindings,
  pr: number,
  mode: PreviewQueueMode,
  admission: PreviewClosingAdmission
) => registerPreview(declareClosingPreviewServices(input, mode, admission), pr);
const open = (
  input: PreviewServiceBindings,
  pr: number,
  mode: PreviewQueueMode
) => registerPreview(declarePreviewEnvironmentServices(input, mode), pr);

/** Every registered resource with its props resolved against the PR's outputs. */
const resolvedOf = async (
  resources: Awaited<ReturnType<typeof open>>["resources"],
  pr: number
) =>
  Object.fromEntries(
    await Promise.all(
      Object.entries(resources).map(async ([id, entry]) => [
        id,
        {
          Type: entry.Type,
          FQN: entry.FQN,
          Adopt: entry.Adopt,
          Props: await resolve(entry.Props, outputs(pr)),
        },
      ])
    )
  );

test("a closing admission withdraws only its grants and keeps every other declaration exact", async () => {
  const input = await inputFor(1878);
  for (const mode of modes) {
    const before = await open(input, 1878, mode);
    expect(before.exit._tag).toBe("Success");
    const expected = await resolvedOf(before.resources, 1878);
    const beforeGraph = planGraph(before);
    // Nothing outside the withdrawn rows depends on them.
    expect(beforeGraph.downstream.get(previewFrontendGrantLogicalId)).toEqual(
      []
    );
    expect(beforeGraph.downstream.get(apiGrant)).toEqual([
      previewFrontendGrantLogicalId,
    ]);
    for (const admission of admissions) {
      const after = await closing(input, 1878, mode, admission);
      expect(after.exit._tag).toBe("Success");
      const removed = withdrawn[admission];
      for (const id of removed)
        expect(expected[id]?.Type).toBe("GCP.IAM.Member");
      expect(await resolvedOf(after.resources, 1878)).toEqual(
        Object.fromEntries(
          Object.entries(expected).filter(([id]) => !removed.includes(id))
        )
      );
      // Worker invocation grants, the tasks invoker account and the mode's
      // queue permissions all stay.
      for (const id of [
        ...workerGrants,
        previewAccountLogicalIds["tasks-invoker"],
      ]) {
        expect(after.resources[id]).toBeDefined();
      }
      const enqueuers = Object.values(after.resources).filter(
        (entry) =>
          entry.Type === "GCP.IAM.Member" &&
          expected[entry.FQN]?.Props.role === "roles/cloudtasks.enqueuer"
      );
      expect(enqueuers.length > 0).toBe(mode === "publishing");
      expect(after.bindings).toEqual({});
      // Plan sees exactly the withdrawn rows' edges disappear.
      const afterGraph = planGraph(after);
      expect(lostEdges(afterGraph.upstream, beforeGraph.upstream)).toEqual({});
      expect(lostEdges(afterGraph.downstream, beforeGraph.downstream)).toEqual(
        {}
      );
      const services = Object.values(previewServiceLogicalIds).map(
        (id) => `${id}Invoker`
      );
      expect(lostEdges(beforeGraph.upstream, afterGraph.upstream)).toEqual(
        admission === "frontend-withdrawn"
          ? {
              [previewFrontendGrantLogicalId]: [
                frontendAccount,
                ...services,
              ].sort(),
            }
          : {
              [previewFrontendGrantLogicalId]: [
                frontendAccount,
                ...services,
              ].sort(),
              [apiGrant]: [
                frontendAccount,
                previewServiceLogicalIds.api,
              ].sort(),
            }
      );
      expect(lostEdges(beforeGraph.downstream, afterGraph.downstream)).toEqual(
        admission === "frontend-withdrawn"
          ? {
              [frontendAccount]: [previewFrontendGrantLogicalId],
              ...Object.fromEntries(
                services.map((id) => [id, [previewFrontendGrantLogicalId]])
              ),
            }
          : {
              [frontendAccount]: [
                apiGrant,
                previewFrontendGrantLogicalId,
              ].sort(),
              [previewServiceLogicalIds.api]: [apiGrant],
              [apiGrant]: [previewFrontendGrantLogicalId],
              ...Object.fromEntries(
                workerGrants.map((id) => [id, [previewFrontendGrantLogicalId]])
              ),
            }
      );
    }
  }
});

test("closing declarations never adopt, even under an ambient adopt policy", async () => {
  const input = await inputFor(1878);
  for (const mode of modes) {
    for (const admission of admissions) {
      const { exit, resources } = await registerPreview(
        declareClosingPreviewServices(input, mode, admission).pipe(adopt(true)),
        1878
      );
      expect(exit._tag).toBe("Success");
      expect(Object.keys(resources).sort()).toEqual(
        Object.keys(
          (await closing(input, 1878, mode, admission)).resources
        ).sort()
      );
      for (const entry of Object.values(resources))
        expect(entry.Adopt).toBe(false);
    }
  }
});

test("an unknown admission or invalid bindings refuse before any declaration", async () => {
  const input = await inputFor(1878);
  for (const admission of [
    undefined,
    null,
    "",
    "open",
    "closed",
    "API-CLOSED",
    "frontend-withdrawn ",
    "__proto__",
    "toString",
    "hasOwnProperty",
    1,
    {},
    ["api-closed"],
  ]) {
    const { exit, resources } = await registerPreview(
      declareClosingPreviewServices(
        input,
        "draining",
        JSON.parse(JSON.stringify({ admission })).admission
      ),
      1878
    );
    expect(exit._tag).toBe("Failure");
    expect(resources).toEqual({});
  }
  const sibling = await inputFor(1879);
  for (const admission of admissions) {
    for (const invalid of [
      { ...input, approval: sibling.approval },
      { ...input, rollout: { ...input.rollout, deployment_id: "dpl_other" } },
    ]) {
      const { exit, resources } = await closing(
        invalid,
        1878,
        "draining",
        admission
      );
      expect(exit._tag).toBe("Failure");
      expect(resources).toEqual({});
    }
  }
});

test("the open declaration ignores an untyped closing argument", async () => {
  const input = await inputFor(1878);
  // Callers without types may pass anything after the queue mode.
  const untyped = (...args: ReadonlyArray<unknown>) =>
    Reflect.apply(declarePreviewEnvironmentServices, undefined, args);
  for (const mode of modes) {
    const expected = Object.keys(
      (await open(input, 1878, mode)).resources
    ).sort();
    expect(expected).toContain(previewFrontendGrantLogicalId);
    expect(expected).toContain(apiGrant);
    for (const extra of [
      ...admissions,
      ["api-closed"],
      previewFrontendGrantLogicalId,
      [previewFrontendGrantLogicalId, apiGrant],
    ]) {
      const { exit, resources } = await registerPreview(
        untyped(input, mode, extra),
        1878
      );
      expect(exit._tag).toBe("Success");
      expect(Object.keys(resources).sort()).toEqual(expected);
    }
  }
});

test("closing one PR leaves an independent PR at the same head untouched", async () => {
  const [first, second] = await Promise.all([inputFor(1878), inputFor(1879)]);
  if (!first || !second) throw new Error("Missing PR pair");
  expect(first.approval.head_sha).toBe(second.approval.head_sha);
  const siblingBefore = await resolvedOf(
    (await open(second, 1879, "publishing")).resources,
    1879
  );
  const [closed, sibling] = await Promise.all([
    closing(first, 1878, "draining", "api-closed"),
    open(second, 1879, "publishing"),
  ]);
  expect(closed.exit._tag).toBe("Success");
  expect(sibling.exit._tag).toBe("Success");
  expect(await resolvedOf(sibling.resources, 1879)).toEqual(siblingBefore);
  expect(closed.resources[apiGrant]).toBeUndefined();
  expect(closed.resources[previewFrontendGrantLogicalId]).toBeUndefined();
  // The closed PR's remaining grants name only its own services and accounts.
  for (const id of workerGrants) {
    const own = await resolve(closed.resources[id]?.Props, outputs(1878));
    const other = siblingBefore[id]?.Props;
    expect(own.name).not.toBe(other.name);
    expect(own.member).not.toBe(other.member);
  }
  expect(siblingBefore[previewFrontendGrantLogicalId]?.Props).toEqual(
    frontendGrant(1879, second.approval.vercel_deployment_id)
  );
  // Both PRs closing at once, at different stages, stay independent.
  const [a, b] = await Promise.all([
    closing(first, 1878, "draining", "frontend-withdrawn"),
    closing(second, 1879, "draining", "api-closed"),
  ]);
  expect(a.resources[apiGrant]).toBeDefined();
  expect(b.resources[apiGrant]).toBeUndefined();
  const ownApi = await resolve(a.resources[apiGrant]?.Props, outputs(1878));
  expect(ownApi.name).toContain(scope(1878).services.api);
});

const cache: PreviewQueueTopic = "workspace-cache-invalidation";
const fulfillment: PreviewQueueTopic = "workspace-paid-fulfillment";
const recovery: PreviewQueueTopic = "workspace-late-payment-recovery";
const cleanup: PreviewQueueTopic = "workspace-reservation-hold-cleanup";

/** Every list the controller may pass, from all five queues to none. */
const remainingLists: ReadonlyArray<ReadonlyArray<PreviewQueueTopic>> = [
  ...previewQueueTopics.map((_, index) => previewQueueTopics.slice(index)),
  [],
];
const afterDrain = (
  input: PreviewServiceBindings,
  pr: number,
  remaining: ReadonlyArray<PreviewQueueTopic>
) => registerPreview(declareAfterPreviewDrain(input, remaining), pr);
const deletedQueues = (remaining: ReadonlyArray<PreviewQueueTopic>) =>
  previewQueueTopics
    .filter((topic) => !remaining.includes(topic))
    .map((topic) => previewQueueLogicalIds[topic]);
const untypedTopics = <T>(value: T): ReadonlyArray<PreviewQueueTopic> =>
  Reflect.get({ value }, String("value"));

test("after drain keeps the API-closed draining stack except each deleted queue", async () => {
  const input = await inputFor(1878);
  const before = await closing(input, 1878, "draining", "api-closed");
  expect(before.exit._tag).toBe("Success");
  expect(Object.keys(before.resources)).toHaveLength(24);
  const expected = await resolvedOf(before.resources, 1878);
  const beforeGraph = planGraph(before);
  for (const id of Object.values(previewQueueLogicalIds)) {
    expect(expected[id]?.Type).toBe("GCP.CloudTasks.Queue");
    // Draining declares no enqueuer grant, so no row depends on a queue.
    expect(beforeGraph.upstream.get(id)).toEqual([]);
    expect(beforeGraph.downstream.get(id)).toEqual([]);
  }
  expect(remainingLists).toHaveLength(previewQueueTopics.length + 1);
  for (const remaining of remainingLists) {
    const after = await afterDrain(input, 1878, remaining);
    expect(after.exit._tag).toBe("Success");
    const removed = deletedQueues(remaining);
    expect(Object.keys(after.resources)).toHaveLength(19 + remaining.length);
    // Every surviving service, invoker, secret, accessor, account and tasks
    // invoker grant, and every remaining queue, keeps its resolved props.
    expect(await resolvedOf(after.resources, 1878)).toEqual(
      Object.fromEntries(
        Object.entries(expected).filter(([id]) => !removed.includes(id))
      )
    );
    expect(after.bindings).toEqual({});
    const afterGraph = planGraph(after);
    const kept = <V>(edges: ReadonlyMap<string, V>) =>
      new Map([...edges].filter(([id]) => !removed.includes(id)));
    expect(afterGraph.upstream).toEqual(kept(beforeGraph.upstream));
    expect(afterGraph.downstream).toEqual(kept(beforeGraph.downstream));
  }
});

test("after drain with every queue remaining matches the API-closed draining declaration", async () => {
  const input = await inputFor(1878);
  const closed = await closing(input, 1878, "draining", "api-closed");
  const drained = await afterDrain(input, 1878, previewQueueTopics);
  expect(Object.keys(drained.resources)).toEqual(Object.keys(closed.resources));
  expect(await resolvedOf(drained.resources, 1878)).toEqual(
    await resolvedOf(closed.resources, 1878)
  );
  expect(planGraph(drained)).toEqual(planGraph(closed));
});

test("after drain never adopts, even under an ambient adopt policy", async () => {
  const input = await inputFor(1878);
  for (const remaining of remainingLists) {
    const { exit, resources } = await registerPreview(
      declareAfterPreviewDrain(input, remaining).pipe(adopt(true)),
      1878
    );
    expect(exit._tag).toBe("Success");
    expect(Object.keys(resources).sort()).toEqual(
      Object.keys((await afterDrain(input, 1878, remaining)).resources).sort()
    );
    for (const entry of Object.values(resources))
      expect(entry.Adopt).toBe(false);
  }
});

test("after drain refuses an invalid remaining list or invalid bindings before any declaration", async () => {
  const input = await inputFor(1878);
  let reads = 0;
  for (const remaining of [
    untypedTopics(undefined),
    untypedTopics(null),
    untypedTopics("draining"),
    untypedTopics("api-closed"),
    untypedTopics(cleanup),
    untypedTopics({ 0: cleanup, length: 1 }),
    [cache],
    [fulfillment, recovery],
    [cleanup, recovery],
    [cleanup, cleanup],
    [...previewQueueTopics, cleanup],
    untypedTopics([
      previewQueueLogicalIds["workspace-reservation-hold-cleanup"],
    ]),
    untypedTopics(["reservation-hold-cleanup"]),
    untypedTopics([cleanup, undefined]),
    Object.defineProperty([cleanup], "length", { value: 2 }),
    Object.defineProperty([], "length", { value: 1 }),
    Object.assign([cleanup], { mode: "publishing" }),
    Object.defineProperty([], 0, {
      enumerable: true,
      get() {
        reads++;
        return cleanup;
      },
    }),
  ]) {
    const { exit, resources } = await afterDrain(input, 1878, remaining);
    expect(exit._tag).toBe("Failure");
    expect(resources).toEqual({});
  }
  expect(reads).toBe(0);
  const sibling = await inputFor(1879);
  for (const remaining of remainingLists) {
    for (const invalid of [
      { ...input, approval: sibling.approval },
      { ...input, rollout: { ...input.rollout, deployment_id: "dpl_other" } },
    ]) {
      const { exit, resources } = await afterDrain(invalid, 1878, remaining);
      expect(exit._tag).toBe("Failure");
      expect(resources).toEqual({});
    }
  }
});

test("no other declaration deletes a queue through an untyped extra argument", async () => {
  const input = await inputFor(1878);
  const untyped =
    (declaration: (...args: never) => unknown) =>
    (...args: ReadonlyArray<unknown>) =>
      Reflect.apply(declaration, undefined, args);
  const queueIds = Object.values(previewQueueLogicalIds);
  const extras = [[], [previewQueueTopics.at(-1)], { remaining: [] }];
  for (const mode of modes) {
    const expected = Object.keys(
      (await open(input, 1878, mode)).resources
    ).sort();
    expect(expected).toEqual(expect.arrayContaining(queueIds));
    for (const extra of extras) {
      const opened = await registerPreview(
        untyped(declarePreviewEnvironmentServices)(input, mode, extra),
        1878
      );
      expect(Object.keys(opened.resources).sort()).toEqual(expected);
      const database = await registerPreview(
        untyped(declarePreviewEnvironmentDatabase)(
          { prNumber: 1878, mode, remaining: extra },
          extra
        ),
        1878
      );
      expect(database.exit._tag).toBe("Success");
      expect(Object.keys(database.resources)).toEqual(
        expect.arrayContaining(queueIds)
      );
    }
    for (const admission of admissions) {
      const closedIds = Object.keys(
        (await closing(input, 1878, mode, admission)).resources
      ).sort();
      for (const extra of extras) {
        const { exit, resources } = await registerPreview(
          untyped(declareClosingPreviewServices)(input, mode, admission, extra),
          1878
        );
        expect(exit._tag).toBe("Success");
        expect(Object.keys(resources).sort()).toEqual(closedIds);
      }
    }
  }
  // Nor does an extra argument widen after drain back to publishing.
  const drained = await registerPreview(
    untyped(declareAfterPreviewDrain)(input, [], "publishing"),
    1878
  );
  expect(Object.keys(drained.resources).sort()).toEqual(
    Object.keys((await afterDrain(input, 1878, [])).resources).sort()
  );
});

test("after drain on one PR leaves an independent PR at the same head untouched", async () => {
  const [first, second] = await Promise.all([inputFor(1878), inputFor(1879)]);
  if (!first || !second) throw new Error("Missing PR pair");
  expect(first.approval.head_sha).toBe(second.approval.head_sha);
  const siblingOpen = await resolvedOf(
    (await open(second, 1879, "publishing")).resources,
    1879
  );
  const siblingClosed = await resolvedOf(
    (await closing(second, 1879, "draining", "api-closed")).resources,
    1879
  );
  for (const remaining of remainingLists) {
    const [drained, opened, closed] = await Promise.all([
      afterDrain(first, 1878, remaining),
      open(second, 1879, "publishing"),
      closing(second, 1879, "draining", "api-closed"),
    ]);
    expect(drained.exit._tag).toBe("Success");
    expect(await resolvedOf(opened.resources, 1879)).toEqual(siblingOpen);
    expect(await resolvedOf(closed.resources, 1879)).toEqual(siblingClosed);
    // The drained PR's remaining queues are its own, never the sibling's.
    for (const topic of remaining) {
      const id = previewQueueLogicalIds[topic];
      const own = await resolve(drained.resources[id]?.Props, outputs(1878));
      expect(own.queueId).toBe(scope(1878).queues[topic]);
      expect(own.queueId).not.toBe(siblingClosed[id]?.Props.queueId);
    }
  }
  // Both PRs after drain at once, at different suffixes, stay independent.
  const [a, b] = await Promise.all([
    afterDrain(first, 1878, previewQueueTopics.slice(4)),
    afterDrain(second, 1879, previewQueueTopics.slice(1)),
  ]);
  expect(Object.keys(a.resources)).toHaveLength(20);
  expect(Object.keys(b.resources)).toHaveLength(23);
  const ownCleanup = await resolve(
    a.resources[previewQueueLogicalIds["workspace-reservation-hold-cleanup"]]
      ?.Props,
    outputs(1878)
  );
  expect(ownCleanup.queueId).toBe(
    scope(1878).queues["workspace-reservation-hold-cleanup"]
  );
});

import { expect, test } from "bun:test";
import * as Alchemy from "alchemy";
import * as Effect from "effect/Effect";
import type { PreviewServiceBindings } from "./preview-environment-target";

const action = (file: string) =>
  import(
    new URL(
      `../../../../.github/actions/workspace-backend-preview/${file}.mjs`,
      import.meta.url
    ).href
  );
const { observePreviewServices } = await action("cloud-run-inventory");
const { desiredFor, sandbox, digest, accessToken } = await action(
  "cloud-run.test-utils"
);

import { evaluate } from "../stack-evaluation.test-utils";
import { outputsFor, resolve, scope } from "./preview-environment.test-utils";
import type { PreviewQueueMode } from "./preview-environment-queues";
import { declarePreviewEnvironmentServices } from "./preview-environment-services";

const inputFor = (pr: number): PreviewServiceBindings => {
  const env = scope(pr);
  const sha = "a".repeat(40);
  return {
    approval: {
      repository_id: "1015951989",
      pr_number: String(pr),
      head_sha: sha,
      head_ref: `feat/pr-${pr}`,
      vercel_deployment_id: `dpl_pr${pr}`,
      neon_project_id: "test-sandbox",
      neon_branch_id: `br-pr-${pr}`,
    },
    rollout: {
      state: "planned",
      action: "provision",
      environment_id: env.environment_id,
      head_sha: sha,
      build_generation: "9",
      deployment_id: `dpl_pr${pr}`,
      database_branch_id: `br-pr-${pr}`,
      image_digest: digest("d"),
      image: `${env.image_repository}@${digest("d")}`,
    },
    database: {
      secretId: `${env.environment_id}-database`,
      version: "4",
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
const outputs = (pr: number) => {
  const env = scope(pr);
  const name = `projects/${env.project}/secrets/${env.environment_id}-database`;
  return {
    ...outputsFor(pr),
    PreviewEnvironmentDatabaseSecretAccessorApi: {
      name,
      member: `serviceAccount:${env.service_accounts.api}`,
    },
    PreviewEnvironmentDatabaseSecretAccessorWorker: {
      name,
      member: `serviceAccount:${env.service_accounts.worker}`,
    },
    ...Object.fromEntries(
      Object.entries(ids).map(([role, id]) => [
        id,
        {
          name: `projects/${env.project}/locations/${env.region}/services/${env.services[role]}`,
        },
      ])
    ),
  };
};

test("the inventory accepts the resolved bindings of concurrent publishing and draining stacks", async () => {
  const world = sandbox();
  await Promise.all(
    [1878, 1879].map(async (pr) => {
      const input = inputFor(pr);
      const desired = desiredFor(pr, input.approval.head_sha);
      const { exit, resources } = await declare(
        input,
        pr,
        pr === 1878 ? "publishing" : "draining"
      );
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
        Object.assign(revision, props.template);
        Object.assign(policy, {
          bindings: [{ role: grant.role, members: [grant.member] }],
        });
      }
      const result = await observePreviewServices({
        desired,
        accessToken,
        request: world.request,
      });
      for (const role of Object.keys(ids))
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
    })
  );
});

test("inconsistent plans and secret pins fail before registering any resources", async () => {
  const input = inputFor(1878);
  const sibling = inputFor(1879);
  for (const invalid of [
    { ...input, approval: sibling.approval },
    { ...input, rollout: sibling.rollout },
    { ...input, database: sibling.database },
    ...[
      { repository_id: "1" },
      { pr_number: "01878" },
      { head_ref: "main" },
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
  const { resources } = await declare(inputFor(1878));
  const own = outputs(1878);
  const other = outputs(1879);
  for (const [id, changes] of [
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

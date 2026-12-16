import { describe, expect, test } from "bun:test";
import {
  previewAccountLogicalIds,
  previewDatabaseSecretLogicalIds,
  previewEnvironmentState,
  previewFoundationLogicalIds,
} from "@deskohub/workspace-cloud-run/preview-environment";
import * as Alchemy from "alchemy";
import { adopt } from "alchemy/AdoptPolicy";
import { isOutput, upstream } from "alchemy/Output";
import * as Effect from "effect/Effect";
import { evaluate } from "../stack-evaluation.test-utils";
import {
  outputsFor,
  previewAction,
  resolve,
  scope,
} from "./preview-environment.test-utils";
import { declarePreviewEnvironmentDatabase } from "./preview-environment-database";
import {
  declarePreviewEnvironmentQueues,
  type PreviewQueueMode,
} from "./preview-environment-queues";

const ownStack = (
  prNumber: number,
  stage = scope(prNumber).environment_id
) => ({
  stage,
  stack: { name: previewEnvironmentState.stack, stage },
});

const declareQueues = (prNumber: number, mode: PreviewQueueMode) => {
  const { stage, stack } = ownStack(prNumber);
  return evaluate(
    declarePreviewEnvironmentQueues({ prNumber, mode }).pipe(
      Effect.provideService(Alchemy.Stage, stage)
    ),
    stack
  );
};

const declare = (
  prNumber: number,
  mode: PreviewQueueMode,
  stage = scope(prNumber).environment_id,
  stack = ownStack(prNumber, stage).stack
) =>
  evaluate(
    declarePreviewEnvironmentDatabase({ prNumber, mode }).pipe(
      Effect.provideService(Alchemy.Stage, stage)
    ),
    stack
  );

const secretId = previewDatabaseSecretLogicalIds.secret;
const accessorIds = previewDatabaseSecretLogicalIds.accessors;
const databaseIds = [secretId, accessorIds.api, accessorIds.worker];

const expectedSecretId = (prNumber: number) =>
  `${scope(prNumber).environment_id}-database`;

describe("per-PR preview environment database secret", () => {
  test("keeps the deployed state keys stable", () => {
    expect(databaseIds).toEqual([
      "PreviewEnvironmentDatabaseSecret",
      "PreviewEnvironmentDatabaseSecretAccessorApi",
      "PreviewEnvironmentDatabaseSecretAccessorWorker",
    ]);
  });

  for (const mode of ["publishing", "draining"] as const) {
    test(`adds only the secret and its two accessors to the ${mode} queues`, async () => {
      const foundation = await declareQueues(1878, mode);
      const { exit, resources } = await declare(1878, mode);
      expect(exit._tag).toBe("Success");
      expect(Object.keys(resources).sort()).toEqual(
        [...Object.keys(foundation.resources), ...databaseIds].sort()
      );
      for (const [id, entry] of Object.entries(resources)) {
        expect(entry.LogicalId).toBe(id);
        expect(entry.FQN).toBe(id);
        expect(entry.Namespace).toBeUndefined();
      }
      for (const id of Object.keys(foundation.resources)) {
        expect(await resolve(resources[id]?.Props)).toEqual(
          await resolve(foundation.resources[id]?.Props)
        );
      }
      if (exit._tag === "Success") {
        const value = exit.value;
        expect(Object.keys(value).sort()).toEqual(
          [
            "accounts",
            "databaseAccessors",
            "databaseSecret",
            "queues",
            "resources",
          ].sort()
        );
        expect(value.resources).toEqual(scope(1878));
      }
    });
  }

  for (const mode of ["publishing", "draining"] as const) {
    test(`never adopts the ${mode} secret, its grants or its foundation, even under an ambient adopt policy`, async () => {
      const { stage, stack } = ownStack(1878);
      const { exit, resources } = await evaluate(
        declarePreviewEnvironmentDatabase({ prNumber: 1878, mode }).pipe(
          adopt(true),
          Effect.provideService(Alchemy.Stage, stage)
        ),
        stack
      );
      expect(exit._tag).toBe("Success");
      expect(Object.keys(resources).sort()).toEqual(
        Object.keys((await declare(1878, mode)).resources).sort()
      );
      expect(new Set(Object.values(resources).map((r) => r.Type))).toEqual(
        new Set([
          "GCP.IAM.ServiceAccount",
          "GCP.CloudTasks.Queue",
          "GCP.IAM.Member",
          "GCP.SecretManager.Secret",
        ])
      );
      for (const entry of Object.values(resources)) {
        expect(entry.Adopt).toBe(false);
      }
    });
  }

  test("the draining foundation matches every state key and expected resolved grant", async () => {
    const { foundationGrantRows } = await previewAction(
      "foundation-grants.test-utils"
    );
    const { desiredFor } = await previewAction("queue.test-utils");
    for (const pr of [1878, 18780]) {
      const { resources } = await declare(pr, "draining");
      const desired = desiredFor(pr);
      expect(Object.keys(resources).sort()).toEqual(
        [...previewFoundationLogicalIds].sort()
      );
      const rows = foundationGrantRows(desired, {
        secretParent: desired.resources.project,
      });
      const grantIds = Object.keys(resources).filter(
        (id) => resources[id]?.Type === "GCP.IAM.Member"
      );
      expect(rows).toHaveLength(grantIds.length);
      for (const [id, row] of rows) {
        expect(grantIds).toContain(id);
        expect(await resolve(resources[id]?.Props, outputsFor(pr))).toEqual(
          row.props
        );
        expect(row.attr).toEqual(row.props);
      }
    }
  });

  test("declares the secret container alone, replicated only in the region", async () => {
    const { resources } = await declare(1878, "publishing");
    const secret = resources[secretId];
    expect(secret?.Type).toBe("GCP.SecretManager.Secret");
    expect(secret?.Props).toEqual({
      secretId: expectedSecretId(1878),
      replication: {
        userManaged: { replicas: [{ location: "europe-west1" }] },
      },
    });
    const types = new Set(Object.values(resources).map((entry) => entry.Type));
    for (const type of types) {
      expect(type).not.toMatch(/SecretVersion|ServiceAccountKey|Key$/);
    }
    expect(
      Object.values(resources).filter((entry) =>
        entry.Type.startsWith("GCP.SecretManager.")
      )
    ).toHaveLength(1);
  });

  test("grants secret access to api and worker only, on this secret, after it and their accounts", async () => {
    const env = scope(1878);
    for (const mode of ["publishing", "draining"] as const) {
      const { resources } = await declare(1878, mode);
      const grants = Object.entries(resources).filter(
        ([, entry]) =>
          entry.Type === "GCP.IAM.Member" &&
          (entry.Props.kind === "secretmanager.secret" ||
            String(entry.Props.role).startsWith("roles/secretmanager."))
      );
      expect(grants.map(([id]) => id).sort()).toEqual(
        [accessorIds.api, accessorIds.worker].sort()
      );
      for (const account of ["api", "worker"] as const) {
        const props = resources[accessorIds[account]]?.Props;
        expect(isOutput(props?.name)).toBe(true);
        expect(Object.keys(upstream(props?.name))).toEqual([secretId]);
        expect(Object.keys(upstream(props?.member))).toEqual([
          previewAccountLogicalIds[account],
        ]);
        expect(await resolve(props)).toEqual({
          kind: "secretmanager.secret",
          name: `projects/deskohub-workspace-sandbox/secrets/${expectedSecretId(1878)}`,
          role: "roles/secretmanager.secretAccessor",
          member: `serviceAccount:${env.service_accounts[account]}`,
        });
      }
    }
  });

  test("rejects a foreign secret or runtime account before granting access", async () => {
    const { resources } = await declare(1878, "publishing");
    const own = outputsFor(1878);
    const sibling = outputsFor(1879);
    const foreignSecrets = [
      sibling[secretId],
      { name: expectedSecretId(1878) },
      { name: `projects/759037106025/secrets/${expectedSecretId(1878)}` },
      { name: `projects/another-project/secrets/${expectedSecretId(1878)}` },
      {
        name: `projects/deskohub-workspace-sandbox/secrets/${expectedSecretId(1878)}-x`,
      },
    ];
    for (const account of ["api", "worker"] as const) {
      const props = resources[accessorIds[account]]?.Props;
      const numbered = `projects/759037106024/secrets/${expectedSecretId(1878)}`;
      expect(
        (await resolve(props, { ...own, [secretId]: { name: numbered } })).name
      ).toBe(numbered);
      for (const foreign of foreignSecrets) {
        await expect(
          resolve(props, { ...own, [secretId]: foreign })
        ).rejects.toThrow("Unexpected preview");
      }
      const accountId = previewAccountLogicalIds[account];
      await expect(
        resolve(props, { ...own, [accountId]: sibling[accountId] })
      ).rejects.toThrow("Unexpected preview");
    }
  });

  test("keeps two concurrent PRs' secrets and members disjoint", async () => {
    const [first, second] = await Promise.all([
      declare(1878, "publishing"),
      declare(1879, "draining"),
    ]);
    expect(first.exit._tag).toBe("Success");
    expect(second.exit._tag).toBe("Success");
    const names = async (
      { resources }: typeof first,
      pr: number
    ): Promise<ReadonlyArray<unknown>> => [
      resources[secretId]?.Props.secretId,
      ...(await resolve(
        [accessorIds.api, accessorIds.worker].flatMap((id) => [
          resources[id]?.Props.name,
          resources[id]?.Props.member,
        ]),
        outputsFor(pr)
      )),
    ];
    const firstNames = new Set(await names(first, 1878));
    for (const name of await names(second, 1879)) {
      expect(firstNames.has(name)).toBe(false);
    }
    expect(first.resources[secretId]?.Props.secretId).toBe(
      expectedSecretId(1878)
    );
    expect(second.resources[secretId]?.Props.secretId).toBe(
      expectedSecretId(1879)
    );
  });

  test("declares nothing outside the PR's own stage or stack", async () => {
    for (const stage of [
      scope(1879).environment_id,
      "preview",
      "sandbox",
      `${scope(1878).environment_id}-x`,
      "",
    ]) {
      for (const mode of ["publishing", "draining"] as const) {
        const { exit, resources } = await declare(1878, mode, stage);
        expect(exit._tag).toBe("Failure");
        expect(resources).toEqual({});
      }
    }
    const stage = scope(1878).environment_id;
    const { exit, resources } = await declare(1878, "publishing", stage, {
      name: "OtherStack",
      stage,
    });
    expect(exit._tag).toBe("Failure");
    expect(resources).toEqual({});
  });

  test("refuses an unknown mode or a PR number the environment cannot be named for", async () => {
    // A caller outside the type system can still pass any string.
    const unknownMode: PreviewQueueMode = JSON.parse('"deleting"');
    const unknown = await declare(1878, unknownMode);
    expect(unknown.exit._tag).toBe("Failure");
    expect(unknown.resources).toEqual({});
    for (const prNumber of [0, -1, 1.5, 1_000_000_000]) {
      const { exit, resources } = await declare(
        prNumber,
        "publishing",
        scope(1).environment_id
      );
      expect(exit._tag).toBe("Failure");
      expect(resources).toEqual({});
    }
  });
});

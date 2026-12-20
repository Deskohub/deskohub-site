import { describe, expect, test } from "bun:test";
import {
  previewAccountLogicalIds,
  previewFrontendPrincipal,
} from "@deskohub/workspace-cloud-run/preview-environment";
import * as Alchemy from "alchemy";
import { adopt } from "alchemy/AdoptPolicy";
import { isOutput, upstream } from "alchemy/Output";
import { Stack } from "alchemy/Stack";
import * as Effect from "effect/Effect";
import { evaluate } from "../stack-evaluation.test-utils";
import {
  declarePreviewDeploymentSecret,
  type PreviewDeploymentSecretPhase,
} from "./preview-deployment-secret";
import {
  accountIds,
  deploymentOutputsFor,
  identityOf,
  ownStack,
  type PreviewAccountFoundation,
  syntheticDeploymentId,
} from "./preview-deployment-secret.test-utils";
import { resolve, scope } from "./preview-environment.test-utils";
import { declarePreviewEnvironmentAccounts } from "./preview-environment-accounts";

interface DeclareOptions {
  readonly stage?: string;
  readonly stack?: { readonly name: string; readonly stage: string };
  /** Hands the declaration another foundation, as a confused caller might. */
  readonly substitute?: (foundation: PreviewAccountFoundation) => unknown;
  /** More deployments of the same PR, declared after the first one. */
  readonly more?: ReadonlyArray<string>;
  /** Another stage or stack name for the secret alone, after the accounts. */
  readonly secretScope?: {
    readonly stage?: string;
    readonly stack?: string;
    readonly stackStage?: string;
  };
}

/** Lets a test pass what a caller outside the type system could. */
const loose = <A>(...args: ReadonlyArray<unknown>): A => Reflect.get(args, "0");

/**
 * Declares a PR's accounts, then one deployment's secret on them, in the
 * PR's own stack unless the options say otherwise.
 */
const declareSecret = (
  prNumber: number,
  deploymentId: string,
  phase: PreviewDeploymentSecretPhase,
  {
    stage = scope(prNumber).environment_id,
    stack = ownStack(prNumber, stage),
    substitute = (foundation) => foundation,
    more = [],
    secretScope = {},
  }: DeclareOptions = {}
) =>
  evaluate(
    Effect.gen(function* () {
      const foundation = yield* declarePreviewEnvironmentAccounts(prNumber);
      const own = yield* Stack;
      const declared = yield* declarePreviewDeploymentSecret(
        loose(substitute(foundation)),
        deploymentId,
        phase
      ).pipe(
        Effect.provideService(Alchemy.Stage, secretScope.stage ?? stage),
        Effect.provideService(Stack, {
          ...own,
          name: secretScope.stack ?? own.name,
          stage: secretScope.stackStage ?? own.stage,
        })
      );
      for (const other of more) {
        yield* declarePreviewDeploymentSecret(foundation, other, "frontend");
      }
      return { foundation, declared };
    }).pipe(Effect.provideService(Alchemy.Stage, stage)),
    stack
  );

const phases = ["empty", "services", "frontend"] as const;
const identity = identityOf(1878, syntheticDeploymentId);
const ids = identity.logicalIds;
const readers = ["api", "worker"] as const;

const declaredIds = {
  empty: [ids.secret],
  services: [ids.secret, ids.api, ids.worker],
  frontend: [ids.secret, ids.api, ids.worker, ids.frontend],
};

const secretProps = (
  prNumber: number,
  deploymentId = syntheticDeploymentId
) => ({
  secretId: identityOf(prNumber, deploymentId).secretId,
  replication: { userManaged: { replicas: [{ location: "europe-west1" }] } },
});

const readerProps = (
  prNumber: number,
  reader: "api" | "worker",
  deploymentId = syntheticDeploymentId
) => ({
  kind: "secretmanager.secret",
  name: identityOf(prNumber, deploymentId).name,
  role: "roles/secretmanager.secretAccessor",
  member: `serviceAccount:${scope(prNumber).service_accounts[reader]}`,
});

const frontendProps = (
  prNumber: number,
  deploymentId = syntheticDeploymentId
) => ({
  kind: "secretmanager.secret",
  name: identityOf(prNumber, deploymentId).name,
  role: "roles/secretmanager.secretAccessor",
  member: previewFrontendPrincipal(deploymentId),
});

const outputs = deploymentOutputsFor(1878, syntheticDeploymentId);

describe("per-deployment preview runtime secret", () => {
  for (const phase of phases) {
    test(`the ${phase} phase adds exactly its resources at the top level of the PR's stack`, async () => {
      const { exit, resources } = await declareSecret(
        1878,
        syntheticDeploymentId,
        phase
      );
      expect(exit._tag).toBe("Success");
      expect(Object.keys(resources).sort()).toEqual(
        [...accountIds, ...declaredIds[phase]].sort()
      );
      for (const id of declaredIds[phase]) {
        const entry = resources[id];
        expect(entry?.LogicalId).toBe(id);
        expect(entry?.FQN).toBe(id);
        expect(entry?.Namespace).toBeUndefined();
      }
      expect(resources[ids.secret]?.Type).toBe("GCP.SecretManager.Secret");
      expect(resources[ids.secret]?.Props).toEqual(secretProps(1878));
      if (exit._tag === "Success") {
        const { declared } = exit.value;
        expect(Object.keys(declared).sort()).toEqual(
          ["accessors", "identity", "secret"].sort()
        );
        expect(declared.identity).toEqual(identity);
        expect<unknown>(declared.secret).toBe(resources[ids.secret]);
        const accessors = {
          empty: [],
          services: readers,
          frontend: [...readers, "frontend"],
        } satisfies Record<PreviewDeploymentSecretPhase, ReadonlyArray<string>>;
        expect(Object.keys(declared.accessors).sort()).toEqual(
          [...accessors[phase]].sort()
        );
      }
    });
  }

  test("keeps the declared logical IDs stable", () => {
    expect(ids.secret).toMatch(/^PreviewRecord[0-9a-f]{40}$/);
    expect<string>(ids.api).toBe(
      ids.secret.replace("PreviewRecord", "PreviewRecordApi")
    );
    expect<string>(ids.worker).toBe(
      ids.secret.replace("PreviewRecord", "PreviewRecordWorker")
    );
    expect<string>(ids.frontend).toBe(
      ids.secret.replace("PreviewRecord", "PreviewRecordFrontend")
    );
  });

  for (const phase of phases) {
    test(`never adopts the ${phase} phase, even under an ambient adopt policy`, async () => {
      const stage = scope(1878).environment_id;
      const { exit, resources } = await evaluate(
        Effect.gen(function* () {
          const foundation = yield* declarePreviewEnvironmentAccounts(1878);
          return yield* declarePreviewDeploymentSecret(
            foundation,
            syntheticDeploymentId,
            phase
          );
        }).pipe(adopt(true), Effect.provideService(Alchemy.Stage, stage)),
        ownStack(1878)
      );
      expect(exit._tag).toBe("Success");
      for (const id of declaredIds[phase]) {
        expect(resources[id]?.Adopt).toBe(false);
      }
    });
  }

  test("declares a regional container alone: no version, payload or other secret", async () => {
    for (const phase of phases) {
      const { resources } = await declareSecret(
        1878,
        syntheticDeploymentId,
        phase
      );
      const types = Object.values(resources).map((entry) => entry.Type);
      expect(
        types.filter((type) => type.startsWith("GCP.SecretManager."))
      ).toEqual(["GCP.SecretManager.Secret"]);
      for (const type of types) {
        expect(type).not.toMatch(/Version|Key$|Payload/);
      }
      const props = JSON.stringify(resources[ids.secret]?.Props);
      expect(props).not.toMatch(/payload|data|postgres|signer|https:/i);
      expect(new Set(types)).toEqual(
        new Set(
          phase === "empty"
            ? ["GCP.IAM.ServiceAccount", "GCP.SecretManager.Secret"]
            : [
                "GCP.IAM.ServiceAccount",
                "GCP.SecretManager.Secret",
                "GCP.IAM.Member",
              ]
        )
      );
    }
  });

  test("the services phase grants only the PR's API and worker, on this secret, after it and their accounts", async () => {
    const { resources } = await declareSecret(
      1878,
      syntheticDeploymentId,
      "services"
    );
    const grants = Object.entries(resources).filter(
      ([, entry]) => entry.Type === "GCP.IAM.Member"
    );
    expect(grants.map(([id]) => id).sort()).toEqual(
      [ids.api, ids.worker].sort()
    );
    for (const reader of readers) {
      const props = resources[ids[reader]]?.Props;
      expect(isOutput(props?.name)).toBe(true);
      expect(Object.keys(upstream(props?.name))).toEqual([ids.secret]);
      expect(Object.keys(upstream(props?.member))).toEqual([
        previewAccountLogicalIds[reader],
      ]);
      expect(await resolve(props, outputs)).toEqual(readerProps(1878, reader));
    }
  });

  test("the frontend phase adds exactly the deployment principal, after both readers", async () => {
    const { resources } = await declareSecret(
      1878,
      syntheticDeploymentId,
      "frontend"
    );
    const props = resources[ids.frontend]?.Props;
    expect(resources[ids.frontend]?.Type).toBe("GCP.IAM.Member");
    expect(Object.keys(upstream(props?.name)).sort()).toEqual(
      [ids.secret, ids.api, ids.worker].sort()
    );
    expect(props?.member).toBe(
      `principal://iam.googleapis.com/projects/759037106024/locations/global/workloadIdentityPools/workspace-vercel-deployments/subject/${syntheticDeploymentId}`
    );
    expect(await resolve(props, outputs)).toEqual(frontendProps(1878));
    for (const reader of readers) {
      expect(await resolve(resources[ids[reader]]?.Props, outputs)).toEqual(
        readerProps(1878, reader)
      );
    }
  });

  test("grants nothing on the project or with another role", async () => {
    const { resources } = await declareSecret(
      1878,
      syntheticDeploymentId,
      "frontend"
    );
    for (const [, entry] of Object.entries(resources)) {
      if (entry.Type !== "GCP.IAM.Member") continue;
      expect(entry.Props.kind).toBe("secretmanager.secret");
      expect(entry.Props.role).toBe("roles/secretmanager.secretAccessor");
      expect(Object.keys(entry.Props).sort()).toEqual(
        ["kind", "member", "name", "role"].sort()
      );
    }
  });

  test("rejects a substituted secret, account or reader output before use", async () => {
    const { resources } = await declareSecret(
      1878,
      syntheticDeploymentId,
      "frontend"
    );
    const sibling = deploymentOutputsFor(1879, syntheticDeploymentId);
    const otherDeployment = deploymentOutputsFor(1878, "dpl_Synthetic1879");
    const otherIds = identityOf(1878, "dpl_Synthetic1879").logicalIds;
    const foreignSecrets = [
      { name: identityOf(1879, syntheticDeploymentId).name },
      otherDeployment[otherIds.secret],
      { name: identity.secretId },
      { name: identity.name.replace("759037106024", "759037106025") },
      { name: `projects/another-project/secrets/${identity.secretId}` },
      { name: `${identity.name}-x` },
      { name: identity.version },
      { name: `projects/${scope(1878).environment_id}-database` },
    ];
    for (const id of [ids.api, ids.worker, ids.frontend]) {
      const props = resources[id]?.Props;
      for (const foreign of foreignSecrets) {
        await expect(
          resolve(props, { ...outputs, [ids.secret]: foreign })
        ).rejects.toThrow("Unexpected preview");
      }
    }
    for (const reader of readers) {
      const props = resources[ids[reader]]?.Props;
      const accountId = previewAccountLogicalIds[reader];
      const other = reader === "api" ? "worker" : "api";
      for (const foreign of [
        sibling[accountId],
        outputs[previewAccountLogicalIds[other]],
        {
          email: outputs[accountId]?.email,
          name: `${sibling[accountId]?.name}`,
        },
        { name: `${outputs[accountId]?.name}` },
      ]) {
        await expect(
          resolve(props, { ...outputs, [accountId]: foreign })
        ).rejects.toThrow("Unexpected preview");
      }
    }
    const frontend = resources[ids.frontend]?.Props;
    for (const reader of readers) {
      for (const foreign of [
        sibling[identityOf(1879, syntheticDeploymentId).logicalIds[reader]],
        { ...outputs[ids[reader]], name: identityOf(1878, "dpl_X").name },
        {
          name: identity.name,
          member: previewFrontendPrincipal("dpl_X"),
        },
      ]) {
        await expect(
          resolve(frontend, { ...outputs, [ids[reader]]: foreign })
        ).rejects.toThrow("Unexpected preview");
      }
    }
  });

  test("isolates sibling PRs that share a commit and a deployment ID", async () => {
    const [first, second] = await Promise.all([
      declareSecret(1878, syntheticDeploymentId, "frontend"),
      declareSecret(1879, syntheticDeploymentId, "frontend"),
    ]);
    expect(first.exit._tag).toBe("Success");
    expect(second.exit._tag).toBe("Success");
    const names = async (
      { resources }: typeof first,
      prNumber: number
    ): Promise<ReadonlyArray<unknown>> => [
      resources[ids.secret]?.Props.secretId,
      ...(await resolve(
        readers.flatMap((reader) => [
          resources[ids[reader]]?.Props.name,
          resources[ids[reader]]?.Props.member,
        ]),
        deploymentOutputsFor(prNumber, syntheticDeploymentId)
      )),
      await resolve(
        resources[ids.frontend]?.Props.name,
        deploymentOutputsFor(prNumber, syntheticDeploymentId)
      ),
    ];
    const firstNames = new Set(await names(first, 1878));
    for (const name of await names(second, 1879)) {
      expect(firstNames.has(name)).toBe(false);
    }
    expect(second.resources[ids.secret]?.Props).toEqual(secretProps(1879));
  });

  test("gives several deployments of one PR their own secrets and grants in one stack", async () => {
    const others = ["dpl_Synthetic1879", "dpl_Synthetic1880"];
    const { exit, resources } = await declareSecret(
      1878,
      syntheticDeploymentId,
      "frontend",
      { more: others }
    );
    expect(exit._tag).toBe("Success");
    const all = [syntheticDeploymentId, ...others].map((deploymentId) =>
      identityOf(1878, deploymentId)
    );
    expect(Object.keys(resources).sort()).toEqual(
      [
        ...accountIds,
        ...all.flatMap(({ logicalIds }) => Object.values(logicalIds)),
      ].sort()
    );
    for (const [index, other] of [syntheticDeploymentId, ...others].entries()) {
      const { logicalIds } = all[index] ?? identity;
      const own = deploymentOutputsFor(1878, other);
      expect(resources[logicalIds.secret]?.Props).toEqual(
        secretProps(1878, other)
      );
      expect(await resolve(resources[logicalIds.frontend]?.Props, own)).toEqual(
        frontendProps(1878, other)
      );
    }
    expect(new Set(all.map(({ secretId }) => secretId)).size).toBe(3);
  });

  test("declares nothing outside the PR's own stage or stack", async () => {
    for (const stage of [
      scope(1879).environment_id,
      "preview",
      "sandbox",
      `${scope(1878).environment_id}-x`,
    ]) {
      const { exit, resources } = await declareSecret(
        1878,
        syntheticDeploymentId,
        "frontend",
        { stage }
      );
      expect(exit._tag).toBe("Failure");
      expect(resources).toEqual({});
    }
    for (const secretScope of [
      { stage: scope(1879).environment_id },
      { stage: "sandbox" },
      { stack: "DeskohubWorkspacePreviewRegistry" },
      { stack: "OtherStack" },
      { stackStage: scope(1879).environment_id },
      {
        stage: scope(1879).environment_id,
        stackStage: scope(1879).environment_id,
      },
    ]) {
      const { exit, resources } = await declareSecret(
        1878,
        syntheticDeploymentId,
        "frontend",
        { secretScope }
      );
      expect(exit._tag).toBe("Failure");
      expect(Object.keys(resources).sort()).toEqual([...accountIds].sort());
    }
  });

  test.each([
    ["no deployment", undefined],
    ["a boxed deployment", new String(syntheticDeploymentId)],
    ["a deployment with a newline", `${syntheticDeploymentId}\n`],
    ["another prefix", "DPL_Synthetic1878"],
    ["a wildcard", "*"],
    ["a longer deployment", `dpl_${"a".repeat(65)}`],
  ])(
    "refuses %s after the accounts and before the secret",
    async (_, deploymentId) => {
      const { exit, resources } = await declareSecret(
        1878,
        loose(deploymentId),
        "frontend"
      );
      expect(exit._tag).toBe("Failure");
      expect(Object.keys(resources).sort()).toEqual([...accountIds].sort());
    }
  );

  test.each([
    ["an unknown phase", "deleting"],
    ["a padded phase", "frontend "],
    ["a capitalized phase", "Empty"],
    ["a boxed phase", new String("empty")],
    ["no phase", undefined],
  ])("refuses %s rather than fall back to another phase", async (_, phase) => {
    const { exit, resources } = await declareSecret(
      1878,
      syntheticDeploymentId,
      loose(phase)
    );
    expect(exit._tag).toBe("Failure");
    expect(Object.keys(resources).sort()).toEqual([...accountIds].sort());
  });

  const substitutions: ReadonlyArray<
    readonly [string, (foundation: PreviewAccountFoundation) => unknown]
  > = [
    ["no foundation", () => undefined],
    ["a sibling PR's resources", (f) => ({ ...f, resources: scope(1879) })],
    [
      "resources with an extra name",
      (f) => ({ ...f, resources: { ...f.resources, extra: "x" } }),
    ],
    [
      "resources without a name",
      (f) => {
        const { secret_prefix: _, ...resources } = f.resources;
        return { ...f, resources };
      },
    ],
    [
      "a foreign runtime email",
      (f) => ({
        ...f,
        resources: {
          ...f.resources,
          service_accounts: {
            ...f.resources.service_accounts,
            api: scope(1879).service_accounts.api,
          },
        },
      }),
    ],
    [
      "another region",
      (f) => ({ ...f, resources: { ...f.resources, region: "europe-west3" } }),
    ],
    [
      "a missing account",
      (f) => {
        const { worker: _, ...accounts } = f.accounts;
        return { ...f, accounts };
      },
    ],
    [
      "an extra account",
      (f) => ({ ...f, accounts: { ...f.accounts, extra: f.accounts.api } }),
    ],
    [
      "swapped accounts",
      (f) => ({
        ...f,
        accounts: {
          ...f.accounts,
          api: f.accounts.worker,
          worker: f.accounts.api,
        },
      }),
    ],
    [
      "an account that is no resource",
      (f) => ({ ...f, accounts: { ...f.accounts, api: { email: "x" } } }),
    ],
    [
      "an account under another logical ID",
      (f) => ({
        ...f,
        accounts: {
          ...f.accounts,
          api: {
            ...f.accounts.api,
            LogicalId: "PreviewEnvironmentAccountOther",
          },
        },
      }),
    ],
    [
      "an account of another type",
      (f) => ({
        ...f,
        accounts: {
          ...f.accounts,
          api: { ...f.accounts.api, Type: "GCP.IAM.Member" },
        },
      }),
    ],
    [
      "an account with another ID",
      (f) => ({
        ...f,
        accounts: {
          ...f.accounts,
          worker: {
            ...f.accounts.worker,
            Props: { ...f.accounts.worker.Props, accountId: "wp-other-worker" },
          },
        },
      }),
    ],
  ];
  test.each(substitutions)(
    "refuses %s before declaring anything",
    async (_, substitute) => {
      const { exit, resources } = await declareSecret(
        1878,
        syntheticDeploymentId,
        "frontend",
        { substitute }
      );
      expect(exit._tag).toBe("Failure");
      expect(Object.keys(resources).sort()).toEqual([...accountIds].sort());
    }
  );
});

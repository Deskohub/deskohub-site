import { describe, expect, test } from "bun:test";
import {
  previewAccountLogicalIds,
  previewEnvironmentState,
  previewFrontendPrincipal,
  previewRecordPlan,
  previewRegistryStack,
} from "@deskohub/workspace-cloud-run/preview-environment";
import * as Alchemy from "alchemy";
import { adopt } from "alchemy/AdoptPolicy";
import { isOutput, resolveUpstream } from "alchemy/Output";
import type { ResourceLike } from "alchemy/Resource";
import * as Effect from "effect/Effect";
import { evaluate } from "../stack-evaluation.test-utils";
import {
  declarePreviewDeploymentSecrets,
  type PreviewDeploymentRecord,
  type PreviewDeploymentSecretPhase,
} from "./preview-deployment-secret";
import {
  type DeploymentOutputs,
  deploymentOutputsFor,
  identityOf,
  incomingDeploymentId,
  ownStack,
  syntheticDeploymentId,
} from "./preview-deployment-secret.test-utils";
import { resolve, scope } from "./preview-environment.test-utils";

/** Lets a test pass what a caller outside the type system could. */
const loose = <A>(...args: ReadonlyArray<unknown>): A => Reflect.get(args, "0");

interface DeclareOptions {
  readonly stage?: string;
  readonly stack?: { readonly name: string; readonly stage: string };
  readonly ambientAdopt?: boolean;
}

/** Declares a PR's record stack, in its own stack unless told otherwise. */
const declareRecords = (
  prNumber: number,
  deployments: ReadonlyArray<PreviewDeploymentRecord>,
  {
    stage = scope(prNumber).environment_id,
    stack = ownStack(prNumber, stage),
    ambientAdopt = false,
  }: DeclareOptions = {}
) =>
  evaluate(
    declarePreviewDeploymentSecrets(prNumber, deployments).pipe(
      adopt(ambientAdopt),
      Effect.provideService(Alchemy.Stage, stage)
    ),
    stack
  );

const phases = ["empty", "services", "frontend"] as const;
const readers = ["api", "worker"] as const;
const identity = identityOf(1878, syntheticDeploymentId);
const ids = identity.logicalIds;
const incoming = identityOf(1878, incomingDeploymentId);

const declaredIds = (
  { logicalIds }: typeof identity,
  phase: PreviewDeploymentSecretPhase
) =>
  ({
    empty: [logicalIds.secret],
    services: [logicalIds.secret, logicalIds.api, logicalIds.worker],
    frontend: [
      logicalIds.secret,
      logicalIds.api,
      logicalIds.worker,
      logicalIds.frontend,
    ],
  })[phase];

const single = (phase: PreviewDeploymentSecretPhase) => [
  { deploymentId: syntheticDeploymentId, phase },
];
const handover = (phase: PreviewDeploymentSecretPhase) => [
  { deploymentId: syntheticDeploymentId, phase: "services" as const },
  { deploymentId: incomingDeploymentId, phase },
];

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
const bothOutputs: DeploymentOutputs = {
  ...outputs,
  ...deploymentOutputsFor(1878, incomingDeploymentId),
};

/** Each row's direct upstream rows through its props, as Alchemy plans them. */
const upstreamOf = (resources: Record<string, ResourceLike>) =>
  new Map(
    Object.entries(resources).map(([id, entry]) => [
      id,
      Object.keys(resolveUpstream(entry.Props)).filter((up) => up !== id),
    ])
  );

/** Inverts upstream edges in registration order, as Alchemy persists them. */
const downstreamOf = (resources: Record<string, ResourceLike>) => {
  const downstream = new Map<string, Array<string>>(
    Object.keys(resources).map((id) => [id, []])
  );
  for (const [id, ups] of upstreamOf(resources)) {
    for (const up of ups) downstream.get(up)?.push(id);
  }
  return downstream;
};

const combinations = [
  ...phases.map((phase) => [`a ${phase} record`, single(phase)] as const),
  ...phases.map(
    (phase) =>
      [
        `an outgoing record and an incoming ${phase} record`,
        handover(phase),
      ] as const
  ),
];

describe("preview record stack", () => {
  for (const phase of phases) {
    test(`a ${phase} record adds exactly its resources at the top level of the record stack`, async () => {
      const { exit, resources } = await declareRecords(1878, single(phase));
      expect(exit._tag).toBe("Success");
      expect(Object.keys(resources)).toEqual(declaredIds(identity, phase));
      for (const id of declaredIds(identity, phase)) {
        const entry = resources[id];
        expect(entry?.LogicalId).toBe(id);
        expect(entry?.FQN).toBe(id);
        expect(entry?.Namespace).toBeUndefined();
      }
      expect(resources[ids.secret]?.Type).toBe("GCP.SecretManager.Secret");
      expect(resources[ids.secret]?.Props).toEqual(secretProps(1878));
      if (exit._tag === "Success") {
        const { plan, records } = exit.value;
        expect(plan).toEqual(previewRecordPlan(1878, single(phase)));
        expect(records).toHaveLength(1);
        const [record] = records;
        expect(Object.keys(record ?? {}).sort()).toEqual(
          ["accessors", "identity", "secret"].sort()
        );
        expect(record?.identity).toEqual(identity);
        expect<unknown>(record?.secret).toBe(resources[ids.secret]);
        expect(Object.keys(record?.accessors ?? {})).toEqual([
          ...(plan.records[0]?.readers ?? []),
        ]);
      }
    });
  }

  test.each(phases)(
    "keeps an outgoing services record beside an incoming %s record",
    async (phase) => {
      const { exit, resources } = await declareRecords(1878, handover(phase));
      expect(exit._tag).toBe("Success");
      expect(Object.keys(resources)).toEqual([
        ...declaredIds(identity, "services"),
        ...declaredIds(incoming, phase),
      ]);
      expect(resources[incoming.logicalIds.secret]?.Props).toEqual(
        secretProps(1878, incomingDeploymentId)
      );
      for (const reader of readers) {
        expect(
          await resolve(resources[ids[reader]]?.Props, bothOutputs)
        ).toEqual(readerProps(1878, reader));
      }
      if (phase === "frontend") {
        expect(
          await resolve(
            resources[incoming.logicalIds.frontend]?.Props,
            bothOutputs
          )
        ).toEqual(frontendProps(1878, incomingDeploymentId));
      }
      if (exit._tag === "Success") {
        expect(exit.value.records.map((record) => record.identity)).toEqual([
          identity,
          incoming,
        ]);
        expect(exit.value.plan).toEqual(
          previewRecordPlan(1878, handover(phase))
        );
      }
    }
  );

  test.each(["services", "frontend"] as const)(
    "keeps an outgoing empty record beside an incoming %s record",
    async (phase) => {
      const deployments = [
        { deploymentId: syntheticDeploymentId, phase: "empty" as const },
        { deploymentId: incomingDeploymentId, phase },
      ];
      const { exit, resources } = await declareRecords(1878, deployments);
      expect(exit._tag).toBe("Success");
      expect(Object.keys(resources)).toEqual([
        ...declaredIds(identity, "empty"),
        ...declaredIds(incoming, phase),
      ]);
      expect(resources[ids.secret]?.Props).toEqual(secretProps(1878));
      for (const reader of readers) {
        expect(
          await resolve(
            resources[incoming.logicalIds[reader]]?.Props,
            bothOutputs
          )
        ).toEqual(readerProps(1878, reader, incomingDeploymentId));
      }
      if (exit._tag === "Success") {
        expect(exit.value.plan).toEqual(previewRecordPlan(1878, deployments));
        expect(exit.value.records[0]?.accessors).toEqual({});
      }
    }
  );

  test("declares nothing for an empty plan", async () => {
    const { exit, resources } = await declareRecords(1878, []);
    expect(exit._tag).toBe("Success");
    expect(resources).toEqual({});
    if (exit._tag === "Success") {
      expect(exit.value.records).toEqual([]);
    }
  });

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

  test.each(combinations)(
    "never adopts %s, even under an ambient adopt policy",
    async (_, deployments) => {
      const { exit, resources } = await declareRecords(1878, deployments, {
        ambientAdopt: true,
      });
      expect(exit._tag).toBe("Success");
      expect(Object.keys(resources).length).toBeGreaterThan(0);
      for (const entry of Object.values(resources)) {
        expect(entry.Adopt).toBe(false);
      }
    }
  );

  test.each(combinations)(
    "declares %s as regional containers and their grants alone: no version, payload or account",
    async (_, deployments) => {
      const { resources } = await declareRecords(1878, deployments);
      const types = Object.values(resources).map((entry) => entry.Type);
      expect(new Set(types)).toEqual(
        new Set(
          types.length === deployments.length
            ? ["GCP.SecretManager.Secret"]
            : ["GCP.SecretManager.Secret", "GCP.IAM.Member"]
        )
      );
      expect(
        types.filter((type) => type === "GCP.SecretManager.Secret")
      ).toHaveLength(deployments.length);
      for (const entry of Object.values(resources)) {
        if (entry.Type !== "GCP.SecretManager.Secret") continue;
        const props = JSON.stringify(entry.Props);
        expect(props).not.toMatch(/payload|data|postgres|signer|https:/i);
      }
    }
  );

  test.each(combinations)(
    "reads no account output in %s",
    async (_, deployments) => {
      const { resources } = await declareRecords(1878, deployments);
      const accountIds = new Set<string>(
        Object.values(previewAccountLogicalIds)
      );
      for (const [id, ups] of upstreamOf(resources)) {
        expect(ups.every((up) => up in resources)).toBe(true);
        expect(ups.some((up) => accountIds.has(up))).toBe(false);
        expect(accountIds.has(id)).toBe(false);
      }
      for (const [id, entry] of Object.entries(resources)) {
        if (entry.Type !== "GCP.IAM.Member") continue;
        // Every member is a literal: an account or the deployment principal.
        expect(isOutput(entry.Props.member)).toBe(false);
        expect(entry.Props.member).toBeTypeOf("string");
        // Resolves from the records' own outputs alone.
        expect(await resolve(entry.Props, bothOutputs)).toMatchObject({
          role: "roles/secretmanager.secretAccessor",
        });
        expect(id).toStartWith("PreviewRecord");
      }
    }
  );

  test.each(combinations)(
    "records exactly the planned direct edges for %s, none across deployments",
    async (_, deployments) => {
      const { exit, resources } = await declareRecords(1878, deployments);
      expect(exit._tag).toBe("Success");
      const plan = previewRecordPlan(1878, deployments);
      expect(Object.keys(resources)).toEqual([...plan.logicalIds]);
      const planned = Object.assign(
        {},
        ...plan.records.map(({ dependents }) => dependents)
      );
      expect(Object.fromEntries(downstreamOf(resources))).toEqual(planned);
      for (const record of plan.records) {
        const own = new Set(Object.keys(record.dependents));
        for (const id of own) {
          for (const up of upstreamOf(resources).get(id) ?? []) {
            expect(own.has(up)).toBe(true);
          }
        }
      }
    }
  );

  test("the services phase grants only the PR's API and worker, on this secret, after it", async () => {
    const { resources } = await declareRecords(1878, single("services"));
    const grants = Object.entries(resources).filter(
      ([, entry]) => entry.Type === "GCP.IAM.Member"
    );
    expect(grants.map(([id]) => id)).toEqual([ids.api, ids.worker]);
    for (const reader of readers) {
      const props = resources[ids[reader]]?.Props;
      expect(isOutput(props?.name)).toBe(true);
      expect(Object.keys(resolveUpstream(props))).toEqual([ids.secret]);
      expect(props?.member).toBe(
        `serviceAccount:${scope(1878).service_accounts[reader]}`
      );
      expect(await resolve(props, outputs)).toEqual(readerProps(1878, reader));
    }
  });

  test("the frontend phase adds exactly the deployment principal, after both readers", async () => {
    const { resources } = await declareRecords(1878, single("frontend"));
    const props = resources[ids.frontend]?.Props;
    expect(resources[ids.frontend]?.Type).toBe("GCP.IAM.Member");
    expect(Object.keys(resolveUpstream(props))).toEqual([
      ids.secret,
      ids.api,
      ids.worker,
    ]);
    expect(props?.member).toBe(
      `principal://iam.googleapis.com/projects/759037106024/locations/global/workloadIdentityPools/workspace-vercel-deployments/subject/${syntheticDeploymentId}`
    );
    expect(await resolve(props, outputs)).toEqual(frontendProps(1878));
  });

  test("grants nothing on the project or with another role", async () => {
    const { resources } = await declareRecords(1878, handover("frontend"));
    for (const entry of Object.values(resources)) {
      if (entry.Type !== "GCP.IAM.Member") continue;
      expect(entry.Props.kind).toBe("secretmanager.secret");
      expect(entry.Props.role).toBe("roles/secretmanager.secretAccessor");
      expect(Object.keys(entry.Props).sort()).toEqual(
        ["kind", "member", "name", "role"].sort()
      );
    }
  });

  test("rejects a substituted secret or reader output before use", async () => {
    const { resources } = await declareRecords(1878, handover("frontend"));
    const sibling = deploymentOutputsFor(1879, syntheticDeploymentId);
    const foreignSecrets = [
      { name: identityOf(1879, syntheticDeploymentId).name },
      { name: incoming.name },
      { name: identity.secretId },
      { name: identity.name.replace("759037106024", "759037106025") },
      { name: `projects/another-project/secrets/${identity.secretId}` },
      { name: `${identity.name}-x` },
      { name: identity.version },
      { name: `projects/${scope(1878).environment_id}-database` },
    ];
    for (const id of [ids.api, ids.worker]) {
      for (const foreign of foreignSecrets) {
        await expect(
          resolve(resources[id]?.Props, {
            ...bothOutputs,
            [ids.secret]: foreign,
          })
        ).rejects.toThrow("Unexpected preview");
      }
    }
    // The incoming frontend grant accepts only its own secret and readers.
    const frontend = resources[incoming.logicalIds.frontend]?.Props;
    const own = incoming.logicalIds;
    for (const foreign of [
      { name: identity.name },
      ...foreignSecrets.slice(2),
    ]) {
      await expect(
        resolve(frontend, { ...bothOutputs, [own.secret]: foreign })
      ).rejects.toThrow("Unexpected preview");
    }
    for (const reader of readers) {
      const other = reader === "api" ? "worker" : "api";
      const real = {
        name: incoming.name,
        role: "roles/secretmanager.secretAccessor",
        member: `serviceAccount:${scope(1878).service_accounts[reader]}`,
      };
      expect(bothOutputs[own[reader]]).toEqual(real);
      for (const foreign of [
        outputs[ids[reader]],
        sibling[identityOf(1879, syntheticDeploymentId).logicalIds[reader]],
        { ...real, name: identityOf(1878, "dpl_X").name },
        {
          ...real,
          member: `serviceAccount:${scope(1878).service_accounts[other]}`,
        },
        { ...real, member: previewFrontendPrincipal(incomingDeploymentId) },
        { ...real, role: "roles/secretmanager.admin" },
        { ...real, role: "roles/owner" },
        { name: real.name, member: real.member },
      ]) {
        await expect(
          resolve(frontend, { ...bothOutputs, [own[reader]]: foreign })
        ).rejects.toThrow("Unexpected preview");
      }
    }
  });

  test("isolates sibling PRs that share a commit and a deployment ID", async () => {
    const [first, second] = await Promise.all([
      declareRecords(1878, single("frontend")),
      declareRecords(1879, single("frontend")),
    ]);
    expect(first.exit._tag).toBe("Success");
    expect(second.exit._tag).toBe("Success");
    const names = async (
      { resources }: typeof first,
      prNumber: number
    ): Promise<ReadonlyArray<unknown>> => {
      const own = deploymentOutputsFor(prNumber, syntheticDeploymentId);
      return [
        resources[ids.secret]?.Props.secretId,
        ...(await resolve(
          readers.flatMap((reader) => [
            resources[ids[reader]]?.Props.name,
            resources[ids[reader]]?.Props.member,
          ]),
          own
        )),
        await resolve(resources[ids.frontend]?.Props.name, own),
      ];
    };
    const firstNames = new Set(await names(first, 1878));
    for (const name of await names(second, 1879)) {
      expect(firstNames.has(name)).toBe(false);
    }
    expect(second.resources[ids.secret]?.Props).toEqual(secretProps(1879));
  });

  test("declares nothing outside the PR's own stage or record stack", async () => {
    const own = scope(1878).environment_id;
    const sibling = scope(1879).environment_id;
    for (const options of [
      { stage: sibling },
      { stage: "preview" },
      { stage: "sandbox" },
      { stage: `${own}-x` },
      { stack: { name: previewEnvironmentState.stack, stage: own } },
      { stack: { name: previewRegistryStack, stage: own } },
      { stack: { name: "OtherStack", stage: own } },
      { stack: { name: `${ownStack(1878).name} `, stage: own } },
      { stack: ownStack(1878, sibling) },
      { stage: sibling, stack: ownStack(1878, own) },
      { stage: sibling, stack: ownStack(1878, sibling) },
    ]) {
      const { exit, resources } = await declareRecords(
        1878,
        handover("frontend"),
        options
      );
      expect(exit._tag).toBe("Failure");
      expect(resources).toEqual({});
    }
  });

  test.each([
    ["a boxed PR number", new Number(1878), single("frontend")],
    ["a sibling repository's PR number", 0, single("frontend")],
    [
      "a deployment with a newline",
      1878,
      [{ deploymentId: `${syntheticDeploymentId}\n`, phase: "empty" }],
    ],
    [
      "an unknown phase",
      1878,
      [{ deploymentId: syntheticDeploymentId, phase: "deleting" }],
    ],
    [
      "an extra field",
      1878,
      [{ deploymentId: syntheticDeploymentId, phase: "empty", role: "owner" }],
    ],
    [
      "an outgoing frontend record",
      1878,
      [
        { deploymentId: syntheticDeploymentId, phase: "frontend" },
        { deploymentId: incomingDeploymentId, phase: "frontend" },
      ],
    ],
    [
      "two empty records",
      1878,
      [
        { deploymentId: syntheticDeploymentId, phase: "empty" },
        { deploymentId: incomingDeploymentId, phase: "empty" },
      ],
    ],
    [
      "a third record",
      1878,
      [
        ...handover("frontend"),
        { deploymentId: "dpl_Synthetic1880", phase: "empty" },
      ],
    ],
    [
      "a repeated deployment",
      1878,
      [
        { deploymentId: syntheticDeploymentId, phase: "services" },
        { deploymentId: syntheticDeploymentId, phase: "frontend" },
      ],
    ],
    [
      "a record alone",
      1878,
      { deploymentId: syntheticDeploymentId, phase: "empty" },
    ],
  ])(
    "refuses %s before declaring anything",
    async (_, prNumber, deployments) => {
      const { exit, resources } = await evaluate(
        declarePreviewDeploymentSecrets(
          loose(prNumber),
          loose(deployments)
        ).pipe(
          Effect.provideService(Alchemy.Stage, scope(1878).environment_id)
        ),
        ownStack(1878)
      );
      expect(exit._tag).toBe("Failure");
      expect(resources).toEqual({});
    }
  );
});

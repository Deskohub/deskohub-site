import { describe, expect, test } from "bun:test";
import {
  desiredPreviewEnvironment,
  previewDatabaseSecretLogicalIds,
  previewFrontendGrantLogicalId,
  previewFrontendPrincipal,
  previewServiceLogicalIds,
} from "@deskohub/workspace-cloud-run/preview-environment";
import * as Alchemy from "alchemy";
import * as Effect from "effect/Effect";
import { evaluate } from "../stack-evaluation.test-utils";
import {
  previewAction as action,
  resolve,
  scope,
  serviceOutputsFor,
} from "./preview-environment.test-utils";
import { declarePreviewEnvironmentDatabase } from "./preview-environment-database";
import { declarePreviewEnvironmentServices } from "./preview-environment-services";
import {
  registerInitialPreviewServices,
  registerPreviewProvision,
} from "./preview-provision";

const { observePreviewRollout } = await action("rollout-plan");
const { previousRollout } = await action("previous-rollout");
const { exactApprovalRow } = await action("approval-record");
const {
  absent,
  branchFor,
  deploymentFor,
  digest,
  input,
  inventoryOf,
  liveRequest,
  observation,
  sha,
} = await action("rollout-plan.test-utils");

// Synthetic controller-shaped inputs. Nothing reaches a provider.
const head = sha("a");
const earlier = sha("c");
const writer = "b".repeat(64);
const neonProjectId = "test-sandbox";

const approvalFor = (pr: number) =>
  exactApprovalRow({
    repository_id: "1015951989",
    pr_number: String(pr),
    head_sha: head,
    head_ref: `feat/pr-${pr}`,
    vercel_deployment_id: deploymentFor(pr),
    neon_project_id: neonProjectId,
    neon_branch_id: branchFor(pr),
  });

const databaseFor = (pr: number) => ({
  secretId: `${scope(pr).environment_id}-database`,
  version: "4",
  endpoint: writer,
  neonProjectId,
  neonBranchId: branchFor(pr),
});

type Observation = ReturnType<typeof observation>;

const plan = async (pr: number, observed: Observation) => {
  const result = await observePreviewRollout(
    input(pr, head, inventoryOf(observed))
  );
  expect(result.state).toBe("planned");
  return result;
};

const allAbsent = (entries: Observation["services"]) =>
  Object.fromEntries(Object.keys(entries).map((key) => [key, absent]));

const emptyObservation = (pr: number) => {
  const observed = observation(pr, head);
  return {
    ...observed,
    services: allAbsent(observed.services),
    queues: allAbsent(observed.queues),
  };
};

// Every service still serves the earlier head; the frontend and image are at
// the new one, as `previousRollout` expects of an in-place update.
const updateObservation = (pr: number) => {
  const observed = observation(pr, head);
  const before = observation(pr, earlier);
  for (const role of Object.keys(observed.services)) {
    Object.assign(before.services[role].value, {
      deployment_id: "dpl_earlier",
      image_digest: digest("e"),
    });
    observed.services[role] = before.services[role];
  }
  return observed;
};

const prepareCreate = async (pr: number, observed = emptyObservation(pr)) => {
  const { rollout, writerEndpoint } = await plan(pr, observed);
  return {
    state: "prepared",
    action: "create",
    approval: approvalFor(pr),
    rollout,
    writerEndpoint,
  };
};

const prepareUpdate = async (pr: number) => {
  const planned = await plan(pr, updateObservation(pr));
  const prior = previousRollout({
    desired: desiredPreviewEnvironment(liveRequest(pr, head)),
    ...planned,
  });
  expect(prior?.servingDatabase).toEqual({ version: "4", endpoint: writer });
  return {
    state: "prepared",
    action: "update",
    approval: approvalFor(pr),
    rollout: planned.rollout,
    writerEndpoint: planned.writerEndpoint,
    servingDatabase: prior.servingDatabase,
  };
};

// Every candidate crosses the boundary as JSON, as it does from the
// JavaScript controller.
const register = <Candidate, Pin>(candidate: Candidate, database?: Pin) =>
  registerPreviewProvision(
    JSON.parse(JSON.stringify(candidate)),
    database && JSON.parse(JSON.stringify(database))
  );

const ownStack = (pr: number) => {
  const { stack, stage } = scope(pr).state;
  return { stage, stack: { name: stack, stage } };
};

const registered = async <Candidate, Pin>(
  prepared: Candidate,
  database?: Pin,
  pr = 1878
) => {
  const result = await register(prepared, database);
  if (!result) throw new Error("Expected a registration");
  const resolved = await Promise.all(
    Object.entries(result.resources).map(async ([id, entry]) => ({
      id,
      type: entry.Type,
      props: await resolve(entry.Props, serviceOutputsFor(pr)),
    }))
  );
  return { ...result, resolved };
};

type Resolved = Awaited<ReturnType<typeof registered>>["resolved"];

const grants = (resolved: Resolved) =>
  resolved
    .filter(({ type }) => type === "GCP.IAM.Member")
    .map(({ props }) => `${props.kind} ${props.role}`);

describe("first rollout registration", () => {
  test("registers the draining foundation and no service, version or publisher", async () => {
    const result = await registered(await prepareCreate(1878));
    expect(result.action).toBe("create");
    const { stage, stack } = ownStack(1878);
    const foundation = await evaluate(
      declarePreviewEnvironmentDatabase({
        prNumber: 1878,
        mode: "draining",
      }).pipe(Effect.provideService(Alchemy.Stage, stage)),
      stack
    );
    expect(foundation.exit._tag).toBe("Success");
    expect(Object.keys(result.resources).sort()).toEqual(
      Object.keys(foundation.resources).sort()
    );
    expect(new Set(result.resolved.map(({ type }) => type))).toEqual(
      new Set([
        "GCP.IAM.ServiceAccount",
        "GCP.CloudTasks.Queue",
        "GCP.IAM.Member",
        "GCP.SecretManager.Secret",
      ])
    );
    for (const id of Object.values(previewServiceLogicalIds)) {
      expect(result.resources[id]).toBeUndefined();
    }
    const secret = result.resolved.find(
      ({ id }) => id === previewDatabaseSecretLogicalIds.secret
    );
    expect(Object.keys(secret?.props ?? {}).sort()).toEqual([
      "replication",
      "secretId",
    ]);
    // Only invocation and database access grants: no enqueuer, no service
    // invoker and no frontend principal while the stage stays empty.
    expect(grants(result.resolved).sort()).toEqual(
      [
        "iam.serviceAccount roles/iam.serviceAccountTokenCreator",
        "iam.serviceAccount roles/iam.serviceAccountUser",
        "iam.serviceAccount roles/iam.serviceAccountUser",
        "secretmanager.secret roles/secretmanager.secretAccessor",
        "secretmanager.secret roles/secretmanager.secretAccessor",
      ].sort()
    );
  });

  test("refuses anything other than creating the whole environment", async () => {
    const prepared = await prepareCreate(1878);
    const observed = emptyObservation(1878);
    const partial = await prepareCreate(1878, {
      ...observed,
      services: {
        ...observed.services,
        api: observation(1878, head).services.api,
      },
    });
    expect(partial.rollout.services).toHaveLength(2);
    const queuesExist = await prepareCreate(1878, {
      ...observed,
      queues: observation(1878, head).queues,
    });
    expect(queuesExist.rollout.queues).toEqual([]);
    const update = await prepareUpdate(1878);
    const { servingDatabase: _, ...updateWithoutPin } = update;

    for (const candidate of [
      partial,
      queuesExist,
      { ...updateWithoutPin, action: "create" },
      { ...prepared, action: "update" },
      { ...prepared, state: "planned" },
      { ...prepared, servingDatabase: update.servingDatabase },
      { ...prepared, extra: true },
      { ...prepared, rollout: { ...prepared.rollout, action: "reuse" } },
      {
        ...prepared,
        rollout: {
          ...prepared.rollout,
          queues: prepared.rollout.queues.toReversed(),
        },
      },
      { ...prepared, writerEndpoint: "B".repeat(64) },
    ]) {
      expect(await register(candidate)).toBeUndefined();
    }
    // The verified stage is empty: there is no database pin to supply.
    expect(await register(prepared, databaseFor(1878))).toBeUndefined();
    expect(await register(prepared, {})).toBeUndefined();
    expect(await register(prepared)).toBeDefined();
  });
});

describe("update rollout registration", () => {
  test("registers the complete publishing stack at the new image and pin", async () => {
    const prepared = await prepareUpdate(1878);
    const database = databaseFor(1878);
    const result = await registered(prepared, database);
    expect(result.action).toBe("update");
    const { stage, stack } = ownStack(1878);
    const reference = await evaluate(
      declarePreviewEnvironmentServices(
        { approval: prepared.approval, rollout: prepared.rollout, database },
        "publishing"
      ).pipe(Effect.provideService(Alchemy.Stage, stage)),
      stack
    );
    expect(reference.exit._tag).toBe("Success");
    expect(Object.keys(result.resources).sort()).toEqual(
      Object.keys(reference.resources).sort()
    );

    const desired = desiredPreviewEnvironment(liveRequest(1878, head));
    expect(prepared.rollout.image).toMatch(/@sha256:[0-9a-f]{64}$/);
    for (const [role, id] of Object.entries(previewServiceLogicalIds)) {
      const service = result.resolved.find((entry) => entry.id === id);
      expect(service?.type).toBe("GCP.Run.Service");
      expect(service?.props).toMatchObject({
        template: {
          revision: `${desired.resources.services[role]}-${desired.version.revision_tag}`,
          containers: [
            {
              image: prepared.rollout.image,
              env: expect.arrayContaining([
                {
                  name: "DATABASE_URL",
                  valueSource: {
                    secretKeyRef: { secret: database.secretId, version: "4" },
                  },
                },
              ]),
            },
          ],
        },
      });
    }
    const roles = grants(result.resolved);
    expect(roles).toContain("cloudtasks.queue roles/cloudtasks.enqueuer");
    expect(
      roles.filter((role) => role === "run.service roles/run.invoker")
    ).toHaveLength(Object.keys(previewServiceLogicalIds).length);
    expect(
      result.resolved.find(({ id }) => id === previewFrontendGrantLogicalId)
        ?.props
    ).toMatchObject({
      role: "roles/iam.workloadIdentityUser",
      member: previewFrontendPrincipal(deploymentFor(1878)),
    });
    for (const { type } of result.resolved) {
      expect(type).not.toBe("GCP.SecretManager.SecretVersion");
      expect(type).not.toBe("GCP.IAM.ServiceAccountKey");
    }
  });

  test("refuses a mismatched change set, action, identity or database pin", async () => {
    const prepared = await prepareUpdate(1878);
    const database = databaseFor(1878);
    const withQueue = updateObservation(1878);
    const [topic = ""] = Object.keys(withQueue.queues);
    withQueue.queues[topic] = absent;
    const queued = await plan(1878, withQueue);
    expect(queued.rollout.queues).toHaveLength(1);
    const create = await prepareCreate(1878);
    const { rollout, approval } = prepared;
    const services = rollout.services;

    for (const candidate of [
      { ...prepared, rollout: queued.rollout },
      {
        ...create,
        action: "update",
        servingDatabase: prepared.servingDatabase,
      },
      { ...prepared, action: "create" },
      { ...prepared, rollout: { ...rollout, services: services.slice(1) } },
      {
        ...prepared,
        rollout: { ...rollout, services: services.toReversed() },
      },
      {
        ...prepared,
        rollout: {
          ...rollout,
          services: [{ ...services[0], name: "wp-other-api" }].concat(
            services.slice(1)
          ),
        },
      },
      {
        ...prepared,
        rollout: {
          ...rollout,
          services: services.map((entry: (typeof services)[number]) => ({
            ...entry,
            owned: true,
          })),
        },
      },
      { ...prepared, rollout: { ...rollout, image: `${rollout.image}0` } },
      { ...prepared, rollout: { ...rollout, image_digest: digest("f") } },
      { ...prepared, rollout: { ...rollout, head_sha: earlier } },
      { ...prepared, rollout: { ...rollout, deployment_id: "dpl_earlier" } },
      { ...prepared, approval: { ...approval, head_sha: earlier } },
      { ...prepared, approval: { ...approval, extra: "x" } },
      { ...prepared, writerEndpoint: "d".repeat(64) },
      { ...prepared, servingDatabase: { version: "5", endpoint: writer } },
      {
        ...prepared,
        servingDatabase: { version: "4", endpoint: "d".repeat(64) },
      },
      { ...prepared, servingDatabase: undefined },
    ]) {
      expect(await register(candidate, database)).toBeUndefined();
    }

    for (const pin of [
      undefined,
      { ...database, version: "5" },
      { ...database, version: "04" },
      { ...database, endpoint: "d".repeat(64) },
      { ...database, neonProjectId: "other-sandbox" },
      { ...database, neonBranchId: branchFor(1879) },
      { ...database, secretId: `${scope(1878).environment_id}-other` },
      { ...database, payload: "postgresql://synthetic" },
    ]) {
      expect(await register(prepared, pin)).toBeUndefined();
    }
    expect(await register(prepared, database)).toBeDefined();
  });
});

describe("isolation between PRs", () => {
  test("refuses any binding swapped in from a sibling PR", async () => {
    const own = await prepareUpdate(1878);
    const sibling = await prepareUpdate(1879);
    const ownCreate = await prepareCreate(1878);
    const siblingCreate = await prepareCreate(1879);
    for (const [candidate, database] of [
      [{ ...own, approval: sibling.approval }, databaseFor(1878)],
      [{ ...own, rollout: sibling.rollout }, databaseFor(1878)],
      [own, databaseFor(1879)],
      [{ ...sibling, approval: own.approval }, databaseFor(1879)],
      [{ ...ownCreate, approval: siblingCreate.approval }, undefined],
      [{ ...ownCreate, rollout: siblingCreate.rollout }, undefined],
      [
        {
          ...ownCreate,
          rollout: {
            ...ownCreate.rollout,
            queues: siblingCreate.rollout.queues,
          },
        },
        undefined,
      ],
    ] as const) {
      expect(await register(candidate, database)).toBeUndefined();
    }
  });

  test("binds each registration to its own PR's stack, stage and names", async () => {
    const [own, sibling] = await Promise.all([
      prepareCreate(1878).then((prepared) => registered(prepared)),
      prepareUpdate(1879).then((prepared) =>
        registered(prepared, databaseFor(1879), 1879)
      ),
    ]);
    // Every call registers into a fresh stack.
    const again = await registered(await prepareCreate(1878));
    expect(again.resources).not.toBe(own.resources);
    expect(Object.keys(again.resources)).toEqual(Object.keys(own.resources));

    for (const [pr, other, { resources, resolved }] of [
      [1878, 1879, own],
      [1879, 1878, sibling],
    ] as const) {
      for (const entry of Object.values(resources)) {
        expect(entry.Namespace).toBeUndefined();
        expect(entry.FQN).toBe(entry.LogicalId);
      }
      const text = JSON.stringify(resolved);
      expect(text).toContain(scope(pr).environment_id);
      expect(text).not.toContain(scope(other).environment_id);
    }
  });
});

describe("initial service registration", () => {
  // The first secret version, at the writer the first rollout rediscovered.
  const initialPin = (pr: number, writerEndpoint: string) => ({
    ...databaseFor(pr),
    version: "1",
    endpoint: writerEndpoint,
  });

  const asJson = <Value>(value: Value) =>
    value === undefined ? value : JSON.parse(JSON.stringify(value));

  const registerInitial = <Candidate, Pin>(candidate: Candidate, pin: Pin) =>
    registerInitialPreviewServices(asJson(candidate), asJson(pin));

  const resolvedOf = async (
    resources: Record<string, { Type: string; Props: unknown }>,
    pr: number
  ) =>
    Promise.all(
      Object.entries(resources).map(async ([id, entry]) => ({
        id,
        type: entry.Type,
        props: await resolve(entry.Props, serviceOutputsFor(pr)),
      }))
    );

  test("registers the PR's own draining services at the image and first secret version", async () => {
    const prepared = await prepareCreate(1878);
    const database = initialPin(1878, prepared.writerEndpoint);
    const resources = await registerInitial(prepared, database);
    if (!resources) throw new Error("Expected a registration");

    const { stage, stack } = ownStack(1878);
    const reference = await evaluate(
      declarePreviewEnvironmentServices(
        { approval: prepared.approval, rollout: prepared.rollout, database },
        "draining"
      ).pipe(Effect.provideService(Alchemy.Stage, stage)),
      stack
    );
    expect(reference.exit._tag).toBe("Success");
    const resolved = await resolvedOf(resources, 1878);
    expect(resolved).toEqual(await resolvedOf(reference.resources, 1878));

    const desired = desiredPreviewEnvironment(liveRequest(1878, head));
    for (const [role, id] of Object.entries(previewServiceLogicalIds)) {
      const service = resolved.find((entry) => entry.id === id);
      expect(service?.type).toBe("GCP.Run.Service");
      expect(service?.props).toMatchObject({
        serviceId: desired.resources.services[role],
        template: {
          containers: [
            {
              image: prepared.rollout.image,
              env: expect.arrayContaining([
                {
                  name: "DATABASE_URL",
                  valueSource: {
                    secretKeyRef: { secret: database.secretId, version: "1" },
                  },
                },
              ]),
            },
          ],
        },
      });
    }
    // Draining: invocation and database access remain, nothing can enqueue.
    const roles = grants(resolved);
    expect(roles).not.toContain("cloudtasks.queue roles/cloudtasks.enqueuer");
    expect(
      roles.filter((role) => role === "run.service roles/run.invoker")
    ).toHaveLength(Object.keys(previewServiceLogicalIds).length);
    expect(
      resolved.find(({ id }) => id === previewFrontendGrantLogicalId)?.props
    ).toMatchObject({
      role: "roles/iam.workloadIdentityUser",
      member: previewFrontendPrincipal(deploymentFor(1878)),
    });
    for (const entry of Object.values(resources)) {
      expect(entry.Adopt).toBe(false);
      expect(entry.Type).not.toBe("GCP.SecretManager.SecretVersion");
      expect(entry.Type).not.toBe("GCP.IAM.ServiceAccountKey");
    }
    const secret = resolved.find(
      ({ id }) => id === previewDatabaseSecretLogicalIds.secret
    );
    expect(Object.keys(secret?.props ?? {}).sort()).toEqual([
      "replication",
      "secretId",
    ]);
    expect(JSON.stringify(resolved)).not.toContain("postgres");
  });

  test("registers independent PRs at the same head and image into their own stacks", async () => {
    // Both PRs build the same head into the same digest, each in its own
    // repository.
    const { image_digest } = (await prepareCreate(1878)).rollout;
    const [own, sibling] = await Promise.all(
      [1878, 1879].map(async (pr) => {
        const created = await prepareCreate(pr);
        const { image_repository } = scope(pr);
        const prepared = {
          ...created,
          rollout: {
            ...created.rollout,
            image_digest,
            image: `${image_repository}@${image_digest}`,
          },
        };
        const resources = await registerInitial(
          prepared,
          initialPin(pr, prepared.writerEndpoint)
        );
        if (!resources) throw new Error("Expected a registration");
        return {
          prepared,
          resources,
          resolved: await resolvedOf(resources, pr),
        };
      })
    );
    expect(own?.prepared.rollout.image_digest).toBe(
      sibling?.prepared.rollout.image_digest
    );
    // Neither may run the other's repository image.
    for (const [entry, other] of [
      [own, sibling],
      [sibling, own],
    ] as const) {
      const prepared = entry?.prepared;
      if (!prepared) throw new Error("Expected a preparation");
      expect(
        await registerInitial(
          {
            ...prepared,
            rollout: {
              ...prepared.rollout,
              image: other?.prepared.rollout.image,
            },
          },
          initialPin(
            Number(prepared.approval.pr_number),
            prepared.writerEndpoint
          )
        )
      ).toBeUndefined();
    }
    expect(own?.prepared.rollout.head_sha).toBe(
      sibling?.prepared.rollout.head_sha
    );
    expect(Object.keys(own?.resources ?? {})).toEqual(
      Object.keys(sibling?.resources ?? {})
    );
    for (const [pr, other, entry] of [
      [1878, 1879, own],
      [1879, 1878, sibling],
    ] as const) {
      for (const resource of Object.values(entry?.resources ?? {})) {
        expect(resource.FQN).toBe(resource.LogicalId);
      }
      const text = JSON.stringify(entry?.resolved);
      expect(text).toContain(scope(pr).environment_id);
      expect(text).not.toContain(scope(other).environment_id);
    }
  });

  test("refuses anything but a complete first rollout", async () => {
    const prepared = await prepareCreate(1878);
    const database = initialPin(1878, prepared.writerEndpoint);
    const observed = emptyObservation(1878);
    const partial = await prepareCreate(1878, {
      ...observed,
      services: {
        ...observed.services,
        api: observation(1878, head).services.api,
      },
    });
    const queuesExist = await prepareCreate(1878, {
      ...observed,
      queues: observation(1878, head).queues,
    });
    const update = await prepareUpdate(1878);
    const { servingDatabase: _, ...updateWithoutPin } = update;
    const { rollout, approval } = prepared;

    for (const candidate of [
      partial,
      queuesExist,
      update,
      { ...updateWithoutPin, action: "create" },
      { ...prepared, action: "update", servingDatabase: database },
      { ...prepared, state: "planned" },
      { ...prepared, servingDatabase: update.servingDatabase },
      { ...prepared, extra: true },
      { ...prepared, approval: { ...approval, extra: "x" } },
      { ...prepared, rollout: { ...rollout, extra: "x" } },
      { ...prepared, rollout: { ...rollout, action: "reuse" } },
      {
        ...prepared,
        rollout: { ...rollout, queues: rollout.queues.toReversed() },
      },
      {
        ...prepared,
        rollout: { ...rollout, services: rollout.services.slice(1) },
      },
      // A stale or foreign rollout.
      { ...prepared, rollout: { ...rollout, head_sha: earlier } },
      { ...prepared, rollout: { ...rollout, deployment_id: "dpl_earlier" } },
      { ...prepared, rollout: { ...rollout, image_digest: digest("f") } },
      { ...prepared, rollout: { ...rollout, image: `${rollout.image}0` } },
      { ...prepared, approval: { ...approval, head_sha: earlier } },
      { ...prepared, writerEndpoint: "d".repeat(64) },
      { ...prepared, writerEndpoint: "B".repeat(64) },
      undefined,
      null,
    ]) {
      expect(await registerInitial(candidate, database)).toBeUndefined();
    }
    expect(await registerInitial(prepared, database)).toBeDefined();
  });

  test("refuses a malformed, stale or foreign database pin", async () => {
    const prepared = await prepareCreate(1878);
    const database = initialPin(1878, prepared.writerEndpoint);
    const { version: _, ...withoutVersion } = database;

    for (const pin of [
      undefined,
      null,
      {},
      withoutVersion,
      { ...database, version: "4" },
      { ...database, version: "2" },
      { ...database, version: "01" },
      { ...database, version: "0" },
      { ...database, version: 1 },
      { ...database, endpoint: "d".repeat(64) },
      { ...database, endpoint: "B".repeat(64) },
      { ...database, neonProjectId: "other-sandbox" },
      { ...database, neonBranchId: branchFor(1879) },
      { ...database, secretId: `${scope(1878).environment_id}-other` },
      initialPin(1879, prepared.writerEndpoint),
      { ...database, payload: "postgresql://synthetic" },
      { ...database, extra: true },
    ]) {
      expect(await registerInitial(prepared, pin)).toBeUndefined();
    }
    expect(await registerInitial(prepared, database)).toBeDefined();
  });
});

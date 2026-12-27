import { describe, expect, test } from "bun:test";
import {
  previewAccountLogicalIds as accounts,
  previewQueueInvokerGrantLogicalIds as invocation,
  previewDatabaseSecretLogicalIds,
  previewDeliveryStep,
  previewDeliverySteps,
  previewServiceInvokerLogicalIds,
  previewServiceLogicalIds,
  previewSettingsSecretLogicalIds,
} from "@deskohub/workspace-cloud-run/preview-environment";
import * as Alchemy from "alchemy";
import { adopt } from "alchemy/AdoptPolicy";
import type { StackSpec } from "alchemy/Stack";
import { Stack } from "alchemy/Stack";
import * as Effect from "effect/Effect";
import { evaluate } from "../stack-evaluation.test-utils";
import { declareAfterPreviewDeliveryStep } from "./preview-delivery-declaration";
import {
  resolve,
  scope,
  serviceOutputsFor,
} from "./preview-environment.test-utils";
import { declareAfterPreviewDrain } from "./preview-environment-services";
import {
  lostEdges,
  planGraph,
  registerPreview,
} from "./preview-environment-services.test-utils";
import type { PreviewServiceBindings } from "./preview-environment-target";
import { initialServiceBindings } from "./preview-initial-services.test-utils";

const pr = 1878;
const accessors = previewDatabaseSecretLogicalIds.accessors;
const secret = previewDatabaseSecretLogicalIds.secret;
const settingsAccessors = previewSettingsSecretLogicalIds.accessors;
const settingsSecret = previewSettingsSecretLogicalIds.secret;

type Spec = Omit<StackSpec, "output">;

/** Registers a declaration into the given stack object of `stage`'s PR. */
const registerInto = async (
  declaration: ReturnType<typeof declareAfterPreviewDeliveryStep>,
  stack: Spec
) => {
  const { exit } = await evaluate(
    declaration.pipe(
      Effect.provideService(Alchemy.Stage, stack.stage),
      Effect.provideService(Stack, stack)
    ),
    { name: stack.name, stage: stack.stage }
  );
  return exit;
};

// Calls the declaration with values its types rule out.
const declareUnchecked = (
  ...args: ReadonlyArray<unknown>
): ReturnType<typeof declareAfterPreviewDeliveryStep> =>
  Reflect.apply(declareAfterPreviewDeliveryStep, undefined, args);

const emptyStack = (prNumber = pr): Spec => {
  const { stack: name, stage } = scope(prNumber).state;
  return { name, stage, resources: {}, bindings: {}, actions: {} };
};

const afterStep = (
  stepId: string,
  bindings: PreviewServiceBindings = initialServiceBindings(pr),
  prNumber = pr
) =>
  registerPreview(declareAfterPreviewDeliveryStep(bindings, stepId), prNumber);

const drained = (prNumber = pr) =>
  registerPreview(
    declareAfterPreviewDrain(initialServiceBindings(prNumber), []),
    prNumber
  );

const ids = (resources: Spec["resources"]) => Object.keys(resources).toSorted();

const resolvedRows = async (resources: Spec["resources"], prNumber = pr) =>
  Object.fromEntries(
    await Promise.all(
      Object.entries(resources).map(
        async ([id, row]) =>
          [
            id,
            {
              FQN: row.FQN,
              LogicalId: row.LogicalId,
              Type: row.Type,
              Adopt: row.Adopt,
              Props: await resolve(row.Props, serviceOutputsFor(prNumber)),
            },
          ] as const
      )
    )
  );

describe("previewDeliverySteps", () => {
  test("names each step, its kind, target and rows in retirement order", () => {
    expect(previewDeliverySteps).toEqual([
      {
        id: "tasks-worker-invoker",
        kind: "grant",
        target: "tasks-worker",
        rows: [
          {
            logicalId: previewServiceInvokerLogicalIds["tasks-worker"],
            parents: [
              previewServiceLogicalIds["tasks-worker"],
              accounts["tasks-invoker"],
            ],
          },
        ],
      },
      {
        id: "scheduler-worker-invoker",
        kind: "grant",
        target: "scheduler-worker",
        rows: [
          {
            logicalId: previewServiceInvokerLogicalIds["scheduler-worker"],
            parents: [
              previewServiceLogicalIds["scheduler-worker"],
              accounts["scheduler-invoker"],
            ],
          },
        ],
      },
      {
        id: "tasks-worker-service",
        kind: "service",
        target: "tasks-worker",
        rows: [
          {
            logicalId: previewServiceLogicalIds["tasks-worker"],
            parents: [
              accounts.worker,
              accessors.worker,
              settingsAccessors.worker,
            ],
          },
        ],
      },
      {
        id: "scheduler-worker-service",
        kind: "service",
        target: "scheduler-worker",
        rows: [
          {
            logicalId: previewServiceLogicalIds["scheduler-worker"],
            parents: [accounts.worker, accessors.worker],
          },
        ],
      },
      {
        id: "api-service",
        kind: "service",
        target: "api",
        rows: [
          {
            logicalId: previewServiceLogicalIds.api,
            parents: [accounts.api, accessors.api, settingsAccessors.api],
          },
        ],
      },
      {
        id: "database-access",
        kind: "grant",
        target: "database",
        rows: [
          { logicalId: accessors.api, parents: [secret, accounts.api] },
          { logicalId: accessors.worker, parents: [secret, accounts.worker] },
        ],
      },
      {
        id: "database-secret",
        kind: "secret",
        target: "database",
        rows: [{ logicalId: secret, parents: [] }],
      },
      {
        id: "settings-access",
        kind: "grant",
        target: "settings",
        rows: [
          {
            logicalId: settingsAccessors.api,
            parents: [settingsSecret, accounts.api],
          },
          {
            logicalId: settingsAccessors.worker,
            parents: [settingsSecret, accounts.worker],
          },
        ],
      },
      {
        id: "settings-secret",
        kind: "secret",
        target: "settings",
        rows: [{ logicalId: settingsSecret, parents: [] }],
      },
      {
        id: "tasks-invocation",
        kind: "grant",
        target: "tasks-invoker",
        rows: [
          {
            logicalId: invocation.tokenCreator,
            parents: [accounts["tasks-invoker"]],
          },
          {
            logicalId: invocation.actAs.api,
            parents: [accounts["tasks-invoker"], accounts.api],
          },
          {
            logicalId: invocation.actAs.worker,
            parents: [accounts["tasks-invoker"], accounts.worker],
          },
        ],
      },
      ...(
        [
          "api",
          "worker",
          "tasks-invoker",
          "scheduler-invoker",
          "frontend-invoker",
        ] as const
      ).map((role) => ({
        id: `${role}-account`,
        kind: "account" as const,
        target: role,
        rows: [{ logicalId: accounts[role], parents: [] }],
      })),
    ]);
  });

  test("is deeply frozen", () => {
    expect(Object.isFrozen(previewDeliverySteps)).toBe(true);
    for (const step of previewDeliverySteps) {
      expect(Object.isFrozen(step)).toBe(true);
      expect(Object.isFrozen(step.rows)).toBe(true);
      for (const row of step.rows) {
        expect(Object.isFrozen(row)).toBe(true);
        expect(Object.isFrozen(row.parents)).toBe(true);
      }
    }
  });

  test("covers the drained stack, with every row's direct upstreams", async () => {
    const { exit, resources, bindings } = await drained();
    expect(exit._tag).toBe("Success");
    const rows = previewDeliverySteps.flatMap((step) => step.rows);
    expect(rows).toHaveLength(19);
    expect(rows.map(({ logicalId }) => logicalId).toSorted()).toEqual(
      ids(resources)
    );
    const { upstream } = planGraph({ resources, bindings });
    for (const { logicalId, parents } of rows) {
      expect(upstream.get(logicalId)).toEqual(parents.toSorted());
    }
  });
});

describe("previewDeliveryStep", () => {
  test("returns the canonical step for its exact ID", () => {
    for (const step of previewDeliverySteps) {
      expect(previewDeliveryStep(step.id)).toBe(step);
    }
  });

  test("never coerces, trims or reaches the prototype", () => {
    let coerced = false;
    const spy = {
      [Symbol.toPrimitive]: () => {
        coerced = true;
        return "api-service";
      },
      toString: () => {
        coerced = true;
        return "api-service";
      },
    };
    for (const id of [
      spy,
      new String("api-service"),
      ["api-service"],
      " api-service",
      "API-SERVICE",
      "api-service\0",
      "",
      "__proto__",
      "constructor",
      "toString",
      0,
      undefined,
      null,
    ]) {
      expect(previewDeliveryStep(id)).toBeUndefined();
    }
    expect(coerced).toBe(false);
  });
});

describe("declareAfterPreviewDeliveryStep", () => {
  test("keeps exactly each step's survivors, unchanged, and drops only the removed rows' edges", async () => {
    const before = await drained();
    let previous = planGraph(before);
    let previousRows = await resolvedRows(before.resources);
    let remaining = ids(before.resources);
    for (const step of previewDeliverySteps) {
      const after = await afterStep(step.id);
      expect(after.exit._tag).toBe("Success");
      if (after.exit._tag === "Success")
        expect(after.exit.value).toBeUndefined();

      const removed = step.rows.map(({ logicalId }) => logicalId);
      for (const id of removed) expect(previous.downstream.get(id)).toEqual([]);
      remaining = remaining.filter((id) => !removed.includes(id));
      expect(ids(after.resources)).toEqual(remaining);

      const graph = planGraph(after);
      for (const id of remaining) {
        expect(graph.upstream.get(id)).toEqual(previous.upstream.get(id));
      }
      const lost = new Map<string, Array<string>>();
      for (const { logicalId, parents } of step.rows) {
        for (const parent of parents) {
          lost.set(parent, [...(lost.get(parent) ?? []), logicalId].toSorted());
        }
      }
      expect(lostEdges(previous.downstream, graph.downstream)).toEqual(
        Object.fromEntries(lost)
      );
      expect(lostEdges(previous.upstream, graph.upstream)).toEqual(
        Object.fromEntries(
          step.rows.flatMap(({ logicalId, parents }) =>
            parents.length ? [[logicalId, parents.toSorted()]] : []
          )
        )
      );
      const rows = await resolvedRows(after.resources);
      expect(rows).toEqual(
        Object.fromEntries(
          Object.entries(previousRows).filter(([id]) => remaining.includes(id))
        )
      );
      for (const row of Object.values(rows)) {
        expect(row.FQN).toBe(row.LogicalId);
        expect(row.Adopt).toBe(false);
      }
      previous = graph;
      previousRows = rows;
    }
    expect(remaining).toEqual([]);
  });

  test("keeps the service secret accessors until the services are gone, then retires database before settings", async () => {
    const afterTasks = await afterStep("tasks-worker-service");
    expect(
      planGraph(afterTasks).downstream.get(settingsAccessors.worker)
    ).toEqual([]);
    expect(planGraph(afterTasks).downstream.get(accessors.worker)).toEqual([
      previewServiceLogicalIds["scheduler-worker"],
    ]);
    const beforeApi = await afterStep("scheduler-worker-service");
    expect(planGraph(beforeApi).downstream.get(accessors.api)).toEqual([
      previewServiceLogicalIds.api,
    ]);
    expect(planGraph(beforeApi).downstream.get(settingsAccessors.api)).toEqual([
      previewServiceLogicalIds.api,
    ]);
    const { resources, bindings } = await afterStep("api-service");
    expect(ids(resources)).toContain(accessors.api);
    expect(ids(resources)).toContain(settingsAccessors.api);
    expect(
      planGraph({ resources, bindings }).downstream.get(accessors.api)
    ).toEqual([]);
    expect(
      planGraph({ resources, bindings }).downstream.get(settingsAccessors.api)
    ).toEqual([]);
    const afterDatabaseSecret = await afterStep("database-secret");
    expect(ids(afterDatabaseSecret.resources)).not.toContain(secret);
    expect(ids(afterDatabaseSecret.resources)).toContain(settingsAccessors.api);
    expect(ids(afterDatabaseSecret.resources)).toContain(
      settingsAccessors.worker
    );
    expect(ids(afterDatabaseSecret.resources)).toContain(settingsSecret);
    const afterSettingsAccess = await afterStep("settings-access");
    expect(ids(afterSettingsAccess.resources)).not.toContain(
      settingsAccessors.api
    );
    expect(ids(afterSettingsAccess.resources)).not.toContain(
      settingsAccessors.worker
    );
    expect(ids(afterSettingsAccess.resources)).toContain(settingsSecret);
    expect(
      planGraph(afterSettingsAccess).downstream.get(settingsSecret)
    ).toEqual([]);
    const afterSettingsSecret = await afterStep("settings-secret");
    expect(ids(afterSettingsSecret.resources)).not.toContain(settingsSecret);
  });

  test("never adopts under an ambient adopt policy", async () => {
    const { resources } = await registerPreview(
      declareAfterPreviewDeliveryStep(
        initialServiceBindings(pr),
        "tasks-worker-invoker"
      ).pipe(adopt(true)),
      pr
    );
    for (const row of Object.values(resources)) expect(row.Adopt).toBe(false);
  });

  test("refuses a stack that already holds anything, leaving it intact", async () => {
    const row = (await drained()).resources[accounts.api];
    if (!row) throw new Error("Missing drained row");
    const cases: Array<[string, (stack: Spec) => void]> = [
      [
        "resource",
        (stack) => {
          stack.resources[accounts.api] = row;
        },
      ],
      [
        "binding",
        (stack) => {
          stack.bindings[accounts.api] = [];
        },
      ],
      [
        "action",
        (stack) => {
          Reflect.set(stack.actions, "Probe", {});
        },
      ],
      [
        "output",
        (stack) => {
          Object.assign(stack, { output: {} });
        },
      ],
    ];
    for (const [, seed] of cases) {
      const stack = emptyStack();
      seed(stack);
      const snapshot = {
        resources: { ...stack.resources },
        bindings: { ...stack.bindings },
        actions: { ...stack.actions },
        keys: Reflect.ownKeys(stack),
      };
      const exit = await registerInto(
        declareAfterPreviewDeliveryStep(
          initialServiceBindings(pr),
          "api-service"
        ),
        stack
      );
      expect(exit._tag).toBe("Failure");
      expect(stack.resources).toEqual(snapshot.resources);
      expect(stack.bindings).toEqual(snapshot.bindings);
      expect(stack.actions).toEqual(snapshot.actions);
      expect(Reflect.ownKeys(stack)).toEqual(snapshot.keys);
    }
  });

  test("changes nothing for an unknown step, without coercing it", async () => {
    let coerced = false;
    const spy = {
      [Symbol.toPrimitive]: () => {
        coerced = true;
        return "api-service";
      },
    };
    for (const id of [
      spy,
      new String("api-service"),
      "API-SERVICE",
      "api-service ",
      "",
      "__proto__",
      "constructor",
      "drain",
      undefined,
    ]) {
      const { exit, resources, bindings } = await registerPreview(
        declareUnchecked(initialServiceBindings(pr), id),
        pr
      );
      expect(exit._tag).toBe("Failure");
      expect(resources).toEqual({});
      expect(bindings).toEqual({});
    }
    expect(coerced).toBe(false);
  });

  test("changes nothing for a database version other than 1 or malformed bindings", async () => {
    const valid = initialServiceBindings(pr);
    const invalid: Array<unknown> = [
      initialServiceBindings(pr, "2"),
      initialServiceBindings(pr, "10"),
      { ...valid, database: { ...valid.database, version: 1 } },
      { ...valid, database: undefined },
      { ...valid, rollout: { ...valid.rollout, head_sha: "b".repeat(40) } },
      { ...valid, approval: { ...valid.approval, pr_number: "1879" } },
      undefined,
      {},
    ];
    for (const bindings of invalid) {
      const after = await registerPreview(
        declareUnchecked(bindings, "api-service"),
        pr
      );
      expect(after.exit._tag).toBe("Failure");
      expect(after.resources).toEqual({});
      expect(after.bindings).toEqual({});
    }
  });

  test("registers the database version it checked, reading it once", async () => {
    const valid = initialServiceBindings(pr);
    let reads = 0;
    const database = { ...valid.database };
    Object.defineProperty(database, "version", {
      enumerable: true,
      get: () => (reads++ === 0 ? "1" : "4"),
    });
    const { exit, resources } = await registerPreview(
      declareAfterPreviewDeliveryStep(
        { ...valid, database },
        "tasks-worker-invoker"
      ),
      pr
    );
    expect(exit._tag).toBe("Success");
    expect(reads).toBe(1);
    const rows = await resolvedRows(resources);
    const worker = rows[previewServiceLogicalIds["tasks-worker"]];
    expect(JSON.stringify(worker?.Props)).toContain('"version":"1"');
    expect(JSON.stringify(worker?.Props)).not.toContain('"version":"4"');
  });

  test("refuses a sibling PR's bindings or stage", async () => {
    const sibling = await afterStep(
      "api-service",
      initialServiceBindings(1879),
      pr
    );
    expect(sibling.exit._tag).toBe("Failure");
    expect(sibling.resources).toEqual({});

    const otherStage = emptyStack(1879);
    const exit = await registerInto(
      declareAfterPreviewDeliveryStep(
        initialServiceBindings(pr),
        "api-service"
      ),
      otherStage
    );
    expect(exit._tag).toBe("Failure");
    expect(otherStage.resources).toEqual({});

    const renamed = { ...emptyStack(), name: "DeskohubWorkspaceTest" };
    expect(
      (
        await registerInto(
          declareAfterPreviewDeliveryStep(
            initialServiceBindings(pr),
            "api-service"
          ),
          renamed
        )
      )._tag
    ).toBe("Failure");
    expect(renamed.resources).toEqual({});
  });

  test("keeps independent PRs at the same head apart", async () => {
    const own = await afterStep(
      "database-access",
      initialServiceBindings(pr),
      pr
    );
    const other = await afterStep(
      "database-access",
      initialServiceBindings(1879),
      1879
    );
    expect(ids(own.resources)).toEqual(ids(other.resources));
    const ownRows = JSON.stringify(await resolvedRows(own.resources, pr));
    const otherRows = JSON.stringify(await resolvedRows(other.resources, 1879));
    expect(ownRows).toContain(scope(pr).environment_id);
    expect(ownRows).not.toContain(scope(1879).environment_id);
    expect(otherRows).toContain(scope(1879).environment_id);
    expect(otherRows).not.toContain(`${scope(pr).environment_id}-`);
    for (const id of ids(own.resources)) {
      expect(own.resources[id]).not.toBe(other.resources[id]);
    }
  });

  test("leaves the drained declaration without a hidden mode", async () => {
    await afterStep("frontend-invoker-account");
    const { exit, resources } = await drained();
    expect(exit._tag).toBe("Success");
    expect(ids(resources)).toHaveLength(19);
    expect(declareAfterPreviewDrain.length).toBe(2);
  });
});

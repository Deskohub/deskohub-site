import { expect, test } from "bun:test";
import {
  previewFrontendGrantLogicalId,
  previewServiceInvokerLogicalIds,
  previewServiceLogicalIds,
} from "@deskohub/workspace-cloud-run/preview-environment";
import { adopt } from "alchemy/AdoptPolicy";
import {
  serviceOutputsFor as outputs,
  resolve,
} from "./preview-environment.test-utils";
import type { PreviewClosingAdmission } from "./preview-environment-services";
import {
  declareClosingPreviewServices,
  declarePreviewEnvironmentServices,
  declarePreviewServiceChange,
} from "./preview-environment-services";
import {
  planGraph,
  registerPreview,
} from "./preview-environment-services.test-utils";
import type { PreviewServiceBindings } from "./preview-environment-target";
import type {
  PreviewServiceChange,
  PreviewServiceChangeStep,
} from "./preview-service-change";
import {
  digestOf,
  headBindings,
  headChange,
  nextHead,
  previousHead,
} from "./preview-service-change.test-utils";

const steps: ReadonlyArray<
  readonly [PreviewServiceChangeStep, ReadonlyArray<string>]
> = [
  ["tasks-worker", ["tasks-worker"]],
  ["scheduler-worker", ["tasks-worker", "scheduler-worker"]],
  ["api", ["tasks-worker", "scheduler-worker", "api"]],
];

type Registration = Awaited<ReturnType<typeof registerPreview>>;

/** Every registered resource with its props resolved against the PR's outputs. */
const resolvedOf = async ({ resources }: Registration, pr: number) =>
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

const closedDraining = (input: PreviewServiceBindings, pr: number) =>
  registerPreview(
    declareClosingPreviewServices(input, "draining", "api-closed"),
    pr
  );

const change = (request: PreviewServiceChange, pr: number) =>
  registerPreview(declarePreviewServiceChange(request), pr);

// Callers without types may pass anything.
const untypedChange = (...args: ReadonlyArray<unknown>) =>
  registerPreview(
    Reflect.apply(declarePreviewServiceChange, undefined, args),
    1878
  );

// What each step must declare: the previous head's closed draining stack,
// with each moved service's row taken from the next head's.
const expectedStep = async (
  { previous, next }: ReturnType<typeof headChange>,
  pr: number,
  moved: ReadonlyArray<string>
) => {
  const before = await resolvedOf(await closedDraining(previous, pr), pr);
  const after = await resolvedOf(await closedDraining(next, pr), pr);
  const movedIds: ReadonlyArray<string> = Object.entries(
    previewServiceLogicalIds
  ).flatMap(([role, id]) => (moved.includes(role) ? [id] : []));
  return Object.fromEntries(
    Object.entries(before).map(([id, row]) => [
      id,
      movedIds.includes(id) ? after[id] : row,
    ])
  );
};

test("each step moves exactly its services, in order, and keeps every other declaration of the closed draining stack", async () => {
  const pair = headChange(1878);
  const previousStack = await closedDraining(pair.previous, 1878);
  const nextStack = await closedDraining(pair.next, 1878);
  const before = await resolvedOf(previousStack, 1878);
  const after = await resolvedOf(nextStack, 1878);
  expect(Object.keys(before)).toHaveLength(21);
  expect(before[previewFrontendGrantLogicalId]).toBeUndefined();
  expect(before[previewServiceInvokerLogicalIds.api]).toBeUndefined();
  // Only the services differ between the two heads' closed stacks.
  expect(
    Object.keys(before)
      .filter((id) => !Bun.deepEquals(before[id], after[id], true))
      .toSorted()
  ).toEqual(Object.values(previewServiceLogicalIds).toSorted());
  const graph = planGraph(previousStack);
  for (const [through, moved] of steps) {
    const step = await change({ ...pair, through }, 1878);
    expect(step.exit._tag).toBe("Success");
    if (step.exit._tag === "Success") expect(step.exit.value).toBeUndefined();
    expect(step.bindings).toEqual({});
    expect(Object.keys(step.resources).toSorted()).toEqual(
      Object.keys(previousStack.resources).toSorted()
    );
    const resolved = await resolvedOf(step, 1878);
    expect(resolved).toEqual(await expectedStep(pair, 1878, moved));
    for (const [role, id] of Object.entries(previewServiceLogicalIds)) {
      expect(resolved[id]).toEqual(
        moved.includes(role) ? after[id] : before[id]
      );
    }
    expect(planGraph(step)).toEqual(graph);
  }
  // After the last step, the next head's closed draining stack exactly.
  const last = await change({ ...pair, through: "api" }, 1878);
  expect(await resolvedOf(last, 1878)).toEqual(after);
  expect(planGraph(last)).toEqual(planGraph(nextStack));
});

test("a step never adopts, even under an ambient adopt policy", async () => {
  const pair = headChange(1878);
  for (const [through] of steps) {
    const { exit, resources } = await registerPreview(
      declarePreviewServiceChange({ ...pair, through }).pipe(adopt(true)),
      1878
    );
    expect(exit._tag).toBe("Success");
    expect(Object.keys(resources)).toHaveLength(21);
    for (const entry of Object.values(resources))
      expect(entry.Adopt).toBe(false);
  }
});

test("only the head, its deployment, its build and its image may change", async () => {
  const pair = headChange(1878);
  // A rebuild of an unchanged image is a valid head change.
  for (const next of [
    headBindings(1878, {
      ...nextHead,
      deploymentId: "dpl_next1878",
      imageDigest: previousHead.imageDigest,
    }),
    headBindings(1878, {
      ...nextHead,
      deploymentId: "dpl_next1878",
      buildGeneration: previousHead.buildGeneration,
    }),
  ]) {
    const step = await untypedChange({ ...pair, next, through: "api" });
    expect(step.exit._tag).toBe("Success");
  }
  // Excess fields outside the bindings are never read.
  const extended = await untypedChange({
    previous: { ...pair.previous, extra: "ignored" },
    next: { ...pair.next, rollout: { ...pair.next.rollout, services: [] } },
    through: "tasks-worker",
  });
  expect(extended.exit._tag).toBe("Success");
});

const sameSha16 = `${"b".repeat(16)}${"c".repeat(24)}`;
const sibling = headChange(1879);
const withPart = (
  input: PreviewServiceBindings,
  part: keyof PreviewServiceBindings,
  fields: Readonly<Partial<Record<string, string>>>
) => ({ ...input, [part]: { ...input[part], ...fields } });

test("invalid heads, pins or requests refuse before any declaration", async () => {
  const pair = headChange(1878);
  const { previous, next } = pair;
  const invalidPairs: ReadonlyArray<{ previous: unknown; next: unknown }> = [
    // The same head, or the same deployment.
    { previous, next: previous },
    {
      previous,
      next: headBindings(1878, {
        ...nextHead,
        deploymentId: previous.approval.vercel_deployment_id,
      }),
    },
    // A distinct commit with the same revision tag.
    {
      previous: headBindings(1878, {
        ...previousHead,
        sha: `${"b".repeat(16)}${"d".repeat(24)}`,
        deploymentId: "dpl_previous1878",
      }),
      next: headBindings(1878, {
        ...nextHead,
        sha: sameSha16,
        deploymentId: "dpl_next1878",
      }),
    },
    // Another PR, at either end.
    { previous, next: sibling.next },
    { previous: sibling.previous, next },
    // Not the initial database version, at either or both ends.
    ...[
      [{ version: "2" }, {}],
      [{}, { version: "2" }],
      [{ version: "4" }, { version: "4" }],
    ].map(([a, b]) => ({
      previous: withPart(previous, "database", a ?? {}),
      next: withPart(next, "database", b ?? {}),
    })),
    // Any other change of the database pin.
    ...[
      { endpoint: "f".repeat(64) },
      { neonBranchId: "br-other" },
      { neonProjectId: "other" },
    ].map((fields) => ({ previous, next: withPart(next, "database", fields) })),
    // Any other change of the approval or rollout.
    ...[
      { head_ref: "feat/other" },
      { neon_branch_id: "br-other" },
      { neon_project_id: "other" },
    ].map((fields) => ({ previous, next: withPart(next, "approval", fields) })),
    ...[
      { deployment_id: "dpl_other" },
      { image_digest: digestOf("e") },
      { image: "other:latest" },
      { state: "refused" },
      { action: "reuse" },
      { build_generation: "0" },
    ].map((fields) => ({ previous, next: withPart(next, "rollout", fields) })),
    // Missing or malformed ends.
    { previous, next: undefined },
    { previous: null, next },
    { previous: "previous", next },
    { previous: [previous], next },
  ];
  const invalid: Array<unknown> = [
    ...invalidPairs.map((pair) => ({ ...pair, through: "api" })),
    ...[
      undefined,
      null,
      "",
      "API",
      "api ",
      "frontend",
      "worker",
      "__proto__",
      "toString",
      "constructor",
      0,
      2,
      {},
      ["api"],
      ["tasks-worker", "api"],
    ].map((through) => ({ previous, next, through })),
    // No selector, map, key or role beside the three fields.
    { ...pair, through: "tasks-worker", roles: ["api"] },
    { ...pair, through: "tasks-worker", moved: ["api"] },
    { ...pair, through: "tasks-worker", admission: "frontend-withdrawn" },
    { ...pair, through: "tasks-worker", mode: "publishing" },
    { ...pair },
    { previous, through: "api" },
    // A role only on the prototype is never read.
    Object.assign(Object.create({ through: "api" }), pair),
    // Values that cannot be copied as data.
    { ...pair, through: "api", select: () => "api" },
    { ...pair, through: Symbol("api") },
    undefined,
    null,
    "api",
    [pair.previous, pair.next, "api"],
  ];
  for (const request of invalid) {
    const { exit, resources } = await untypedChange(request);
    expect(exit._tag).toBe("Failure");
    expect(resources).toEqual({});
  }
});

test("the request is read once, as a copy", async () => {
  const pair = headChange(1878);
  const reads = { previous: 0, next: 0, through: 0 };
  const through: Array<PreviewServiceChangeStep> = [
    "tasks-worker",
    "api",
    "api",
  ];
  const request = {
    get previous() {
      reads.previous += 1;
      return pair.previous;
    },
    get next() {
      reads.next += 1;
      return pair.next;
    },
    get through() {
      reads.through += 1;
      return through[reads.through - 1];
    },
  };
  const step = await untypedChange(request);
  expect(step.exit._tag).toBe("Success");
  expect(reads).toEqual({ previous: 1, next: 1, through: 1 });
  expect(await resolvedOf(step, 1878)).toEqual(
    await expectedStep(pair, 1878, ["tasks-worker"])
  );
});

test("simultaneous same-head sibling PRs change heads independently", async () => {
  const first = headChange(1878);
  const second = headChange(1879);
  expect(first.previous.approval.head_sha).toBe(
    second.previous.approval.head_sha
  );
  expect(first.next.approval.head_sha).toBe(second.next.approval.head_sha);
  const [a, b, c] = await Promise.all([
    change({ ...first, through: "tasks-worker" }, 1878),
    change({ ...second, through: "api" }, 1879),
    registerPreview(
      declarePreviewEnvironmentServices(second.previous, "publishing"),
      1879
    ),
  ]);
  expect(a.exit._tag).toBe("Success");
  expect(b.exit._tag).toBe("Success");
  expect(c.exit._tag).toBe("Success");
  expect(await resolvedOf(a, 1878)).toEqual(
    await expectedStep(first, 1878, ["tasks-worker"])
  );
  expect(await resolvedOf(b, 1879)).toEqual(
    await resolvedOf(await closedDraining(second.next, 1879), 1879)
  );
  expect(await resolvedOf(c, 1879)).toEqual(
    await resolvedOf(
      await registerPreview(
        declarePreviewEnvironmentServices(second.previous, "publishing"),
        1879
      ),
      1879
    )
  );
  // Each PR's services name only its own environment.
  const own = await resolve(
    a.resources[previewServiceLogicalIds.api]?.Props,
    outputs(1878)
  );
  const other = await resolve(
    b.resources[previewServiceLogicalIds.api]?.Props,
    outputs(1879)
  );
  expect(own.serviceId).not.toBe(other.serviceId);
});

test("the open and closing declarations are unchanged and ignore an untyped change argument", async () => {
  const { previous, next } = headChange(1878);
  const extras: ReadonlyArray<unknown> = [
    next,
    "api",
    { previous, next, through: "api" },
    ["tasks-worker"],
  ];
  for (const mode of ["publishing", "draining"] as const) {
    const open = await resolvedOf(
      await registerPreview(
        declarePreviewEnvironmentServices(previous, mode),
        1878
      ),
      1878
    );
    expect(Object.keys(open)).toContain(previewFrontendGrantLogicalId);
    for (const extra of extras) {
      const untyped = await registerPreview(
        Reflect.apply(declarePreviewEnvironmentServices, undefined, [
          previous,
          mode,
          extra,
        ]),
        1878
      );
      expect(await resolvedOf(untyped, 1878)).toEqual(open);
    }
    for (const admission of [
      "frontend-withdrawn",
      "api-closed",
    ] satisfies ReadonlyArray<PreviewClosingAdmission>) {
      const closing = await resolvedOf(
        await registerPreview(
          declareClosingPreviewServices(previous, mode, admission),
          1878
        ),
        1878
      );
      for (const extra of extras) {
        const untyped = await registerPreview(
          Reflect.apply(declareClosingPreviewServices, undefined, [
            previous,
            mode,
            admission,
            extra,
          ]),
          1878
        );
        expect(await resolvedOf(untyped, 1878)).toEqual(closing);
      }
    }
  }
});

import * as Alchemy from "alchemy";
import * as Output from "alchemy/Output";
import { Stack, type StackSpec } from "alchemy/Stack";
import * as Effect from "effect/Effect";
import type * as Layer from "effect/Layer";
import { evaluate } from "../stack-evaluation.test-utils";
import type { unboundProviders } from "../stack-registration";
import { scope } from "./preview-environment.test-utils";

/**
 * Registers a PR's declaration like `evaluate`, but keeps the stack's
 * bindings too, so the dependency graph includes binding edges.
 */
export const registerPreview = async <A, E>(
  declaration: Effect.Effect<
    A,
    E,
    Stack | Alchemy.Stage | Layer.Success<typeof unboundProviders>
  >,
  pr: number
) => {
  const { stack: name, stage } = scope(pr).state;
  const resources: StackSpec["resources"] = {};
  const bindings: StackSpec["bindings"] = {};
  const { exit } = await evaluate(
    declaration.pipe(
      Effect.provideService(Alchemy.Stage, stage),
      Effect.provideService(Stack, {
        name,
        stage,
        resources,
        bindings,
        actions: {},
      })
    ),
    { name, stage }
  );
  return { exit, resources, bindings };
};

type Edges = ReadonlyMap<string, ReadonlyArray<string>>;

/**
 * The upstream and downstream edges beta.87's Plan derives for a desired
 * stack: each resource's prop and binding references by FQN, and their
 * inversion. No resource here forms a binding cycle, so every edge counts.
 */
export const planGraph = ({
  resources,
  bindings,
}: Pick<StackSpec, "resources" | "bindings">) => {
  const upstream = new Map<string, Array<string>>();
  const downstream = new Map<string, Array<string>>();
  for (const resource of Object.values(resources)) {
    downstream.set(resource.FQN, []);
    upstream.set(resource.FQN, [
      ...new Set([
        ...Object.keys(Output.upstreamAny(resource.Props)),
        ...Object.keys(Output.upstreamAny(bindings[resource.FQN] ?? [])),
      ]),
    ]);
  }
  for (const [down, ups] of upstream) {
    for (const up of ups) {
      if (up !== down) downstream.get(up)?.push(down);
    }
  }
  const sorted = (edges: Map<string, Array<string>>): Edges =>
    new Map([...edges].map(([id, list]) => [id, list.toSorted()]));
  return { upstream: sorted(upstream), downstream: sorted(downstream) };
};

/** The edges each node lost from `before` to `after`, omitting no-ops. */
export const lostEdges = (before: Edges, after: Edges) =>
  Object.fromEntries(
    [...before].flatMap(([id, edges]) => {
      const kept = after.get(id);
      const lost = edges.filter((edge) => !kept?.includes(edge));
      return lost.length ? [[id, lost]] : [];
    })
  );

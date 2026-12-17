// Alchemy calls delete once for a leaf after persisting its deletion
// marker. Match the plan and the callback to the same declaration. Only
// a verified external deletion AND an independent absence read allow the
// state store to forget the marker. No retry on an uncertain answer.
import { isDeepStrictEqual } from "node:util";
import type * as Plan from "alchemy/Plan";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import type { PreviewGrantRetirementChecks } from "./preview-grant-retirement-state";

interface Contract {
  readonly id: string;
  readonly type: string;
  readonly props: Plan.Delete["state"]["props"];
  readonly attributes: (value: Plan.Delete["state"]["attr"]) => boolean;
}
interface DeleteCall {
  readonly id: string;
  readonly fqn: string;
  readonly force?: boolean;
  readonly olds: Plan.Delete["state"]["props"];
  readonly output: Plan.Delete["state"]["attr"];
  readonly bindings: ReadonlyArray<unknown>;
}
const refused = () => Effect.die("Preview leaf removal refused");

const matchesSelection = (
  item: Plan.Delete,
  contract: Contract,
  status: "updated" | "created"
) =>
  item.action === "delete" &&
  item.downstream.length === 0 &&
  item.bindings.length === 0 &&
  item.resource.Type === contract.type &&
  item.resource.LogicalId === contract.id &&
  item.resource.FQN === contract.id &&
  item.state.status === status &&
  isDeepStrictEqual(item.state.props, contract.props) &&
  contract.attributes(item.state.attr);

export const selectedLeaf = (item: Plan.Delete, contract: Contract) =>
  matchesSelection(item, contract, "created");
export const selectedUpdatedLeaf = (item: Plan.Delete, contract: Contract) =>
  matchesSelection(item, contract, "updated");

const matchesCall = (call: DeleteCall, contract: Contract) =>
  call.force === undefined &&
  call.id === contract.id &&
  call.fqn === contract.id &&
  call.bindings.length === 0 &&
  isDeepStrictEqual(call.olds, contract.props) &&
  contract.attributes(call.output);

// A provider callback can outlive a controller timeout or be retained by
// mistake. Its lease check is useful only during this particular attempt.
const attempt = Effect.fn("PreviewRetirement.attempt")(function* (
  state: PreviewGrantRetirementChecks,
  remove: (held: () => Promise<boolean>) => Promise<boolean>
) {
  const run = Effect.runPromiseExitWith(yield* Effect.context());
  let active = true;
  const held = async () => {
    if (!active) return false;
    const check = await run(state.ownsRemoval());
    return active && Exit.isSuccess(check) && check.value;
  };
  return yield* Effect.promise(() => remove(held)).pipe(
    Effect.timeoutOrElse({ duration: "11 minutes", orElse: refused }),
    Effect.ensuring(
      Effect.sync(() => {
        active = false;
      })
    )
  );
});

export const removeOnce = (
  contract: Contract,
  state: PreviewGrantRetirementChecks,
  remove: (held: () => Promise<boolean>) => Promise<boolean>,
  absent: Effect.Effect<boolean>
) => {
  let attempted = false;
  return Effect.fn("PreviewRetirement.removeLeaf")(function* (
    call: DeleteCall
  ) {
    if (attempted || !matchesCall(call, contract)) return yield* refused();
    attempted = true;
    if (!(yield* state.ownsRemoval())) return yield* refused();
    const removed = yield* attempt(state, remove);
    if (
      removed !== true ||
      !(yield* absent) ||
      !(yield* state.confirmRemoval())
    )
      return yield* refused();
  }, Effect.orDie);
};

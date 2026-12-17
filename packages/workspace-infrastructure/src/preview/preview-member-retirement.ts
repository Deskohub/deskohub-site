// Alchemy can schedule IAM.Member deletes in parallel. Each member
// records its own marker, then every member of this one policy shares a
// single, authorized change at the pinned etag. No retry on uncertainty.
import { isDeepStrictEqual } from "node:util";
import * as IAM from "@alchemy.run/gcp/IAM";
import type * as Plan from "alchemy/Plan";
import * as Provider from "alchemy/Provider";
import type { StateService } from "alchemy/State";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Layer from "effect/Layer";
import { foundationProvidersWith } from "./preview-environment-deploy";
import type { PreviewGrantRetirementChecks } from "./preview-grant-retirement-state";

export type PolicyGrants = ReadonlyMap<string, IAM.MemberProps>;
const refused = () => Effect.die("Preview grant retirement refused");

const retiringMember = (
  item: Plan.Delete,
  id: string,
  grant: IAM.MemberProps
) => {
  const { resource, state } = item;
  return (
    resource.LogicalId === id &&
    resource.FQN === id &&
    resource.Type === IAM.Member.Type &&
    state.status === "created" &&
    state.adoptionBlocked === undefined &&
    !state.propsIncomplete &&
    isDeepStrictEqual(state.props, grant) &&
    isDeepStrictEqual(state.attr, grant)
  );
};

export const exactMemberDeletes = (
  plan: Plan.Plan<undefined>,
  members: PolicyGrants
) => {
  if (Object.keys(plan.deletions).length !== members.size) return false;
  for (const [id, grant] of members) {
    const item = plan.deletions[id];
    if (
      item?.action !== "delete" ||
      item.downstream.length !== 0 ||
      item.bindings.length !== 0 ||
      !retiringMember(item, id, grant)
    )
      return false;
  }
  return true;
};

type MemberDelete = Provider.ProviderService<IAM.Member>["delete"];

const matchesMember = (
  call: Parameters<MemberDelete>[0],
  member: IAM.MemberProps | undefined
) =>
  member !== undefined &&
  call.force === undefined &&
  call.id === call.fqn &&
  call.bindings.length === 0 &&
  isDeepStrictEqual(call.olds, member) &&
  isDeepStrictEqual(call.output, member);

// Keep the provider's original diff for the retained rows, but never let it
// retry a conflict, remove a single producer or treat a missing queue as gone.
export const retirementProviders = (remove: MemberDelete) =>
  foundationProvidersWith(
    Provider.effect(
      IAM.Member,
      Effect.gen(function* () {
        const member = yield* IAM.Member.Provider;
        return { ...member, read: refused, reconcile: refused, delete: remove };
      })
    ).pipe(Layer.provide(IAM.MemberProvider()))
  );

export const retireTogether = Effect.fn("PreviewGrantRetirement.members")(
  function* (
    members: PolicyGrants,
    state: PreviewGrantRetirementChecks & StateService,
    revokeAtPin: (held: () => Promise<boolean>) => Promise<string | undefined>
  ) {
    const pending = new Map(members);
    const ready = yield* Deferred.make<boolean>();
    // A sibling may fail to record its deletion marker and never reach the
    // provider. Wake every waiter and keep the decision final on that path.
    const cancel = () => Deferred.succeed(ready, false);
    const guarded: StateService = {
      ...state,
      set: (request) => state.set(request).pipe(Effect.onError(cancel)),
    };
    const run = Effect.runPromiseExitWith(yield* Effect.context());
    let confirmed: string | undefined;
    const revoke = yield* Effect.cached(
      Effect.gen(function* () {
        if (!(yield* state.ownsRemoval())) return yield* refused();
        const policyEtag = yield* Effect.promise(() =>
          revokeAtPin(async () => {
            const held = await run(state.ownsRemoval());
            return Exit.isSuccess(held) && held.value;
          })
        );
        if (!policyEtag || !(yield* state.confirmRemoval()))
          return yield* refused();
        confirmed = policyEtag;
      }).pipe(Effect.orDie)
    );
    const remove: MemberDelete = Effect.fn("PreviewGrantRetirement.remove")(
      function* (call: Parameters<MemberDelete>[0]) {
        if (!matchesMember(call, pending.get(call.id))) return yield* refused();
        pending.delete(call.id);
        if (pending.size === 0) yield* Deferred.succeed(ready, true);
        const allMarked = yield* Deferred.await(ready).pipe(
          Effect.timeout("30 seconds"),
          Effect.orDie
        );
        if (!allMarked) return yield* refused();
        yield* revoke;
      },
      Effect.onError(cancel)
    );
    return { guarded, remove, policyEtag: () => confirmed };
  }
);

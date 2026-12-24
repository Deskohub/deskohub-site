import { Context, Effect, Layer } from "effect";
import { WorkspaceDatabase } from "../../../db/database.service";
import { countHeldPassChanges, listHeldPassChanges } from "./held-pass-changes";

const makePassChangeAdministration = Effect.gen(function* () {
  const context = yield* Effect.context<WorkspaceDatabase>();
  return {
    countHeld: () =>
      countHeldPassChanges().pipe(Effect.provideContext(context)),
    listHeld: () => listHeldPassChanges().pipe(Effect.provideContext(context)),
  };
});

/** Administrators' pass changes that are held up. */
export class PassChangeAdministration extends Context.Service<
  PassChangeAdministration,
  Effect.Success<typeof makePassChangeAdministration>
>()("@deskohub-workspace/passes/PassChangeAdministration") {
  static Default = Layer.effect(this, makePassChangeAdministration);
  static Live = this.Default.pipe(Layer.provide(WorkspaceDatabase.Default));
}

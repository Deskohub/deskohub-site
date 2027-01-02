import type { DotyposService } from "@deskohub/dotypos";
import { Context, Effect, Layer } from "effect";
import type { WorkspaceDatabase } from "../../../db/database.service";
import { countHeldPassChanges, listHeldPassChanges } from "./held-pass-changes";
import {
  countUnreleasedPasses,
  listUnreleasedPasses,
} from "./unreleased-passes";

const makePassChangeAdministration = Effect.gen(function* () {
  const context = yield* Effect.context<DotyposService | WorkspaceDatabase>();
  return {
    countHeld: () =>
      countHeldPassChanges().pipe(Effect.provideContext(context)),
    countUnreleased: () =>
      countUnreleasedPasses().pipe(Effect.provideContext(context)),
    listHeld: () =>
      Effect.all(
        { held: listHeldPassChanges(), unreleased: listUnreleasedPasses() },
        { concurrency: 2 }
      ).pipe(
        Effect.map(({ held, unreleased }) => ({ ...held, unreleased })),
        Effect.provideContext(context)
      ),
  };
});

/** Pass changes that are held up, and ended passes whose bookings remain. */
export class PassChangeAdministration extends Context.Service<
  PassChangeAdministration,
  Effect.Success<typeof makePassChangeAdministration>
>()("@deskohub-workspace/passes/PassChangeAdministration") {
  static Default = Layer.effect(this, makePassChangeAdministration);
}

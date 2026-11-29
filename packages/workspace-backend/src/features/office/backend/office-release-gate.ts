import { Context, Data, Effect } from "effect";
import type { IReleaseGate } from "../../feature-flags/backend/release-gate";
export class OfficeReleaseGate extends Context.Service<
  OfficeReleaseGate,
  IReleaseGate
>()("@deskohub-workspace/office/OfficeReleaseGate") {
  static readonly isOpen = Effect.flatMap(this, (gate) => gate.isOpen);
}

class OfficeReservationsDisabledError extends Data.TaggedError(
  "OfficeReservationsDisabledError"
)<{
  readonly message: string;
}> {}

export const ensureOfficeReservationsEnabled = Effect.gen(function* () {
  if (!(yield* OfficeReleaseGate.isOpen)) {
    return yield* new OfficeReservationsDisabledError({
      message: "Office reservations are disabled.",
    });
  }
});

import { Context, Data, Effect } from "effect";
import type { IReleaseGate } from "../../feature-flags/backend/release-gate";
export class TeamTableReleaseGate extends Context.Service<
  TeamTableReleaseGate,
  IReleaseGate
>()("@deskohub-workspace/team-table/TeamTableReleaseGate") {
  static readonly isOpen = Effect.flatMap(this, (gate) => gate.isOpen);
}

class TeamTableReservationsDisabledError extends Data.TaggedError(
  "TeamTableReservationsDisabledError"
)<{
  readonly message: string;
}> {}

export const ensureTeamTableReservationsEnabled =
  TeamTableReleaseGate.isOpen.pipe(
    Effect.filterOrFail(
      (open) => open,
      () =>
        new TeamTableReservationsDisabledError({
          message: "Team Table reservations are disabled.",
        })
    ),
    Effect.asVoid
  );

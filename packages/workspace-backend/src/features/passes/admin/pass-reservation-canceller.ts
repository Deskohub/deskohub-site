import type { AdministrationActor } from "@deskohub/workspace-domain/features/administrators/administration-source";
import type { WorkspaceReservationId } from "@deskohub/workspace-domain/features/reservation/persistence-contracts";
import { Context, Data, type Effect } from "effect";

export type PassReservationCancellation = {
  readonly reservationId: WorkspaceReservationId;
  readonly sendCancellationEmail: boolean;
  readonly actor: AdministrationActor;
};

/** The reservation administration refused or failed to cancel a pass booking. */
export class PassReservationCancellationFailed extends Data.TaggedError(
  "PassReservationCancellationFailed"
)<{ readonly cause: unknown }> {}

/**
 * Cancels a booking a pass change releases. Passes own this port; the
 * reservation administration provides it at the composition root.
 */
export class PassReservationCanceller extends Context.Service<
  PassReservationCanceller,
  {
    readonly cancel: (
      input: PassReservationCancellation
    ) => Effect.Effect<void, PassReservationCancellationFailed>;
  }
>()("@deskohub-workspace/passes/PassReservationCanceller") {}

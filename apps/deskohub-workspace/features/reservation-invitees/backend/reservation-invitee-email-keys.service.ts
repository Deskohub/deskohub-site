import { ReservationInviteeEmailKeys as Keys } from "@deskohub/workspace-backend/features/reservation-invitees/backend/reservation-invitee-email-keys.service";
import { Layer } from "effect";
import { SealedStateKeys } from "@/shared/backend/sealed-state-keys.service";

export class ReservationInviteeEmailKeys extends Keys {
  static Default = this.OverSealedStateKeys.pipe(
    Layer.provide(SealedStateKeys.Default)
  );
}

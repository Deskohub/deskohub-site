import { WorkspaceDatabase } from "@deskohub/workspace-backend/db/database.service";
import { CustomerDotyposAdapter } from "@deskohub/workspace-backend/features/account/backend/customer-dotypos-adapter.service";
import { ReservationInviteeRetention as Retention } from "@deskohub/workspace-backend/features/reservation-invitees/backend/reservation-invitee-retention.service";
import { Layer } from "effect";
import { CustomerAccountSections } from "@/features/account/backend/customer-account-sections";
import { ReservationInvitees } from "./reservation-invitees.service";

export class ReservationInviteeRetention extends Retention {
  static Live = this.Default.pipe(
    Layer.provide(
      Layer.mergeAll(
        ReservationInvitees.Default,
        CustomerDotyposAdapter.Live,
        CustomerAccountSections.Live,
        WorkspaceDatabase.Default
      )
    )
  );
}

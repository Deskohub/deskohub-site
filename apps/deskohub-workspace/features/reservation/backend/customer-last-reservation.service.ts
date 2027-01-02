import { CustomerLastReservationService as Capability } from "@deskohub/workspace-backend/features/reservation/backend/customer-last-reservation.service";
import { Layer } from "effect";
import { WorkspaceDatabase } from "@/db/database.service";
import { WorkspaceDotyposLayer } from "@/shared/backend/config/dotypos.config";

export {
  answerReservationCheckoutAccount,
  readReservationCheckoutAccount,
} from "@deskohub/workspace-backend/features/reservation/reservation-checkout-account-read";

export class CustomerLastReservationService extends Capability {
  /** The service over the website's own database and Dotypos. */
  static Live = this.Default.pipe(
    Layer.provide(
      Layer.mergeAll(WorkspaceDatabase.Default, WorkspaceDotyposLayer)
    )
  );
}

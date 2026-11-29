import { CustomerBookedReservations as Reads } from "@deskohub/workspace-backend/features/reservation/backend/customer-booked-reservations";
import { Layer } from "effect";
import { WorkspaceDotyposLayer } from "@/shared/backend/config/dotypos.config";

export {
  CustomerBookedReservationsUnreadableError,
} from "@deskohub/workspace-backend/features/reservation/backend/customer-booked-reservations";

export class CustomerBookedReservations extends Reads {
  /** The reads over the website's Dotypos client. */
  static Live = Reads.Provider.pipe(Layer.provide(WorkspaceDotyposLayer));
}

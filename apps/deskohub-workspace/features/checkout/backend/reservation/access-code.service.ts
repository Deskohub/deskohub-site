import { WorkspaceCheckoutAccessCodeService as Service } from "@deskohub/workspace-backend/features/checkout/backend/access-code.service";
import { Layer } from "effect";
import { ReservationAccessService as ReservationAccessProvisioningService } from "@/features/reservation-access";

export type { IWorkspaceCheckoutAccessCodeService } from "@deskohub/workspace-backend/features/checkout/backend/access-code.service";

export class WorkspaceCheckoutAccessCodeService extends Service {
  static Live = this.Default.pipe(
    Layer.provide(ReservationAccessProvisioningService.Live)
  );
}

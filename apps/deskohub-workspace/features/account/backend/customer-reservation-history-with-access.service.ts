import { CustomerReservationHistoryWithAccessService as Capability } from "@deskohub/workspace-backend/features/account/backend/customer-reservation-history-with-access.service";
import { Layer } from "effect";
import { WorkspaceDatabase } from "@/db/database.service";
import { ReservationAccessService } from "@/features/reservation/backend/reservation-access.service";
import type { ReservationAuthorizationService } from "@/features/reservation/backend/reservation-authorization.service";
import { ReviewAccounts } from "@/features/review-accounts";
import { WorkspaceDotyposLayer } from "@/shared/backend/config/dotypos.config";
import { CustomerAccountLinkRepository } from "./customer-account-link.repository";
import { LiveReviewSandboxHistory } from "./customer-reservation-history.service";
import { ReservationAuthorDirectory } from "./reservation-author-directory.service";

export class CustomerReservationHistoryWithAccessService extends Capability {
  static Default = Capability.fromAccess(ReservationAccessService);

  /** Shows codes to whom `authorization` lets see them. */
  static withAuthorization = <E, R>(
    authorization: Layer.Layer<ReservationAuthorizationService, E, R>
  ) =>
    this.Default.pipe(
      Layer.provide(
        Layer.mergeAll(
          WorkspaceDatabase.Default,
          WorkspaceDotyposLayer,
          CustomerAccountLinkRepository.Live,
          ReservationAuthorDirectory.Live,
          ReviewAccounts.Live,
          LiveReviewSandboxHistory,
          ReservationAccessService.withAuthorization(authorization)
        )
      )
    );
}

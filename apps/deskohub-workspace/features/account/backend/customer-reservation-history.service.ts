import {
  CustomerReservationHistoryService as Capability,
  ReviewSandboxHistory as SandboxHistory,
} from "@deskohub/workspace-backend/features/account/backend/customer-reservation-history.service";
import { Effect, Layer } from "effect";
import { WorkspaceDatabase } from "@/db/database.service";
import { ReservationRecords } from "@/features/reservation/backend/reservation-records";
import { ReviewAccounts, ReviewSandbox } from "@/features/review-accounts";
import { WorkspaceDotyposLayer } from "@/shared/backend/config/dotypos.config";
import { CustomerAccountLinkRepository } from "./customer-account-link.repository";
import { ReservationAuthorDirectory } from "./reservation-author-directory.service";

export type { ReservationHistoryAccount } from "@deskohub/workspace-backend/features/account/backend/current-reservation-history-account";
export {
  getLocalReservationStatus,
  getReservationStatus,
  type ReservationHistoryOptions,
} from "@deskohub/workspace-backend/features/account/backend/customer-reservation-history.service";

export class ReviewSandboxHistory extends SandboxHistory {
  /** The history the review sandbox serves, over a provided sandbox. */
  static FromSandbox = Layer.effect(
    this,
    Effect.map(ReviewSandbox, (sandbox) => ({ history: sandbox.history }))
  );

  /** The review sandbox's history, read from the live sandbox. */
  static Live = this.FromSandbox.pipe(Layer.provide(ReviewSandbox.Live));
}

export class CustomerReservationHistoryService extends Capability {
  /**
   * The history wired to read reservation details from `records`: live for
   * the account page, shared snapshots for customers' AI agents.
   */
  static withRecords = <E>(records: Layer.Layer<ReservationRecords, E>) =>
    this.Default.pipe(
      Layer.provide(
        Layer.mergeAll(
          WorkspaceDatabase.Default,
          WorkspaceDotyposLayer,
          records,
          CustomerAccountLinkRepository.Live,
          ReservationAuthorDirectory.Live,
          ReviewAccounts.Live,
          ReviewSandboxHistory.Live
        )
      )
    );

  static Live = this.withRecords(ReservationRecords.Live);
}

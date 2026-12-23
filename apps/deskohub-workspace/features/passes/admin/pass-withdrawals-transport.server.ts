import "server-only";

import type { SupportedLocale } from "@deskohub/i18n/locale-registry";
import { PassWithdrawalAdministration as PassWithdrawals } from "@deskohub/workspace-backend/features/passes/admin/pass-withdrawal-administration.service";
import {
  listHeldPassWithdrawalSummaries,
  PassWithdrawalNotFoundError,
} from "@deskohub/workspace-backend/features/passes/admin/pass-withdrawals";
import type { OrderId } from "@deskohub/workspace-domain/features/order/order";
import { Effect, Layer } from "effect";
import { updateTag } from "next/cache";
import { WorkspaceDatabase } from "@/db/database.service";
import { WorkspaceDatabaseAdvisoryLock } from "@/db/postgres-advisory-lock";
import { AdministrationActionLog } from "@/features/admin-cli/administration-action-log.service";
import { recordAdministrationAction } from "@/features/admin-cli/administration-action-record.server";
import { WithdrawalService } from "@/features/withdrawal/backend/withdrawal.service";
import { WorkspaceDotyposLayer } from "@/shared/backend/config/dotypos.config";
import { withAdministrationTransport } from "@/shared/rpc/administration-transport.server";

export { PassWithdrawalNotFoundError };

/** Held-up pass withdrawals, wired to the workspace app's adapters. */
export class PassWithdrawalAdministration extends PassWithdrawals {
  static Live = this.Default.pipe(
    Layer.provide(
      Layer.mergeAll(
        WithdrawalService.Live,
        WorkspaceDatabase.Default,
        WorkspaceDatabaseAdvisoryLock.Default,
        WorkspaceDotyposLayer
      )
    )
  );
}

/** The oldest held-up pass withdrawals, and how many there are. */
export const listAdministrationHeldPassWithdrawals = (
  locale: SupportedLocale
) =>
  withAdministrationTransport(
    locale,
    listHeldPassWithdrawalSummaries().pipe(
      Effect.provide(WorkspaceDatabase.Default)
    ),
    (client) => client.listAdministrationHeldPassWithdrawals()
  );

/**
 * Settles a pass's customer withdrawal now where the transport places it.
 * Both sides record the administration action. The page then reads the pass
 * again, so only the outcome comes back.
 */
export const retryAdministrationPassWithdrawal = (
  locale: SupportedLocale,
  passId: OrderId
) =>
  withAdministrationTransport(
    locale,
    recordAdministrationAction(
      "administration.retryPassWithdrawal",
      Effect.flatMap(PassWithdrawalAdministration, ({ retry }) => retry(passId))
    ).pipe(
      Effect.map(({ outcome }) => ({ outcome })),
      Effect.provide(
        Layer.merge(
          PassWithdrawalAdministration.Live,
          AdministrationActionLog.Live
        )
      )
    ),
    (client) =>
      client.retryAdministrationPassWithdrawal({ passId }).pipe(
        Effect.flatMap(({ result, invalidated }) =>
          Effect.sync(() => {
            for (const tag of invalidated) updateTag(tag);
            return { outcome: result.outcome };
          })
        ),
        Effect.catchTag("AdminPassWithdrawalNotFound", () =>
          Effect.fail(new PassWithdrawalNotFoundError())
        )
      )
  );

import "server-only";

import type { SupportedLocale } from "@deskohub/i18n/locale-registry";
import { PassWithdrawalAdministration as PassWithdrawals } from "@deskohub/workspace-backend/features/passes/admin/pass-withdrawal-administration.service";
import {
  listHeldPassWithdrawalSummaries,
  PassWithdrawalNotFoundError,
} from "@deskohub/workspace-backend/features/passes/admin/pass-withdrawals";
import type { OrderId } from "@deskohub/workspace-domain/features/order/order";
import { Effect, Layer } from "effect";
import { WorkspaceDatabase } from "@/db/database.service";
import { WorkspaceDatabaseAdvisoryLock } from "@/db/postgres-advisory-lock";
import { WithdrawalService } from "@/features/withdrawal/backend/withdrawal.service";
import { updateInvalidatedTags } from "@/shared/backend/cache-invalidation";
import { WorkspaceDotyposLayer } from "@/shared/backend/config/dotypos.config";
import {
  orWhenUnsupported,
  withAdministrationTransport,
} from "@/shared/rpc/administration-transport.server";
import type { WorkspaceRpcClient } from "@/shared/rpc/workspace-rpc-client.server";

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

/** Reads held-up pass withdrawals from the Workspace backend. */
export const listAdministrationHeldPassWithdrawalsFromBackend = (
  client: WorkspaceRpcClient
) => client.listAdministrationHeldPassWithdrawals();

/** The oldest held-up pass withdrawals, and how many there are. */
export const listAdministrationHeldPassWithdrawals = (
  locale: SupportedLocale
) =>
  withAdministrationTransport(
    locale,
    listHeldPassWithdrawalSummaries().pipe(
      Effect.provide(WorkspaceDatabase.Default)
    ),
    listAdministrationHeldPassWithdrawalsFromBackend
  ).pipe(orWhenUnsupported({ total: 0, withdrawals: [] }));

/** Settles a pass's customer withdrawal now on the Workspace backend. */
export const retryAdministrationPassWithdrawalFromBackend = (
  client: Pick<WorkspaceRpcClient, "retryAdministrationPassWithdrawal">,
  passId: OrderId
) =>
  client.retryAdministrationPassWithdrawal({ passId }).pipe(
    Effect.flatMap(updateInvalidatedTags),
    Effect.map(({ outcome }) => ({ outcome })),
    Effect.catchTag("AdminPassWithdrawalNotFound", () =>
      Effect.fail(new PassWithdrawalNotFoundError())
    )
  );

/**
 * Settles a pass's customer withdrawal now where the transport places it. The
 * page then reads the pass again, so only the outcome comes back.
 */
export const retryAdministrationPassWithdrawal = (
  locale: SupportedLocale,
  passId: OrderId
) =>
  withAdministrationTransport(
    locale,
    Effect.flatMap(PassWithdrawalAdministration, ({ retry }) =>
      retry(passId)
    ).pipe(
      Effect.map(({ outcome }) => ({ outcome })),
      Effect.provide(PassWithdrawalAdministration.Live)
    ),
    (client) => retryAdministrationPassWithdrawalFromBackend(client, passId)
  );

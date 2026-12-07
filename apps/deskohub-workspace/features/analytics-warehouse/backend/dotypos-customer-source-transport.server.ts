import "server-only";

import { baseLocale } from "@deskohub/i18n/locale-registry";
import { WorkspaceDatabase } from "@deskohub/workspace-backend/db/database.service";
import { serveDotyposCustomerSource } from "@deskohub/workspace-backend/features/analytics-warehouse/dotypos-customer-source";
import type { DotyposCustomerSourceRequest } from "@deskohub/workspace-rpc/analytics-warehouse";
import { Effect } from "effect";
import { analyticsWarehouseBackend } from "@/shared/rpc/workspace-backend-preview.server";
import {
  RequestCaller,
  withWorkspaceRpcClient,
} from "@/shared/rpc/workspace-rpc-client.server";

/**
 * Reads one page of the Dotypos customer source in process, or from the
 * Workspace API when `WORKSPACE_ANALYTICS_WAREHOUSE_TRANSPORT` is `rpc`.
 * PostHog presents no cookies, so the call goes out as a public caller.
 */
export const readDotyposCustomerSourceWithTransport = Effect.fnUntraced(
  function* (payload: typeof DotyposCustomerSourceRequest.Type) {
    const { transport, preview } = yield* analyticsWarehouseBackend;
    if (transport === "local") {
      return yield* serveDotyposCustomerSource(payload).pipe(
        Effect.provide(WorkspaceDatabase.Default)
      );
    }

    return yield* withWorkspaceRpcClient(
      RequestCaller.public(baseLocale),
      preview,
      (client) => client.dotyposCustomerSource(payload)
    );
  }
);

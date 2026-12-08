import "server-only";

import { baseLocale } from "@deskohub/i18n/locale-registry";
import { WorkspaceDatabase } from "@deskohub/workspace-backend/db/database.service";
import { serveDotyposCustomerSource } from "@deskohub/workspace-backend/features/analytics-warehouse/dotypos-customer-source";
import {
  readDotyposCustomerSourceRequest,
  toDotyposCustomerSourceResponse,
} from "@deskohub/workspace-backend/features/analytics-warehouse/dotypos-customer-source-response";
import {
  type DotyposCustomerSourceRequest,
  DotyposCustomerSourceUnavailable,
} from "@deskohub/workspace-rpc/analytics-warehouse";
import { Effect } from "effect";
import { analyticsWarehouseBackend } from "@/shared/rpc/workspace-backend-preview.server";
import {
  RequestCaller,
  withWorkspaceRpcClient,
} from "@/shared/rpc/workspace-rpc-client.server";

/** Logs only which part failed; causes can quote configuration. */
function sourceUnreachable(error: { readonly _tag: string }) {
  return Effect.logError("Dotypos customer source is unreachable", {
    errorTag: error._tag,
  }).pipe(Effect.andThen(Effect.fail(new DotyposCustomerSourceUnavailable())));
}

/**
 * Reads one page of the Dotypos customer source in process, or from the
 * Workspace API when `WORKSPACE_ANALYTICS_WAREHOUSE_TRANSPORT` is `rpc`.
 * PostHog presents no cookies, so the call goes out as a public caller. A
 * transport setting or backend that fails leaves the source unavailable.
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
  },
  Effect.catchTags({
    BackendUnavailable: sourceUnreachable,
    PreviewBackendUnavailable: sourceUnreachable,
    ConfigError: sourceUnreachable,
  })
);

/**
 * Answers PostHog's pull of the Dotypos customer source with the backend's
 * HTTP contract for it.
 */
export const answerDotyposCustomerSourceRequest = (request: Request) =>
  toDotyposCustomerSourceResponse(
    readDotyposCustomerSourceWithTransport(
      readDotyposCustomerSourceRequest(request)
    )
  );

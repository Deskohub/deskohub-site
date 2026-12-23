import "server-only";

import {
  CustomerAccountDeletionResult,
  CustomerAnalyticsPreferenceSaved,
  WorkspaceCustomerApi,
} from "@deskohub/workspace-customer-api";
import type { HttpExchangeResponse } from "@deskohub/workspace-rpc";
import { Effect, Option, Schema } from "effect";
import { runWorkspaceEffect } from "@/shared/backend/workspace-effect";
import {
  exchangeFailureStatus,
  exchangeRequest,
  exchangeResponse,
  exchangeResponseHeaders,
} from "./edge-gateway-forward.server";
import { settleForwardedAnonymisation } from "./forwarded-person-anonymisation.server";
import { customerApiBackend } from "./workspace-backend-preview.server";
import {
  withWorkspaceRpcClient,
  workspaceRpcCaller,
} from "./workspace-rpc-client.server";

const { requestDeletion, saveAnalyticsPreference } =
  WorkspaceCustomerApi.groups.account.endpoints;

const decodeDeletion = Schema.decodeUnknownOption(
  Schema.fromJsonString(CustomerAccountDeletionResult)
);
const decodeSavedPreference = Schema.decodeUnknownOption(
  Schema.fromJsonString(CustomerAnalyticsPreferenceSaved)
);

/** The anonymisation the answer shows the exchange owes, if any. */
const owedAnonymisation = (
  request: Request,
  { status, body }: typeof HttpExchangeResponse.Type
) => {
  if (status !== 200) return undefined;
  const { pathname } = new URL(request.url);
  const answers = ({
    method,
    path,
  }: {
    readonly method: string;
    readonly path: string;
  }) => request.method === method && pathname === path;
  const text = () => new TextDecoder().decode(body);
  if (answers(requestDeletion)) {
    return Option.exists(
      decodeDeletion(text()),
      (deletion) => deletion.status === "deleted"
    )
      ? "deleted-account"
      : undefined;
  }
  if (answers(saveAnalyticsPreference)) {
    return Option.exists(
      decodeSavedPreference(text()),
      (preference) => !preference.granted
    )
      ? "withdrawn-account"
      : undefined;
  }
  return undefined;
};

/** The customer API exchange the transport setting selects. */
export const forwardCustomerApi = Effect.fnUntraced(
  function* (request: Request, local: (request: Request) => Promise<Response>) {
    const { transport, preview } = yield* customerApiBackend;
    if (transport === "local") {
      return yield* Effect.promise(async () => local(request));
    }
    const exchange = yield* exchangeRequest(request, "customer-api");
    const result = yield* withWorkspaceRpcClient(
      workspaceRpcCaller(request),
      preview,
      (client) => client.forward(exchange)
    );
    yield* settleForwardedAnonymisation(
      result.personAnonymisation,
      owedAnonymisation(request, result)
    );
    return exchangeResponse(
      request,
      result.status,
      exchangeResponseHeaders(result.headers),
      result.body
    );
  },
  Effect.catchTags({
    GatewaySurfaceRejected: (error) =>
      Effect.succeed(
        new Response(null, { status: exchangeFailureStatus(error) })
      ),
    ExchangeBodyTooLarge: (error) =>
      Effect.succeed(
        new Response(null, { status: exchangeFailureStatus(error) })
      ),
  }),
  Effect.orElseSucceed(() => new Response(null, { status: 503 }))
);

/**
 * Serves a customer API request in-process, or forwards it through the
 * EdgeGateway to the Workspace API, as `WORKSPACE_CUSTOMER_API_TRANSPORT`
 * selects.
 */
export const routeCustomerApi = (
  request: Request,
  local: (request: Request) => Promise<Response>
) =>
  runWorkspaceEffect("customerApi.transport", { boundary: "route" })(
    forwardCustomerApi(request, local)
  );

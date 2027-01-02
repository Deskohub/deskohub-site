import "server-only";

import { authenticateGoogleInvoker } from "@deskohub/google-oidc";
import {
  reportWebhookRefusal,
  type WebhookReceipt,
  WebhookRefusal,
  webhookReceiptBody,
} from "@deskohub/workspace-backend/shared/backend/webhook-disposition";
import { Effect } from "effect";
import { NextResponse } from "next/server";
import { defineWorkspaceRoute, WorkspaceRouteFailure } from "./workspace-route";

export {
  type WebhookDisposition,
  WebhookRefusal,
} from "@deskohub/workspace-backend/shared/backend/webhook-disposition";

/**
 * A route a service calls, such as a queue delivery or a provider webhook.
 * Its work serves no customer request and must finish without the caller.
 */
export const defineServiceRoute = <A extends Response>(
  operation: string,
  handler: (request: Request) => Effect.Effect<A, WorkspaceRouteFailure>
) =>
  defineWorkspaceRoute(
    {
      operation,
      cancellation: "continue-after-disconnect",
      caller: "service",
    },
    handler
  );

/**
 * Requires a Google-signed OIDC token from `invoker`, the authentication
 * boundary of a private Cloud Run worker. The response names only the status;
 * the logged cause names the reason, never the token.
 */
export const requireGoogleInvoker = (
  request: Request,
  invoker: Parameters<typeof authenticateGoogleInvoker>[1]
) =>
  authenticateGoogleInvoker(request, invoker).pipe(
    Effect.tapError((rejection) =>
      rejection.reason === "key-set-unavailable"
        ? Effect.logError("Google signing keys are unavailable", {
            code: rejection.code,
          })
        : Effect.void
    ),
    Effect.mapError(
      (rejection) =>
        new WorkspaceRouteFailure({
          statusCode: rejection.status,
          publicMessage:
            rejection.status === 403 ? "Forbidden" : "Unauthorized",
          cause: rejection,
        })
    )
  );

interface WebhookRouteOptions {
  /** Stable, low-cardinality name without IDs, URLs, or payload data. */
  readonly operation: string;
  /** Public error of the 500 response for a failure no provider classified. */
  readonly failureMessage: string;
}

const respondToRefusal = (refusal: WebhookRefusal) =>
  Effect.map(reportWebhookRefusal(refusal), ({ status, body }) =>
    NextResponse.json(body, { status })
  );

/**
 * Defines a provider webhook route. A receipt answers 200 with "Webhook
 * received"; a `WebhookRefusal` answers with its disposition's status, logs at
 * its severity, and warns when the provider will retry. Any other failure
 * becomes a 500 with `failureMessage`.
 */
export const defineWebhookRoute = <E>(
  options: WebhookRouteOptions,
  handle: (
    request: Request
  ) => Effect.Effect<WebhookReceipt, WebhookRefusal | E>
) =>
  defineServiceRoute(options.operation, (request) =>
    handle(request).pipe(
      Effect.map((receipt) => NextResponse.json(webhookReceiptBody(receipt))),
      Effect.catchIf(
        (error): error is WebhookRefusal => error instanceof WebhookRefusal,
        respondToRefusal
      ),
      Effect.mapError(WorkspaceRouteFailure.internal(options.failureMessage))
    )
  );

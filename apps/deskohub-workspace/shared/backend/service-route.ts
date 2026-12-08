import "server-only";

import { authenticateGoogleInvoker } from "@deskohub/google-oidc";
import {
  type WebhookDisposition,
  type WebhookFailureSeverity,
  webhookResponseStatus,
} from "@deskohub/workspace-backend/shared/backend/webhook-disposition";
import { Data, Effect } from "effect";
import { NextResponse } from "next/server";
import { defineWorkspaceRoute, WorkspaceRouteFailure } from "./workspace-route";

export type { WebhookDisposition } from "@deskohub/workspace-backend/shared/backend/webhook-disposition";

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

/** A webhook delivery that ends with its disposition instead of a receipt. */
export class WebhookRefusal extends Data.TaggedError("WebhookRefusal")<{
  readonly disposition: WebhookDisposition;
  /** The response's public `error`; defaults to "Webhook processing failed". */
  readonly publicMessage?: string;
  /** A stable code for the response and logs, when the provider has one. */
  readonly code?: string;
  /**
   * `logs-only` keeps the code out of the response, for codes that would tell
   * an unauthenticated caller how this deployment is configured.
   */
  readonly codeVisibility?: "response-and-logs" | "logs-only";
  /** A public detail the response carries as `message`. */
  readonly publicDetail?: string;
  /** Delivery identifiers for the logs, never payload data. */
  readonly details?: Readonly<Record<string, string | undefined>>;
  readonly cause?: unknown;
}> {}

/**
 * What the response to a processed delivery reports beside its message. Any
 * other field of the handler's result stays out of the response.
 */
interface WebhookReceipt {
  readonly status?: string;
  readonly reason?: string;
}

interface WebhookRouteOptions {
  /** Stable, low-cardinality name without IDs, URLs, or payload data. */
  readonly operation: string;
  /** Public error of the 500 response for a failure no provider classified. */
  readonly failureMessage: string;
}

const logAtSeverity = {
  warning: Effect.logWarning,
  error: Effect.logError,
  fatal: Effect.logFatal,
} satisfies Record<
  WebhookFailureSeverity,
  (...message: readonly unknown[]) => Effect.Effect<void>
>;

const respondToRefusal = Effect.fn("webhookRoute.respondToRefusal")(function* (
  refusal: WebhookRefusal
) {
  const { disposition, code, details, cause } = refusal;
  const identifiers = {
    ...(code !== undefined && { errorCode: code }),
    ...details,
  };

  yield* logAtSeverity[disposition.severity]("Webhook processing failed", {
    ...identifiers,
    ...(cause !== undefined && { cause }),
  });
  if (disposition.kind === "retry") {
    yield* Effect.logWarning(
      "Webhook response will trigger provider retry",
      identifiers
    );
  }

  // JSON drops the fields a refusal leaves undefined.
  return NextResponse.json(
    {
      error: refusal.publicMessage ?? "Webhook processing failed",
      code: refusal.codeVisibility === "logs-only" ? undefined : code,
      message: refusal.publicDetail,
    },
    { status: webhookResponseStatus(disposition) }
  );
});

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
      Effect.map((receipt) =>
        NextResponse.json({
          message: "Webhook received",
          status: receipt.status,
          reason: receipt.reason,
        })
      ),
      Effect.catchIf(
        (error): error is WebhookRefusal => error instanceof WebhookRefusal,
        respondToRefusal
      ),
      Effect.mapError(WorkspaceRouteFailure.internal(options.failureMessage))
    )
  );

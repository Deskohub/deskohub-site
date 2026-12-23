import { flushServerAnalytics } from "@deskohub/workspace-backend/shared/backend/analytics/analytics-event-delivery.service";
import {
  reportWebhookRefusal,
  type WebhookReceipt,
  WebhookRefusal,
  webhookReceiptBody,
} from "@deskohub/workspace-backend/shared/backend/webhook-disposition";
import { inheritedConfiguration } from "@deskohub/workspace-backend/shared/env/inherited-configuration";
import { Cause, Effect, Layer } from "effect";
import { HttpRouter, HttpServerRequest, HttpServerResponse } from "effect/http";

/** Provider responses never belong in a shared cache. */
export const webhookResponseHeaders = { "cache-control": "private, no-store" };

/**
 * A public provider webhook on the `webhooks` service. The handler gets the
 * delivery as a web `Request`, so it can verify the signature over the exact
 * body. A receipt answers 200 with "Webhook received"; a `WebhookRefusal`
 * answers with its disposition's status, logs at its severity, and warns when
 * the provider will retry. Any other failure is logged and becomes a 500
 * with `failureMessage`.
 */
export const webhookRoute = <E>(options: {
  readonly path: `/${string}`;
  /** Stable, low-cardinality name without IDs, URLs, or payload data. */
  readonly operation: string;
  /** Public error of the 500 response for a failure no provider classified. */
  readonly failureMessage: string;
  readonly handle: (
    request: Request
  ) => Effect.Effect<WebhookReceipt, WebhookRefusal | E>;
}) =>
  publicRoute({
    method: "POST",
    // A delivery the provider stops waiting for still finishes its writes,
    // though Cloud Run may throttle its CPU once the connection is gone.
    uninterruptible: true,
    path: options.path,
    operation: options.operation,
    failureMessage: options.failureMessage,
    handle: (request) =>
      options.handle(request).pipe(
        Effect.map((receipt) =>
          HttpServerResponse.jsonUnsafe(webhookReceiptBody(receipt), {
            headers: webhookResponseHeaders,
          })
        ),
        Effect.catchIf(
          (error): error is WebhookRefusal => error instanceof WebhookRefusal,
          (refusal) =>
            Effect.map(reportWebhookRefusal(refusal), ({ status, body }) =>
              HttpServerResponse.jsonUnsafe(body, {
                status,
                headers: webhookResponseHeaders,
              })
            )
        )
      ),
  });

/**
 * A route the `webhooks` service serves to the public internet: the handler
 * authenticates the caller itself. Handlers read their configuration per
 * request from the config the service was built with, so a missing setting
 * fails the request rather than the service's start. Server analytics the
 * handler captured are flushed before the response, since Cloud Run throttles
 * the CPU once it is sent. A handler failure is logged and answered with a
 * 500 carrying `failureMessage`; a caller hanging up is not logged.
 */
export const publicRoute = <E>(options: {
  readonly method: "GET" | "POST";
  /** Keep running when the caller disconnects, for work with side effects. */
  readonly uninterruptible?: boolean;
  readonly path: `/${string}`;
  readonly operation: string;
  readonly failureMessage: string;
  readonly handle: (
    request: Request
  ) => Effect.Effect<HttpServerResponse.HttpServerResponse, E>;
}) =>
  Layer.unwrap(
    Effect.map(inheritedConfiguration, (configuration) =>
      HttpRouter.add(
        options.method,
        options.path,
        Effect.gen(function* () {
          const request = yield* HttpServerRequest.HttpServerRequest;
          const webRequest = yield* HttpServerRequest.toWeb(request);
          return yield* options.handle(webRequest);
        }).pipe(
          Effect.ensuring(flushServerAnalytics),
          Effect.provide(configuration),
          Effect.tapCause((cause) =>
            Cause.hasInterruptsOnly(cause)
              ? Effect.void
              : Effect.logError(options.failureMessage, cause)
          ),
          Effect.orElseSucceed(() =>
            HttpServerResponse.jsonUnsafe(
              { error: options.failureMessage },
              { status: 500, headers: webhookResponseHeaders }
            )
          ),
          Effect.annotateLogs({ operation: options.operation })
        ),
        { uninterruptible: options.uninterruptible ?? false }
      )
    )
  );

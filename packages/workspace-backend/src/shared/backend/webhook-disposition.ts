import { Data, Effect } from "effect";

export type WebhookFailureSeverity = "warning" | "error" | "fatal";

/**
 * How a provider should treat a webhook delivery that was not processed, in
 * the terms providers act on. Each provider classifies its own failures in a
 * table beside its service.
 */
export type WebhookDisposition =
  /** Understood and dropped: 202, so the provider stops retrying. */
  | { readonly kind: "declined"; readonly severity: WebhookFailureSeverity }
  /** Malformed (400) or unauthenticated (401). */
  | {
      readonly kind: "rejected";
      readonly status: 400 | 401;
      readonly severity: WebhookFailureSeverity;
    }
  /** Not processed yet: 500, so the provider delivers it again. */
  | { readonly kind: "retry"; readonly severity: "error" | "fatal" };

/** The HTTP status a refused delivery answers with. */
export const webhookResponseStatus = (disposition: WebhookDisposition) => {
  switch (disposition.kind) {
    case "declined":
      return 202;
    case "rejected":
      return disposition.status;
    case "retry":
      return 500;
  }
};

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
export interface WebhookReceipt {
  readonly status?: string;
  readonly reason?: string;
}

/** The body of the 200 a processed delivery answers with. */
export const webhookReceiptBody = (receipt: WebhookReceipt) => ({
  message: "Webhook received",
  status: receipt.status,
  reason: receipt.reason,
});

const logAtSeverity = {
  warning: Effect.logWarning,
  error: Effect.logError,
  fatal: Effect.logFatal,
} satisfies Record<
  WebhookFailureSeverity,
  (...message: readonly unknown[]) => Effect.Effect<void>
>;

/**
 * Logs a refused delivery at its severity, warns when the provider will
 * retry, and returns the status and body its response carries. JSON drops
 * the body fields a refusal leaves undefined.
 */
export const reportWebhookRefusal = Effect.fn("webhookRoute.respondToRefusal")(
  function* (refusal: WebhookRefusal) {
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

    return {
      status: webhookResponseStatus(disposition),
      body: {
        error: refusal.publicMessage ?? "Webhook processing failed",
        code: refusal.codeVisibility === "logs-only" ? undefined : code,
        message: refusal.publicDetail,
      },
    };
  }
);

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

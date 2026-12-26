import { ProviderRetryPolicy } from "@deskohub/provider-request";
import { Duration } from "effect";

/**
 * Nexi reads and contract deactivation retry transient failures with a
 * jittered exponential backoff from 100 ms, at most three times. Hosted
 * payment page creation has no idempotency key, so it runs once.
 */
export const nexiRetryPolicy = ProviderRetryPolicy.make({
  label: "Nexi",
  baseDelay: "100 millis",
  maxRetries: 3,
});

/**
 * An order lookup no customer waits on retries for about 13 seconds, longer
 * than most of the short spells in which Nexi answers every request with 503.
 */
export const nexiPatientRetryPolicy = ProviderRetryPolicy.make({
  label: "Nexi patient lookup",
  baseDelay: "100 millis",
  maxRetries: 7,
});

/** The longest `Retry-After` a patient lookup waits out. */
export const nexiPatientLookupMaxRequestedDelay = Duration.seconds(20);

/**
 * Bounds a patient lookup, retries included. Where the per-attempt timeout is
 * long, as against the Nexi sandbox, it still allows what an ordinary lookup
 * may take.
 */
export const getNexiPatientLookupDeadline = (apiTimeout: Duration.Input) =>
  Duration.max(
    Duration.seconds(30),
    getNexiRequestWorstCaseDuration(apiTimeout)
  );

/** The Nexi request policy of a deployment's per-attempt timeout. */
export const getNexiRequestPolicy = (apiTimeout: Duration.Input) =>
  nexiRetryPolicy.withAttemptTimeout(apiTimeout);

/**
 * The longest a retried Nexi request without its own deadline can take when
 * every attempt times out: the first attempt and each retry wait up to
 * `apiTimeout`, with the jittered exponential backoff between them.
 */
export const getNexiRequestWorstCaseDuration = (apiTimeout: Duration.Input) =>
  getNexiRequestPolicy(apiTimeout).worstCase.retried;

import * as Monitoring from "@alchemy.run/gcp/Monitoring";
import * as Provider from "alchemy/Provider";
import * as Clock from "effect/Clock";
import * as Data from "effect/Data";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Ref from "effect/Ref";
import * as Schedule from "effect/Schedule";

/**
 * How long alert policy reconciliation waits for a newly created Cloud
 * Logging logs-based metric to become visible to Cloud Monitoring.
 */
export interface LogMetricVisibilityPolicy {
  /** First delay after the initial attempt fails with a pending log metric. */
  readonly initialDelay: Duration.Duration;
  /** Upper cap on the exponential backoff between retries. */
  readonly maxDelay: Duration.Duration;
  /** Maximum elapsed wait before giving up on metric visibility. */
  readonly budget: Duration.Duration;
}

/**
 * Cloud Monitoring documents up to 10 minutes before a newly created
 * logs-based metric becomes visible to alert policy validation. Retrying with
 * capped exponential backoff up to 12 minutes covers that propagation window
 * with margin while bounding alerts that reference a metric that is never
 * created. Already-visible metrics succeed on the first attempt with no delay.
 */
export const defaultLogMetricVisibilityPolicy: LogMetricVisibilityPolicy = {
  initialDelay: Duration.seconds(2),
  maxDelay: Duration.seconds(15),
  budget: Duration.minutes(12),
};

/**
 * Cloud Monitoring still reported a referenced logs-based metric as not found
 * after the bounded visibility wait expired.
 */
export class AlertPolicyMetricNotVisible extends Data.TaggedError(
  "AlertPolicyMetricNotVisible"
)<{
  readonly id: string;
  readonly attempts: number;
  readonly elapsed: Duration.Duration;
  readonly budget: Duration.Duration;
  readonly reason: string;
}> {
  override get message() {
    return `Alert policy ${this.id}: referenced log-based metric was still not visible to Cloud Monitoring after ${Duration.format(this.elapsed)} (${this.attempts} attempts, ${Duration.format(this.budget)} limit). Confirm the metric is declared and its metricId matches the alert filter; last Cloud Monitoring error: ${this.reason}`;
  }
}

/**
 * Matches only Cloud Monitoring's `NotFound` when an alert policy references a
 * user logs-based metric (`logging.googleapis.com/user/...`) that Cloud
 * Monitoring does not see yet. Every other `NotFound` (missing notification
 * channel, alert policy, project, or built-in metric) and every other error
 * returns false so it fails immediately.
 */
export const isPendingLogMetricNotFound = (
  error: Provider.ProviderError
): boolean =>
  error._tag === "NotFound" &&
  error.message !== undefined &&
  /cannot find metric\(s\) that match type/i.test(error.message) &&
  error.message.includes("logging.googleapis.com/user/");

const metricVisibilitySchedule = (
  id: string,
  policy: LogMetricVisibilityPolicy
) => {
  const budgetMs = Duration.toMillis(policy.budget);
  return Schedule.min([
    Schedule.exponential(policy.initialDelay),
    Schedule.spaced(policy.maxDelay),
  ]).pipe(
    Schedule.setInputType<Provider.ProviderError>(),
    Schedule.while(
      ({ input, elapsed, duration }) =>
        isPendingLogMetricNotFound(input) &&
        elapsed + Duration.toMillis(duration) <= budgetMs
    ),
    Schedule.tap(({ attempt, duration, elapsed }) =>
      Effect.logInfo(
        `Alert policy ${id}: log-based metric not yet visible to Cloud Monitoring (attempt ${attempt}, elapsed ${Duration.format(Duration.millis(elapsed))}); retrying in ${Duration.format(duration)}`
      )
    )
  );
};

/**
 * Wraps an AlertPolicy provider so `reconcile` retries only Cloud Monitoring's
 * pending logs-based metric `NotFound` within a bounded schedule. Already
 * visible metrics succeed on the first attempt with no delay, and every other
 * failure surfaces immediately.
 */
export const withLogMetricVisibilityRetry = (
  base: Provider.ProviderService<Monitoring.AlertPolicy>,
  policy: LogMetricVisibilityPolicy = defaultLogMetricVisibilityPolicy
): Provider.ProviderService<Monitoring.AlertPolicy> => ({
  ...base,
  reconcile: Effect.fnUntraced(function* (input) {
    const startedAt = yield* Clock.currentTimeMillis;
    const attempts = yield* Ref.make(0);
    const attempt = Ref.update(attempts, (count) => count + 1).pipe(
      Effect.andThen(base.reconcile(input))
    );
    return yield* attempt.pipe(
      Effect.retry(metricVisibilitySchedule(input.id, policy)),
      Effect.catchIf(
        isPendingLogMetricNotFound,
        Effect.fnUntraced(function* (error) {
          const now = yield* Clock.currentTimeMillis;
          const count = yield* Ref.get(attempts);
          return yield* new AlertPolicyMetricNotVisible({
            id: input.id,
            attempts: count,
            elapsed: Duration.millis(Math.max(0, now - startedAt)),
            budget: policy.budget,
            reason: error.message ?? "NotFound",
          });
        })
      )
    );
  }),
});

/**
 * Workspace's Cloud Monitoring alert policy provider. Registered directly on
 * the stack so Alchemy resolves it ahead of `GCP.providers()`'s collection
 * entry for every `GCP.Monitoring.AlertPolicy`, adding bounded waiting for
 * newly created logs-based metrics across every present and future alert
 * policy.
 */
export const alertPolicyProviders = Provider.effect(
  Monitoring.AlertPolicy,
  Effect.map(Monitoring.AlertPolicy.Provider, (base) =>
    withLogMetricVisibilityRetry(base, defaultLogMetricVisibilityPolicy)
  )
).pipe(Layer.provide(Monitoring.AlertPolicyProvider()));

import { Context, Duration, Effect, Layer, Result } from "effect";
import { WorkspaceDatabase } from "../../../../db/database.service";
import type { FioAccountHealthStatus } from "../../../../db/schema/fio-account-polls";
import { QrPaymentRepository } from "../repositories/qr-payment.repository";
import { FioAccountPollRepository } from "./fio-account-poll.repository";
import { FioAccounts } from "./fio-accounts.service";
import { FioMovements } from "./fio-movements.service";

export const fioHealthHealthyTtlMs = 15 * 60 * 1000;
export const fioHealthUnhealthyTtlMs = 5 * 60 * 1000;
export const fioHealthProbeTimeout = Duration.seconds(4);
export const fioHealthReadCooldownSeconds = 35;

interface CachedHealthInput {
  readonly healthStatus: FioAccountHealthStatus | null;
  readonly healthCheckedAt: Date | null;
}

const cachedHealthDecision = (
  poll: CachedHealthInput | undefined,
  now: Temporal.Instant
): boolean | undefined => {
  if (!poll?.healthStatus || !poll.healthCheckedAt) return undefined;
  const ageMs = now.epochMilliseconds - poll.healthCheckedAt.getTime();
  if (poll.healthStatus === "healthy") {
    return ageMs < fioHealthHealthyTtlMs ? true : undefined;
  }
  return ageMs < fioHealthUnhealthyTtlMs ? false : undefined;
};

interface IFioAccountHealth {
  /**
   * Returns whether Fio is currently healthy enough to offer QR bank transfers
   * for `accountKey`. Uses a debounced DB-cached health decision and probes Fio
   * at most once per cooldown window with a short timeout, failing closed on
   * provider or database errors.
   */
  readonly isAccountHealthy: (accountKey: string) => Effect.Effect<boolean>;
}

export class FioAccountHealth extends Context.Service<
  FioAccountHealth,
  IFioAccountHealth
>()("FioAccountHealth") {
  static Default = Layer.effect(
    this,
    Effect.gen(function* () {
      const database = yield* WorkspaceDatabase;
      const { transaction } = database;
      const accounts = yield* FioAccounts;
      const polls = yield* FioAccountPollRepository;
      const attempts = yield* QrPaymentRepository;
      const provider = yield* FioMovements;

      const claimProbe = Effect.fn("FioAccountHealth.claimProbe")(function* (
        accountKey: string
      ) {
        return yield* transaction(
          Effect.gen(function* () {
            yield* polls.initialize(accountKey);
            const poll = yield* polls.lockIfAvailable(accountKey);
            if (!poll) {
              return { _tag: "Skip" as const, healthy: false };
            }
            const now = yield* polls.currentTime(accountKey);
            const cached = cachedHealthDecision(poll, now);
            if (cached !== undefined) {
              return { _tag: "Skip" as const, healthy: cached };
            }
            if (
              poll.readNotBefore &&
              poll.readNotBefore.getTime() > now.epochMilliseconds
            ) {
              // Another Fio read (live poll or concurrent probe) holds the
              // cooldown window; fail closed rather than colliding with Fio's
              // 30-second per-token rate limit.
              return { _tag: "Skip" as const, healthy: false };
            }

            const today = now
              .toZonedDateTimeISO("Europe/Prague")
              .toPlainDate()
              .toString();
            const refreshFirstDemandDate =
              poll.coveredThrough === null &&
              poll.deliveryId === null &&
              !(yield* attempts.hasPayableAttempts(accountKey));

            yield* polls.update(accountKey, {
              ...(refreshFirstDemandDate && { firstDemandDate: today }),
              readNotBefore: new Date(
                now.add({
                  seconds: fioHealthReadCooldownSeconds,
                }).epochMilliseconds
              ),
            });

            return { _tag: "Probe" as const, today };
          })
        );
      });

      const recordProbeOutcome = Effect.fn(
        "FioAccountHealth.recordProbeOutcome"
      )(function* (accountKey: string, status: FioAccountHealthStatus) {
        yield* transaction(
          Effect.gen(function* () {
            const poll = yield* polls.lock(accountKey);
            if (!poll) return;
            const now = yield* polls.currentTime(accountKey);
            if (
              poll.healthCheckedAt &&
              poll.healthCheckedAt.getTime() > now.epochMilliseconds
            ) {
              return;
            }
            yield* polls.update(accountKey, {
              healthStatus: status,
              healthCheckedAt: new Date(now.epochMilliseconds),
              ...(status === "healthy" && { consecutivePollFailures: 0 }),
            });
          })
        );
      });

      const checkAccount = Effect.fn("FioAccountHealth.isAccountHealthy")(
        function* (accountKey: string) {
          const receivingAccount = accounts.getReceivingAccount(accountKey);
          if (!receivingAccount) return false;

          const snapshot = yield* polls
            .readHealthSnapshot(accountKey)
            .pipe(Effect.provideService(WorkspaceDatabase, database));
          const cached = cachedHealthDecision(snapshot.poll, snapshot.now);
          if (cached !== undefined) return cached;

          const claim = yield* claimProbe(accountKey);
          if (claim._tag === "Skip") return claim.healthy;

          const outcome = yield* provider
            .readPeriod({
              account: receivingAccount.account,
              readToken: receivingAccount.readToken,
              from: claim.today,
              to: claim.today,
              timeout: fioHealthProbeTimeout,
            })
            .pipe(Effect.result);

          if (Result.isSuccess(outcome)) {
            yield* recordProbeOutcome(accountKey, "healthy");
            return true;
          }

          const failure = outcome.failure;
          yield* Effect.logError(
            "Fio API health check failed; withholding QR payments until Fio recovers."
          ).pipe(
            Effect.annotateLogs({
              event: "fio_health_check_failed",
              failureTag: failure._tag,
              ...("reason" in failure && { failureReason: failure.reason }),
              ...("httpStatus" in failure &&
                failure.httpStatus !== undefined && {
                  httpStatus: failure.httpStatus,
                }),
            })
          );
          yield* recordProbeOutcome(accountKey, "unhealthy");
          return false;
        }
      );

      return {
        isAccountHealthy: (accountKey) =>
          checkAccount(accountKey).pipe(
            Effect.catch((error) =>
              Effect.logWarning(
                "Fio API health check could not read or record health state; withholding QR payments."
              ).pipe(
                Effect.annotateLogs({
                  event: "fio_health_check_unavailable",
                  errorTag: error._tag,
                }),
                Effect.as(false)
              )
            )
          ),
      };
    })
  );

  static Live = this.Default.pipe(
    Layer.provide(
      Layer.mergeAll(
        WorkspaceDatabase.Default,
        FioAccounts.Default,
        FioAccountPollRepository.Default,
        QrPaymentRepository.Default.pipe(
          Layer.provide(WorkspaceDatabase.Default)
        ),
        FioMovements.Live
      )
    )
  );
}

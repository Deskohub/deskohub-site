import {
  type IPostHogPersonsService,
  type PostHogPersonsWriteFailure,
  postHogPersonsFailureLogFields,
} from "@deskohub/analytics-posthog/persons";
import type { CustomerAccountId } from "@deskohub/workspace-domain/features/account/customer-account";
import { getPostHogAccountDistinctId } from "@deskohub/workspace-domain/features/account/posthog-account-distinct-id";
import { currentInstant } from "@deskohub/workspace-domain/shared/utils/temporal";
import { Clock, Context, Duration, Effect, Layer, Option } from "effect";
import {
  AnalyticsConsentLedger,
  type AnalyticsConsentUnavailable,
} from "../../legal/backend/analytics-consent-ledger";
import {
  type PersonAnonymisationClaim,
  PersonAnonymisationRequests,
  type PersonAnonymisationRequestsUnavailable,
} from "./person-anonymisation-requests.repository";
import {
  configuredPostHogPersons,
  logPersonDeletion,
} from "./posthog-person-deletion";

/** Why a run stopped while requests were still due: PostHog refused them all. */
type PersonAnonymisationStop = "rate-limited" | "unauthorized";

/** What one run did. It names no account. */
export type PersonAnonymisationRun =
  | {
      /** No PostHog person privacy key, so every request stays waiting. */
      readonly outcome: "not-configured";
      readonly waiting: number;
    }
  | {
      readonly outcome: "ran";
      readonly deleted: number;
      /** PostHog held no person, as after an earlier deletion. */
      readonly absent: number;
      /** The account consented again, so its person stays. */
      readonly kept: number;
      /** Left for a later run. */
      readonly failed: number;
      readonly waiting: number;
      readonly stoppedBy?: PersonAnonymisationStop;
    };

/** How one attempt ended. Only `failed` and a stop leave the request waiting. */
type AttemptOutcome =
  | "deleted"
  | "absent"
  | "kept"
  | "failed"
  | PersonAnonymisationStop;

/**
 * A run starts no further attempt after this long. With the longest attempt
 * it stays inside Cloud Scheduler's 300-second deadline.
 */
const startAttemptsFor = Duration.minutes(3);

/** The longest one attempt may take, ledger reads and retries included. */
export const personAnonymisationAttemptBudget = Duration.minutes(1);

/** The failed attempt from which a request is logged as an error. */
const heldUpFromAttempt = 5;

interface IPersonAnonymisationWorker {
  /**
   * Deletes the PostHog person of up to `limit` accounts whose anonymisation
   * is due, and keeps their events. Safe to repeat and to overlap.
   */
  readonly run: (input: {
    readonly limit: number;
  }) => Effect.Effect<
    PersonAnonymisationRun,
    PersonAnonymisationRequestsUnavailable
  >;
}

/**
 * Carries out the anonymisation that account deletion and an analytics
 * opt-out record. An account is deleted for good, so its person always goes;
 * a live account's person goes only while its current analytics decision is a
 * withdrawal, read again before every request to PostHog.
 */
export class PersonAnonymisationWorker extends Context.Service<
  PersonAnonymisationWorker,
  IPersonAnonymisationWorker
>()("@deskohub-workspace/account/PersonAnonymisationWorker") {
  static Default = Layer.effect(
    this,
    Effect.gen(function* () {
      const requests = yield* PersonAnonymisationRequests;
      const ledger = yield* AnalyticsConsentLedger;
      const persons = yield* configuredPostHogPersons;

      const personMustGo = Effect.fnUntraced(function* (
        accountId: CustomerAccountId
      ): Effect.fn.Return<
        boolean,
        AnalyticsConsentUnavailable | PersonAnonymisationRequestsUnavailable
      > {
        if (yield* requests.isAccountDeleted(accountId)) return true;
        const current = yield* ledger.currentDecision(accountId);
        return Option.exists(
          current,
          ({ decision }) => decision === "withdraw"
        );
      });

      const attempt = Effect.fnUntraced(function* (
        service: IPostHogPersonsService,
        claim: PersonAnonymisationClaim
      ) {
        const mustGo = personMustGo(claim.accountId);
        const deletion = yield* service.deletePersonKeepingEvents({
          distinctId: getPostHogAccountDistinctId(claim.accountId),
          // An unreadable account proves nothing, so nothing is sent.
          proceed: mustGo.pipe(Effect.orElseSucceed(() => false)),
        });
        // Nothing was sent. Only an account that reads as consenting settles
        // its request; any other answer leaves it for a later run.
        if (deletion === "skipped" && (yield* mustGo)) return "failed";
        yield* requests.finish(claim);
        yield* logPersonDeletion(deletion);
        return deletion === "skipped" ? "kept" : deletion;
      });

      const attemptOnce = (
        service: IPostHogPersonsService,
        claim: PersonAnonymisationClaim
      ) =>
        attempt(service, claim).pipe(
          Effect.timeoutOrElse({
            duration: personAnonymisationAttemptBudget,
            orElse: () => Effect.succeed("failed" as const),
          }),
          Effect.catchTags({
            PostHogPersonsUnavailable: answerProviderFailure,
            PostHogPersonsRejected: answerProviderFailure,
            PostHogPersonsUncertain: answerProviderFailure,
            AnalyticsConsentUnavailable: () =>
              Effect.succeed("failed" as const),
          }),
          Effect.tap((outcome: AttemptOutcome) =>
            isUnfinished(outcome)
              ? logUnfinished(outcome, claim.attemptCount)
              : Effect.void
          )
        );

      const run = Effect.fn("PersonAnonymisationWorker.run")(function* ({
        limit,
      }: {
        readonly limit: number;
      }): Effect.fn.Return<
        PersonAnonymisationRun,
        PersonAnonymisationRequestsUnavailable
      > {
        if (Option.isNone(persons)) {
          const waiting = yield* requests.countWaiting;
          if (waiting > 0) {
            yield* Effect.logWarning(
              "PostHog person anonymisation is waiting: no person privacy key is configured.",
              { code: "posthog_person_anonymisation_unavailable", waiting }
            );
          }
          return { outcome: "not-configured", waiting };
        }

        const startedAt = yield* Clock.currentTimeMillis;
        const outcomes: AttemptOutcome[] = [];
        let stoppedBy: PersonAnonymisationStop | undefined;
        while (
          stoppedBy === undefined &&
          outcomes.length < limit &&
          (yield* Clock.currentTimeMillis) - startedAt <
            Duration.toMillis(startAttemptsFor)
        ) {
          const claim = yield* requests.claimNext(yield* currentInstant);
          if (Option.isNone(claim)) break;
          const outcome = yield* attemptOnce(persons.value, claim.value);
          outcomes.push(outcome);
          if (outcome === "rate-limited" || outcome === "unauthorized") {
            stoppedBy = outcome;
          }
        }

        const ended = (...as: readonly AttemptOutcome[]) =>
          outcomes.filter((outcome) => as.includes(outcome)).length;
        return {
          outcome: "ran",
          deleted: ended("deleted"),
          absent: ended("absent"),
          kept: ended("kept"),
          failed: ended("failed", "rate-limited", "unauthorized"),
          waiting: yield* requests.countWaiting,
          ...(stoppedBy && { stoppedBy }),
        };
      });

      return { run } satisfies IPersonAnonymisationWorker;
    })
  );
}

/**
 * Every failed deletion is repeated, one that may have applied included: the
 * repeat then finds no person. A refused key or a rate limit meets every
 * other request too, so it also ends the run.
 */
const answerProviderFailure = (failure: PostHogPersonsWriteFailure) =>
  Effect.logWarning("PostHog person anonymisation failed; it is repeated.", {
    code: "posthog_person_anonymisation_failed",
    ...postHogPersonsFailureLogFields(failure),
  }).pipe(
    Effect.as(
      failure.reason === "rate-limited" || failure.reason === "unauthorized"
        ? failure.reason
        : ("failed" as const)
    )
  );

type UnfinishedOutcome = "failed" | PersonAnonymisationStop;

const isUnfinished = (outcome: AttemptOutcome): outcome is UnfinishedOutcome =>
  outcome === "failed" ||
  outcome === "rate-limited" ||
  outcome === "unauthorized";

const logUnfinished = (outcome: UnfinishedOutcome, attemptCount: number) =>
  attemptCount >= heldUpFromAttempt
    ? Effect.logError("PostHog person anonymisation is held up.", {
        code: "posthog_person_anonymisation_held_up",
        outcome,
        attemptCount,
      })
    : Effect.logWarning("PostHog person anonymisation waits for a later run.", {
        code: "posthog_person_anonymisation_waiting",
        outcome,
        attemptCount,
      });

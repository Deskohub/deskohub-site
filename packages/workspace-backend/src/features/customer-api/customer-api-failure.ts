import {
  CustomerAccountLinkRequired,
  CustomerFeatureUnavailable,
  CustomerSavedPaymentMethodsUnavailable,
  CustomerServiceUnavailable,
  CustomerSessionRequired,
} from "@deskohub/workspace-customer-api";
import {
  CustomerAccountAccessError,
  type CustomerAccountLinkFailure,
} from "@deskohub/workspace-domain/features/account/customer-account";
import { Effect, Match, Predicate } from "effect";
import { AccountFeatureWithheldError } from "../account/backend/account-feature-withheld";

/** The account public errors an account access failure answers with. */
export type CustomerAccountApiFailure =
  | CustomerSessionRequired
  | CustomerAccountLinkRequired
  | CustomerServiceUnavailable;

const linkRequiredReason = (
  linkReason: CustomerAccountLinkFailure | undefined
): CustomerAccountLinkRequired["reason"] =>
  Match.value(linkReason).pipe(
    Match.when("deletion-requested", () => "deletion-pending" as const),
    Match.whenOr(
      "ambiguous",
      "unusable",
      "claimed",
      () => "support-required" as const
    ),
    Match.whenOr("not-found", undefined, () => "profile-missing" as const),
    Match.exhaustive
  );

/**
 * The public error an account access failure answers with: a session that
 * is gone asks to sign in again, an account without a usable Dotypos
 * profile says why, and every other failure is unavailable.
 */
export const accountAccessApiFailure = (
  failure: CustomerAccountAccessError
): CustomerAccountApiFailure =>
  Match.value(failure.reason).pipe(
    Match.whenOr(
      "unauthenticated",
      "unverified-email",
      () => new CustomerSessionRequired()
    ),
    Match.when(
      "link-required",
      () =>
        new CustomerAccountLinkRequired({
          reason: linkRequiredReason(failure.linkReason),
        })
    ),
    Match.whenOr(
      "not-configured",
      "unavailable",
      () => new CustomerServiceUnavailable()
    ),
    Match.exhaustive
  );

/**
 * The public errors an endpoint's failures answer with: the account access
 * errors, and `CustomerFeatureUnavailable` for an endpoint whose operation
 * can withhold its feature.
 */
export type CustomerApiFailure<E> =
  | CustomerAccountApiFailure
  | WithheldFeatureAnswer<E>
  | PossibleFailureAnswer<
      Extract<E, CustomerSavedPaymentMethodsUnavailable>,
      CustomerSavedPaymentMethodsUnavailable
    >;

/**
 * `Answer` when a failure of type `Failure` can occur, and nothing when it
 * can't: an endpoint answers only the failures its operation can fail with.
 */
export type PossibleFailureAnswer<Failure, Answer> = [Failure] extends [never]
  ? never
  : Answer;

/**
 * Answers a failure that occurred with `answer`. A failure value proves its
 * type can occur, which TypeScript can't derive for a generic type.
 */
export function answerOccurredFailure<Failure, Answer>(
  failure: Failure,
  answer: Answer
): PossibleFailureAnswer<Failure, Answer>;
export function answerOccurredFailure<Failure, Answer>(
  _failure: Failure,
  answer: Answer
): Answer {
  return answer;
}

type WithheldFeatureAnswer<E> = PossibleFailureAnswer<
  Extract<E, AccountFeatureWithheldError>,
  CustomerFeatureUnavailable
>;

/**
 * Whether the failure is a withheld feature. `E` must be the operation's own
 * failure union, as every caller passes it: for a wider `E`, such as
 * `unknown`, `Extract` is `never`.
 */
const isFeatureWithheld = <E>(
  failure: E
): failure is Extract<E, AccountFeatureWithheldError> =>
  failure instanceof AccountFeatureWithheldError;

const isSavedPaymentMethodsUnavailable = <E>(
  failure: E
): failure is Extract<E, CustomerSavedPaymentMethodsUnavailable> =>
  failure instanceof CustomerSavedPaymentMethodsUnavailable;

type FailureAnswer<E> = {
  readonly answer: CustomerApiFailure<E>;
  /** The fixed codes the failure's log carries; never a raw cause. */
  readonly codes: Readonly<Record<string, string>>;
};

const answerFailure = <E>(failure: E): FailureAnswer<E> => {
  if (isSavedPaymentMethodsUnavailable(failure)) {
    return {
      answer: answerOccurredFailure(failure, failure),
      codes: { feature: "saved_payment_methods" },
    };
  }
  if (failure instanceof CustomerAccountAccessError) {
    return {
      answer: accountAccessApiFailure(failure),
      codes: {
        reason: failure.reason,
        ...(failure.linkReason && { linkReason: failure.linkReason }),
        ...(failure.cause && { failureCode: failure.cause.code }),
        ...(failure.diagnostic && { diagnostic: failure.diagnostic }),
      },
    };
  }
  if (isFeatureWithheld(failure)) {
    return {
      // Only an operation that can withhold its feature fails this way.
      answer: answerOccurredFailure(
        failure,
        new CustomerFeatureUnavailable({ feature: failure.feature })
      ),
      codes: { feature: failure.feature },
    };
  }
  return {
    answer: new CustomerServiceUnavailable(),
    codes:
      Predicate.hasProperty(failure, "_tag") && Predicate.isString(failure._tag)
        ? { failure: failure._tag }
        : {},
  };
};

/**
 * Answers an endpoint's failure with a fixed public error, logging only the
 * fixed codes it carries first: an account access failure as
 * `accountAccessApiFailure` maps it, a withheld feature as unavailable until
 * released, and anything else, such as an account service whose layer
 * couldn't be built, as unavailable. `E` must be the operation's own failure
 * union: for `unknown`, the answer type leaves a withheld feature's answer
 * out, though one can still occur.
 */
export const answerCustomerApiFailure =
  (operation: string) =>
  <A, E, R>(
    effect: Effect.Effect<A, E, R>
  ): Effect.Effect<A, CustomerApiFailure<E>, R> =>
    effect.pipe(
      Effect.catch((failure) => {
        const { answer, codes } = answerFailure(failure);
        return logFailedRequest(operation, answer._tag, codes).pipe(
          Effect.andThen(Effect.fail(answer))
        );
      })
    );

/**
 * The public errors of an endpoint that reads only the session, never the
 * account's Dotypos link.
 */
export type CustomerSessionApiFailure<E> =
  | CustomerSessionRequired
  | CustomerServiceUnavailable
  | WithheldFeatureAnswer<E>;

/**
 * Answers the failure of an endpoint that reads only the session, such as
 * its passkeys, like `answerCustomerApiFailure`. Such an operation can't
 * require the account's Dotypos link, so a link failure is unavailable.
 */
export const answerSessionApiFailure =
  (operation: string) =>
  <A, E, R>(
    effect: Effect.Effect<A, E, R>
  ): Effect.Effect<A, CustomerSessionApiFailure<E>, R> =>
    effect.pipe(
      Effect.catch((failure) => {
        const { answer, codes } = answerFailure(failure);
        const sessionAnswer: CustomerSessionApiFailure<E> =
          answer instanceof CustomerAccountLinkRequired ||
          answer instanceof CustomerSavedPaymentMethodsUnavailable
            ? new CustomerServiceUnavailable()
            : answer;
        return logFailedRequest(operation, sessionAnswer._tag, codes).pipe(
          Effect.andThen(Effect.fail(sessionAnswer))
        );
      })
    );

const logFailedRequest = (
  operation: string,
  answer: string,
  codes: Readonly<Record<string, string>>
) =>
  Effect.logWarning("Customer API request failed.").pipe(
    Effect.annotateLogs({ operation, answer, ...codes })
  );

/**
 * Answers unavailable for an operation outcome the client can only retry,
 * logging the operation and the outcome's fixed codes first.
 */
export const answerUnavailable = (
  operation: string,
  codes: Readonly<Record<string, string>>
) =>
  logFailedRequest(operation, "CustomerServiceUnavailable", codes).pipe(
    Effect.andThen(Effect.fail(new CustomerServiceUnavailable()))
  );

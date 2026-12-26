import { Cause, Effect, Option, Predicate } from "effect";
import { failuresAsDefects, isRecoverableCause } from "./recoverable-cause";
import { isRejectedToken } from "./sealed-state-error";

type Answer = { readonly _tag: string };

/**
 * Records why a call answers its client as unavailable. The cause is a field
 * of the record, not the logger's own cause argument: the Cloud Logging sink
 * prints that argument without error types, and the PostHog sink drops it.
 * The shared censor keeps types, codes and stack locations of every nested
 * cause, and no message.
 */
export const logUnavailableCause = <E>(answer: Answer, cause: Cause.Cause<E>) =>
  Effect.logError("RPC call answered as unavailable", {
    answer: answer._tag,
    cause,
  });

/**
 * Logs a failure the call answers with an ordinary value, such as a
 * `retryable` status, which `answer` names. The client sees no error then, so
 * this line is the only sign of it.
 */
export const logUnavailableFailure = <E>(answer: string, failure: E) =>
  logUnavailableCause({ _tag: answer }, Cause.fail(failure));

/**
 * Whether a refusal was worded over another failure, such as a provider's. A
 * rejected token's cause only says why the token didn't open.
 */
const hidesFailure = <E>(failure: E) =>
  Predicate.hasProperty(failure, "cause") &&
  failure.cause !== undefined &&
  !isRejectedToken(failure);

/** A refusal is no fault, so only the failure it hides is logged. */
const logRefusalOver = <E>(answer: Answer, failure: E, cause: Cause.Cause<E>) =>
  Effect.logWarning("RPC call refused over a failure", {
    answer: answer._tag,
    cause,
  }).pipe(
    Effect.when(Effect.succeed(Cause.hasDies(cause) || hidesFailure(failure)))
  );

/**
 * Answers a failed or crashed call with `unavailable`, after logging the
 * whole cause: the contract's error carries none, so this is the last place
 * that knows it. Interruption passes through.
 *
 * `refusal` words the failures the client can act on; it answers `undefined`
 * for any other. A refusal is no fault, so it is logged only, as a warning,
 * when it hides the failure behind it. Word a refusal here, not in a
 * `catchTag` before this: the worded error no longer has the cause.
 *
 * `mapAdministrationApiFailure` does the same for the administration HTTP API,
 * whose crashes its server answers. RPC handlers build every `…Unavailable`
 * answer here; the `no-unlogged-rpc-failures` lint rule rejects the common
 * ways to drop a failure instead.
 */
export const answerUnavailable =
  <E, Unavailable extends Answer, Refusal extends Answer = never>(
    unavailable: (failure: E | undefined) => Unavailable,
    refusal?: (failure: E) => Refusal | undefined
  ) =>
  <A, R>(
    self: Effect.Effect<A, E, R>
  ): Effect.Effect<A, Unavailable | Refusal, R> =>
    Effect.catchCause(
      self,
      (cause): Effect.Effect<never, Unavailable | Refusal> => {
        if (!isRecoverableCause(cause)) {
          return Effect.failCause(failuresAsDefects(cause));
        }
        const failure = Option.getOrUndefined(Cause.findErrorOption(cause));
        const refused = failure === undefined ? undefined : refusal?.(failure);
        if (failure === undefined || refused === undefined) {
          const answer = unavailable(failure);
          return Effect.andThen(
            logUnavailableCause(answer, cause),
            Effect.fail(answer)
          );
        }
        return Effect.andThen(
          logRefusalOver(refused, failure, cause),
          Effect.fail(refused)
        );
      }
    );

/**
 * `answerUnavailable` for a call whose client tells a crash apart from an
 * answer: a failure is logged and worded by `answer`, and a crash stays a
 * crash, which `CallerContextLive` logs for every call. `isRefusal` tells the
 * failures the client caused or can act on, which are logged as refusals.
 */
export const answerFailure =
  <E, Worded extends Answer>(
    answer: (failure: E) => Worded,
    isRefusal: (failure: E) => boolean = () => false
  ) =>
  <A, R>(self: Effect.Effect<A, E, R>): Effect.Effect<A, Worded, R> =>
    self.pipe(
      Effect.tapCause((cause) =>
        Option.match(Cause.findErrorOption(cause), {
          onNone: () => Effect.void,
          onSome: (failure) =>
            isRefusal(failure)
              ? logRefusalOver(answer(failure), failure, cause)
              : logUnavailableCause(answer(failure), cause),
        })
      ),
      Effect.mapError(answer)
    );

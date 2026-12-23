import { Cause, Effect, Option, Predicate } from "effect";
import { failuresAsDefects, isRecoverableCause } from "./recoverable-cause";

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

/** Whether a refusal was worded over another failure, such as a provider's. */
const hidesFailure = <E>(failure: E) =>
  Predicate.hasProperty(failure, "cause") && failure.cause !== undefined;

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
        if (refused === undefined) {
          const answer = unavailable(failure);
          return Effect.andThen(
            logUnavailableCause(answer, cause),
            Effect.fail(answer)
          );
        }
        return Effect.logWarning("RPC call refused over a failure", {
          answer: refused._tag,
          cause,
        }).pipe(
          Effect.when(
            Effect.succeed(Cause.hasDies(cause) || hidesFailure(failure))
          ),
          Effect.andThen(Effect.fail(refused))
        );
      }
    );

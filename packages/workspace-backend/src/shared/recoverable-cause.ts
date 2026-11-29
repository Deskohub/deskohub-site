import { Cause, Effect } from "effect";

export const isRecoverableCause = (cause: Cause.Cause<unknown>) =>
  !Cause.hasInterruptsOnly(cause);

export const failuresAsDefects = <E>(cause: Cause.Cause<E>) =>
  Cause.fromReasons<never>(
    cause.reasons.map((reason) =>
      Cause.isFailReason(reason) ? Cause.makeDieReason(reason.error) : reason
    )
  );

export const catchRecoverableCause =
  <B, R2>(
    onFailure: (cause: Cause.Cause<unknown>) => Effect.Effect<B, never, R2>,
    canRecover = isRecoverableCause
  ) =>
  <A, E, R>(
    self: Effect.Effect<A, E, R>
  ): Effect.Effect<A | B, never, R | R2> =>
    self.pipe(
      Effect.catchCause((cause) =>
        canRecover(cause)
          ? onFailure(cause)
          : Effect.failCause(failuresAsDefects(cause))
      )
    );

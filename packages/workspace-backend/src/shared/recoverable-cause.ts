import { ControlFlowPassthrough } from "@deskohub/workspace-domain/shared/backend/control-flow-passthrough";
import { Cause, Effect, Result } from "effect";

/** Whether a fallback may answer `cause`: it is not only interruption. */
export const isRecoverableCause = (cause: Cause.Cause<unknown>) =>
  !Cause.hasInterruptsOnly(cause);

/**
 * `cause` with each typed failure as a defect and every other reason, such as
 * interruption or host control flow beside it, kept as it was.
 */
export const failuresAsDefects = <E>(cause: Cause.Cause<E>) =>
  Cause.fromReasons<never>(
    cause.reasons.map((reason) =>
      Cause.isFailReason(reason) ? Cause.makeDieReason(reason.error) : reason
    )
  );

const causeFailures = (cause: Cause.Cause<unknown>) =>
  cause.reasons.flatMap((reason) => {
    if (Cause.isFailReason(reason)) return [reason.error];
    if (Cause.isDieReason(reason)) return [reason.defect];
    return [];
  });

/**
 * Answers every failure `canRecover` accepts, defects included, with
 * `onFailure`. Interruption and the host control flow `ControlFlowPassthrough`
 * finds propagate, with any typed failure beside them as a defect
 * (`failuresAsDefects`), so the result never fails.
 */
export const catchRecoverableCause =
  <B, R2>(
    onFailure: (cause: Cause.Cause<unknown>) => Effect.Effect<B, never, R2>,
    canRecover = isRecoverableCause
  ) =>
  <A, E, R>(
    self: Effect.Effect<A, E, R>
  ): Effect.Effect<A | B, never, R | R2> =>
    self.pipe(
      Effect.catchCause(
        Effect.fnUntraced(function* (cause) {
          const findControlFlow = yield* ControlFlowPassthrough;
          const carriesControlFlow = causeFailures(cause).some((failure) =>
            Result.isFailure(findControlFlow(failure))
          );
          return canRecover(cause) && !carriesControlFlow
            ? yield* onFailure(cause)
            : yield* Effect.failCause(failuresAsDefects(cause));
        })
      )
    );

import { Context, Effect, Result } from "effect";

/**
 * Finds host control flow a caught cause carries, such as a framework
 * redirect, which a recovering handler must let through. A failure holds the
 * control-flow error to pass on; a success means the cause holds none.
 */
type FindControlFlow = (cause: unknown) => Result.Result<void, unknown>;

const noControlFlow: FindControlFlow = () => Result.void;

/**
 * The host's control-flow probe. Backends with no such control flow use the
 * default, which finds none; a host whose framework signals through thrown
 * errors provides its own.
 */
export const ControlFlowPassthrough = Context.Reference<FindControlFlow>(
  "@deskohub/workspace-domain/ControlFlowPassthrough",
  { defaultValue: () => noControlFlow }
);

/**
 * `recover` as a catch handler that first lets host control flow in the
 * caught cause through as a defect, unrecovered.
 */
export const passControlFlowThrough = <A, E, R>(
  recover: (cause: unknown) => Effect.Effect<A, E, R>
) =>
  Effect.fnUntraced(function* (cause: unknown) {
    const findControlFlow = yield* ControlFlowPassthrough;
    const controlFlow = findControlFlow(cause);
    return Result.isFailure(controlFlow)
      ? yield* Effect.die(controlFlow.failure)
      : yield* recover(cause);
  });

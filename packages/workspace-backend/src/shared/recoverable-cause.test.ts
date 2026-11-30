import { describe, expect, test } from "bun:test";
import { ControlFlowPassthrough } from "@deskohub/workspace-domain/shared/backend/control-flow-passthrough";
import { Cause, Effect, Exit, Result } from "effect";
import { canRecoverFrom, catchRecoverableCause } from "./recoverable-cause";

class HostRedirect {
  readonly _tag = "HostRedirect";
}

const recover = catchRecoverableCause(() => Effect.succeed("fallback"));

const findHostRedirect = (cause: unknown) =>
  cause instanceof HostRedirect ? Result.fail(cause) : Result.void;

describe("catchRecoverableCause", () => {
  test("answers typed failures and defects", async () => {
    for (const cause of [
      Cause.fail("broken"),
      Cause.die(new Error("crashed")),
    ]) {
      await expect(
        Effect.runPromise(Effect.failCause(cause).pipe(recover))
      ).resolves.toBe("fallback");
    }
  });

  test("answers host control flow when no passthrough is provided", async () => {
    await expect(
      Effect.runPromise(Effect.die(new HostRedirect()).pipe(recover))
    ).resolves.toBe("fallback");
  });

  test("lets interruption through", async () => {
    const exit = await Effect.runPromiseExit(Effect.interrupt.pipe(recover));

    expect(Exit.isFailure(exit) && Cause.hasInterruptsOnly(exit.cause)).toBe(
      true
    );
  });

  test("lets control flow the passthrough finds through, failures beside it as defects", async () => {
    const redirect = new HostRedirect();
    const exit = await Effect.runPromiseExit(
      Effect.failCause(
        Cause.combine(Cause.fail("broken"), Cause.die(redirect))
      ).pipe(
        recover,
        Effect.provideService(ControlFlowPassthrough, findHostRedirect)
      )
    );

    expect(Exit.isFailure(exit)).toBe(true);
    if (Exit.isFailure(exit)) {
      expect(Cause.hasFails(exit.cause)).toBe(false);
      expect(
        exit.cause.reasons.some(
          (reason) => Cause.isDieReason(reason) && reason.defect === redirect
        )
      ).toBe(true);
    }
  });

  test("lets control flow carried as a typed failure through", async () => {
    const exit = await Effect.runPromiseExit(
      Effect.fail(new HostRedirect()).pipe(
        recover,
        Effect.provideService(ControlFlowPassthrough, findHostRedirect)
      )
    );

    expect(Exit.isFailure(exit) && !Cause.hasFails(exit.cause)).toBe(true);
  });

  test("still answers ordinary failures under a passthrough", async () => {
    await expect(
      Effect.runPromise(
        Effect.fail("broken").pipe(
          recover,
          Effect.provideService(ControlFlowPassthrough, findHostRedirect)
        )
      )
    ).resolves.toBe("fallback");
  });
});

describe("canRecoverFrom", () => {
  const withHostRedirects = Effect.provideService(
    ControlFlowPassthrough,
    findHostRedirect
  );

  test("accepts failures without host control flow", async () => {
    await expect(
      Effect.runPromise(
        canRecoverFrom(Cause.fail("broken")).pipe(withHostRedirects)
      )
    ).resolves.toBe(true);
  });

  test("rejects interruption and host control flow", async () => {
    for (const cause of [
      Cause.interrupt(),
      Cause.combine(Cause.fail("broken"), Cause.die(new HostRedirect())),
      Cause.fail(new HostRedirect()),
    ]) {
      await expect(
        Effect.runPromise(canRecoverFrom(cause).pipe(withHostRedirects))
      ).resolves.toBe(false);
    }
  });
});

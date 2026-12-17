import { expect, jest, test } from "bun:test";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import { removeOnce } from "./preview-leaf-retirement";

test("a provider timeout invalidates the lease callback and never clears or retries a leaf", async () => {
  const started = Promise.withResolvers<() => Promise<boolean>>();
  const provider = Promise.withResolvers<boolean>();
  let calls = 0;
  let owned = 0;
  let settled = false;
  const writes: string[] = [];
  const id = "PreviewRegistry";
  const remove = removeOnce(
    {
      id,
      type: "GCP.ArtifactRegistry.Repository",
      props: {},
      attributes: () => true,
    },
    {
      ownsRemoval: () =>
        Effect.sync(() => {
          owned++;
          return true;
        }),
      confirmRemoval: () =>
        Effect.sync(() => {
          writes.push("confirmed");
          return true;
        }),
      confirmed: () => undefined,
    },
    (held) => {
      jest.useFakeTimers();
      calls++;
      started.resolve(held);
      return provider.promise;
    },
    Effect.sync(() => {
      writes.push("absent");
      return true;
    })
  );
  const call = { id, fqn: id, olds: {}, output: {}, bindings: [] };
  try {
    const pending = Effect.runPromiseExit(remove(call)).then((exit) => {
      settled = true;
      return exit;
    });
    const held = await started.promise;
    expect(await held()).toBe(true);
    jest.advanceTimersByTime(11 * 60 * 1000 - 1);
    await Promise.resolve();
    expect(settled).toBe(false);
    jest.advanceTimersByTime(1);
    expect(Exit.isFailure(await pending)).toBe(true);
    jest.useRealTimers();
    const checks = owned;
    provider.resolve(true);
    expect(await held()).toBe(false);
    expect(Exit.isFailure(await Effect.runPromiseExit(remove(call)))).toBe(
      true
    );
    expect(owned).toBe(checks);
    expect(writes).toEqual([]);
    expect(calls).toBe(1);
  } finally {
    jest.useRealTimers();
    provider.resolve(false);
  }
});

import { describe, expect, test } from "bun:test";
import { join } from "node:path";
import { Cause, Config, ConfigProvider, Data, Effect } from "effect";
import { censorLogValue } from "./censorship";
import { CENSORED_LOG_VALUE } from "./log-classification";

test("ignores a stack accessor that other code defined", () => {
  let calls = 0;
  const error = new Error("private");
  Object.defineProperty(error, "stack", {
    get: () => {
      calls += 1;
      return "Error: private\n    at customFrame (file:///custom.js:1:1)";
    },
  });

  expect(censorLogValue(error)).toEqual({
    errorType: "Error",
    message: CENSORED_LOG_VALUE,
  });
  expect(calls).toBe(0);
});

class ProviderFailure extends Data.TaggedError("ProviderFailure")<{
  readonly cause: unknown;
}> {}

// Free text in keys the shared key list doesn't know, as providers send it.
const providerBody = {
  error: "Invalid customer Jana Synthetic",
  note: "Jana",
  code: 422,
  cause: { guest: "Synthetic", status: "rejected" },
};
const classifiedBody = { code: 422, cause: { status: "rejected" } };

test("keeps only what classifies a provider's body behind an error", () => {
  expect(
    censorLogValue(new ProviderFailure({ cause: providerBody }))
  ).toMatchObject({ _tag: "ProviderFailure", cause: classifiedBody });
  expect(
    JSON.stringify(censorLogValue(new ProviderFailure({ cause: providerBody })))
  ).not.toMatch(/Jana|Synthetic/);
  expect(censorLogValue(Cause.fail(providerBody))).toEqual(
    Cause.fail(classifiedBody)
  );
});

test("keeps a missing setting's error type as a failure, a defect and a field", async () => {
  const missing = await Effect.runPromise(
    Config.String("SYNTHETIC_SETTING").pipe(
      Effect.provide(ConfigProvider.layer(ConfigProvider.fromUnknown({}))),
      Effect.flip
    )
  );
  const type = expect.objectContaining({ _tag: "ConfigError" });

  expect(censorLogValue(Cause.fail(missing))).toMatchObject({
    reasons: [{ _tag: "Fail", error: type }],
  });
  expect(censorLogValue(Cause.die(missing))).toMatchObject({
    reasons: [{ _tag: "Die", defect: type }],
  });
  expect(censorLogValue({ cause: missing })).toEqual({ cause: type });
});

test("censors a cause that was censored before without losing its type", () => {
  const censored = censorLogValue(
    new AggregateError([new RangeError("private")], "private", {
      cause: new TypeError("private"),
    })
  );

  expect(
    censorLogValue(new ProviderFailure({ cause: censored }))
  ).toMatchObject({ cause: censored });
});

const node = Bun.which("node");

describe.skipIf(node === null)("under Node", () => {
  test("keeps the censored frames of the engine's own stack accessor", async () => {
    const child = Bun.spawn(
      [
        node ?? "node",
        join(import.meta.dir, "fixtures", "censorship.node-fixture.mjs"),
      ],
      { stdout: "pipe", stderr: "pipe" }
    );
    const [exitCode, output, errors] = await Promise.all([
      child.exited,
      new Response(child.stdout).text(),
      new Response(child.stderr).text(),
    ]);
    expect(exitCode, errors).toBe(0);

    const result = JSON.parse(output);
    expect(result.nativeStackIsAccessor).toBe(true);
    expect(result.native.stack).toStartWith(CENSORED_LOG_VALUE);
    expect(result.native.stack).toContain("censorship.node-fixture.mjs:");
    expect(result.native.stack).not.toContain("private-message");
    expect(result.custom).toEqual({
      errorType: "Error",
      message: CENSORED_LOG_VALUE,
    });
    expect(result.customGetterCalls).toBe(0);
  });
});

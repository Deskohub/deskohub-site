import { describe, expect, test } from "bun:test";
import { join } from "node:path";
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

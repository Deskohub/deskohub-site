import { describe, expect, spyOn, test } from "bun:test";
import { join } from "node:path";
import {
  InMemoryLogRecordExporter,
  LoggerProvider,
  SimpleLogRecordProcessor,
} from "@opentelemetry/sdk-logs";
import { Cause, Config, ConfigProvider, Data, Effect } from "effect";
import { censorLogValue } from "./censorship";
import { createWorkspaceLoggerLive } from "./cloud-logging";
import { CENSORED_LOG_VALUE, classifyErrorType } from "./log-classification";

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

const privateText = "Jana Synthetic";
const throwing = () => {
  throw new Error(privateText);
};
const makeError = (fields: PropertyDescriptorMap) =>
  Object.defineProperties(new Error(privateText), fields);
const revoked = () => {
  const { proxy, revoke } = Proxy.revocable({}, {});
  revoke();
  return proxy;
};

describe("a failure that can't be read as its type promises", () => {
  const wrongValues: readonly PropertyDescriptor[] = [
    { value: undefined },
    { value: null },
    { value: 5 },
    { value: { text: privateText } },
    { value: Symbol("synthetic") },
    { get: throwing },
  ];
  const errors = [
    "message",
    "name",
    "cause",
    "stack",
    "errors",
    "_tag",
  ].flatMap((field) =>
    wrongValues.map((value) => makeError({ [field]: value }))
  );

  test("still censors as an error", () => {
    for (const error of errors) {
      expect(censorLogValue(error)).toMatchObject({
        errorType: expect.anything(),
        message: CENSORED_LOG_VALUE,
      });
    }
  });

  test("keeps what classifies an error without a message", () => {
    expect(
      censorLogValue(
        makeError({
          message: { value: undefined },
          statusCode: { value: 503 },
        })
      )
    ).toMatchObject({ errorType: "Error", statusCode: 503 });
  });

  test("costs a record only the value that can't be read", () => {
    expect(
      censorLogValue({
        broken: revoked(),
        kept: "synthetic",
        list: [revoked(), 1],
      })
    ).toEqual({
      broken: CENSORED_LOG_VALUE,
      kept: "synthetic",
      list: [CENSORED_LOG_VALUE, 1],
    });
    expect(
      censorLogValue(
        Object.defineProperty({ kept: 1 }, "broken", {
          enumerable: true,
          get: throwing,
        })
      )
    ).toMatchObject({ kept: 1 });
  });

  test("is one line in every log, with nothing private", async () => {
    const values = [
      ...errors,
      revoked(),
      makeError({ cause: { value: revoked() } }),
      Object.create(null, { toJSON: { value: throwing } }),
      new (class {
        toJSON = throwing;
        toString = throwing;
      })(),
    ];
    const exporter = new InMemoryLogRecordExporter();
    const loggerProvider = new LoggerProvider({
      processors: [new SimpleLogRecordProcessor({ exporter })],
    });
    const lines: string[] = [];
    const capture = (line: string) => {
      lines.push(line);
    };
    const spies = [
      spyOn(console, "error").mockImplementation(capture),
      spyOn(console, "log").mockImplementation(capture),
    ];
    try {
      for (const format of [undefined, "cloud-logging-json"] as const) {
        for (const value of values) {
          await Effect.runPromise(
            Effect.logError("failed", Cause.die(value), { error: value }).pipe(
              Effect.annotateLogs({ value }),
              Effect.provide(
                createWorkspaceLoggerLive({
                  format,
                  identity: { serviceRole: "synthetic" },
                  loggerProvider,
                })
              )
            )
          );
        }
      }
    } finally {
      for (const spy of spies) spy.mockRestore();
    }

    const records = exporter.getFinishedLogRecords();
    expect(lines).toHaveLength(values.length * 2);
    expect(records).toHaveLength(values.length * 2);
    expect(
      lines.join("\n") +
        JSON.stringify(
          records.map(({ attributes, body }) => ({ attributes, body }))
        )
    ).not.toContain(privateText);
  });

  test("is unclassified when its type can't be read", () => {
    expect(classifyErrorType(revoked())).toBe("unclassified");
    expect(classifyErrorType(makeError({ _tag: { get: throwing } }))).toBe(
      "unclassified"
    );
  });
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

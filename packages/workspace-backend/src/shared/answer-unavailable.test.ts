import { expect, test } from "bun:test";
import { DotyposRejected } from "@deskohub/dotypos";
import {
  Cause,
  Config,
  ConfigProvider,
  Data,
  Effect,
  Exit,
  Schema,
} from "effect";
import {
  answerFailure,
  answerUnavailable,
  logUnavailableFailure,
} from "./answer-unavailable";
import { SealedStateTokenError } from "./sealed-state-error";
import {
  capturedCloudLog,
  crash,
  databaseFailure,
  expectNothingPersonal,
  personal,
} from "./testing/cloud-log-fixtures";

class BookingsUnavailable extends Data.TaggedError("BookingsUnavailable") {}
class BookingRefused extends Data.TaggedError("BookingRefused")<{
  readonly reason: string;
}> {}
class BookingChangeError extends Data.TaggedError("BookingChangeError")<{
  readonly reason: "changed" | "dotypos_failed";
  readonly cause?: unknown;
}> {}

/** The answer, and the line Cloud Logging gets for each record. */
const run = async <A, E>(effect: Effect.Effect<A, E>) => {
  const { lines, layer } = capturedCloudLog();
  const exit = await Effect.runPromiseExit(Effect.provide(effect, layer));
  return { exit, lines };
};

const answerOf = <A, E>(exit: Exit.Exit<A, E>) =>
  Exit.isFailure(exit) ? exit.cause.reasons : exit;

const unavailable = [
  expect.objectContaining({
    _tag: "Fail",
    error: expect.any(BookingsUnavailable),
  }),
];

const orUnavailable = answerUnavailable(() => new BookingsUnavailable());

test("logs a failed query's nested causes once and answers unavailable", async () => {
  const { exit, lines } = await run(
    Effect.fail(databaseFailure()).pipe(orUnavailable)
  );

  expect(answerOf(exit)).toEqual(unavailable);
  expect(lines).toHaveLength(1);
  expect(JSON.parse(lines[0] ?? "")).toMatchObject({
    severity: "ERROR",
    details: [
      {
        answer: "BookingsUnavailable",
        cause: {
          reasons: [
            {
              _tag: "Fail",
              error: {
                _tag: "EffectDrizzleQueryError",
                cause: {
                  errorType: "Error",
                  code: "23505",
                  constraint: "customers_email_key",
                },
              },
            },
          ],
        },
      },
    ],
  });
  expectNothingPersonal(lines);
});

test("logs a crash with its nested causes and answers unavailable", async () => {
  const { exit, lines } = await run(Effect.die(crash()).pipe(orUnavailable));

  expect(answerOf(exit)).toEqual(unavailable);
  expect(lines).toHaveLength(1);
  expect(JSON.parse(lines[0] ?? "")).toMatchObject({
    severity: "ERROR",
    details: [
      {
        cause: {
          reasons: [
            {
              _tag: "Die",
              defect: {
                errorType: "TypeError",
                cause: { errorType: "RangeError" },
              },
            },
          ],
        },
      },
    ],
  });
  expectNothingPersonal(lines);
});

test("names a missing setting and an undecodable reply by error type", async () => {
  const missingSetting = await run(
    Config.String("SYNTHETIC_SETTING").pipe(
      Effect.provide(ConfigProvider.layer(ConfigProvider.fromUnknown({}))),
      orUnavailable
    )
  );
  expect(missingSetting.lines[0]).toContain('"_tag":"ConfigError"');

  const undecodable = await run(
    Schema.decodeUnknownEffect(Schema.Struct({ seats: Schema.Finite }))({
      seats: personal.email,
    }).pipe(orUnavailable)
  );
  expect(undecodable.lines[0]).toContain('"_tag":"SchemaError"');
  expectNothingPersonal(undecodable.lines);
});

test("keeps a provider's error body out of the log", async () => {
  const { lines } = await run(
    Effect.fail(
      new DotyposRejected({
        operation: "updateCustomerProfile",
        reason: "invalid-request",
        httpStatus: 422,
        cause: {
          error: `Invalid customer ${personal.name}`,
          errorDescription: personal.email,
          note: personal.accessCode,
          guest: "Novakova",
          code: 422,
        },
      })
    ).pipe(orUnavailable)
  );

  expect(JSON.parse(lines[0] ?? "")).toMatchObject({
    details: [
      {
        cause: {
          reasons: [
            {
              error: {
                _tag: "DotyposRejected",
                operation: "updateCustomerProfile",
                reason: "invalid-request",
                httpStatus: 422,
                cause: { code: 422 },
              },
            },
          ],
        },
      },
    ],
  });
  expectNothingPersonal(lines);
  expect(lines.join("\n")).not.toContain("Novakova");
});

const changeBooking = (error: BookingChangeError) =>
  Effect.fail(error).pipe(
    answerUnavailable(
      () => new BookingsUnavailable(),
      ({ reason }) => new BookingRefused({ reason })
    )
  );

test("answers a refusal as it is, without a log line", async () => {
  const { exit, lines } = await run(
    changeBooking(new BookingChangeError({ reason: "changed" }))
  );

  expect(answerOf(exit)).toMatchObject([
    { error: { _tag: "BookingRefused", reason: "changed" } },
  ]);
  expect(lines).toEqual([]);
});

test("logs the failure a refusal hides, and still answers the refusal", async () => {
  const { exit, lines } = await run(
    changeBooking(
      new BookingChangeError({
        reason: "dotypos_failed",
        cause: databaseFailure(),
      })
    )
  );

  expect(answerOf(exit)).toMatchObject([
    { error: { _tag: "BookingRefused", reason: "dotypos_failed" } },
  ]);
  expect(lines).toHaveLength(1);
  expect(JSON.parse(lines[0] ?? "")).toMatchObject({
    severity: "WARNING",
    details: [{ answer: "BookingRefused" }],
  });
  expect(lines[0]).toContain('"code":"23505"');
  expectNothingPersonal(lines);
});

test("answers unavailable for a failure that is no refusal, by what failed", async () => {
  const { exit, lines } = await run(
    Effect.fail(new BookingChangeError({ reason: "changed" })).pipe(
      answerUnavailable(
        (failure) =>
          failure?.reason === "changed"
            ? new BookingRefused({ reason: "export" })
            : new BookingsUnavailable(),
        () => undefined
      )
    )
  );

  expect(answerOf(exit)).toMatchObject([{ error: { reason: "export" } }]);
  expect(lines).toHaveLength(1);
});

test("lets interruption and success through unlogged", async () => {
  const interrupted = await run(Effect.interrupt.pipe(orUnavailable));
  expect(
    Exit.isFailure(interrupted.exit) &&
      Cause.hasInterruptsOnly(interrupted.exit.cause)
  ).toBe(true);
  expect(interrupted.lines).toEqual([]);

  const succeeded = await run(Effect.succeed("open").pipe(orUnavailable));
  expect(succeeded.exit).toEqual(Exit.succeed("open"));
  expect(succeeded.lines).toEqual([]);
});

const orWorded = answerFailure(
  ({ reason }: BookingChangeError) =>
    reason === "changed"
      ? new BookingRefused({ reason })
      : new BookingsUnavailable(),
  ({ reason }) => reason === "changed"
);

test("answerFailure logs a failure and answers it", async () => {
  const { exit, lines } = await run(
    Effect.fail(
      new BookingChangeError({
        reason: "dotypos_failed",
        cause: databaseFailure(),
      })
    ).pipe(orWorded)
  );

  expect(answerOf(exit)).toEqual(unavailable);
  expect(lines).toHaveLength(1);
  expect(JSON.parse(lines[0] ?? "")).toMatchObject({
    severity: "ERROR",
    details: [{ answer: "BookingsUnavailable" }],
  });
  expect(lines[0]).toContain('"code":"23505"');
  expectNothingPersonal(lines);
});

test("answerFailure answers a refusal and logs only the failure it hides", async () => {
  const plain = await run(
    Effect.fail(new BookingChangeError({ reason: "changed" })).pipe(orWorded)
  );
  expect(answerOf(plain.exit)).toMatchObject([
    { error: { _tag: "BookingRefused" } },
  ]);
  expect(plain.lines).toEqual([]);

  const hiding = await run(
    Effect.fail(
      new BookingChangeError({ reason: "changed", cause: databaseFailure() })
    ).pipe(orWorded)
  );
  expect(answerOf(hiding.exit)).toMatchObject([
    { error: { _tag: "BookingRefused" } },
  ]);
  expect(hiding.lines.map((line) => JSON.parse(line).severity)).toEqual([
    "WARNING",
  ]);
});

test("answerFailure leaves crashes, interruption and success as they are", async () => {
  const defect = crash();
  const crashed = await run(Effect.die(defect).pipe(orWorded));
  expect(answerOf(crashed.exit)).toMatchObject([{ _tag: "Die", defect }]);

  const interrupted = await run(Effect.interrupt.pipe(orWorded));
  expect(
    Exit.isFailure(interrupted.exit) &&
      Cause.hasInterruptsOnly(interrupted.exit.cause)
  ).toBe(true);

  const succeeded = await run(Effect.succeed("open").pipe(orWorded));
  expect(succeeded.exit).toEqual(Exit.succeed("open"));
  expect([crashed, interrupted, succeeded].map(({ lines }) => lines)).toEqual([
    [],
    [],
    [],
  ]);
});

test("a refused token hides no failure", async () => {
  const { lines } = await run(
    Effect.fail(
      new SealedStateTokenError({
        code: "expired",
        message: personal.token,
        cause: new Error(personal.token),
      })
    ).pipe(
      answerFailure(
        () => new BookingRefused({ reason: "expired" }),
        () => true
      )
    )
  );
  expect(lines).toEqual([]);
});

test("logs a failure that is answered with an ordinary value", async () => {
  const { lines } = await run(
    logUnavailableFailure("retryable", databaseFailure())
  );
  expect(lines).toHaveLength(1);
  expect(JSON.parse(lines[0] ?? "")).toMatchObject({
    severity: "ERROR",
    details: [{ answer: "retryable" }],
  });
  expect(lines[0]).toContain('"code":"23505"');
  expectNothingPersonal(lines);
});

import { describe, expect, test } from "bun:test";
import {
  CustomerAccountLinkRequired,
  CustomerRateLimited,
} from "@deskohub/workspace-customer-api";
import { Clock, Effect, Fiber, Layer, ManagedRuntime } from "effect";
import { HttpClientError, HttpClientRequest } from "effect/http";
import { Atom, AtomRegistry } from "effect/reactivity";
import { TestClock } from "effect/testing";
import { AccountReadBudget, accountReadAllowance } from "./account-read-budget";
import { CustomerSessionCheck } from "./customer-api.service";
import {
  customerRead,
  customerWrite,
  refreshAfterWrite,
} from "./customer-request";
import { CustomerRequestDispatch } from "./customer-request-dispatch";

const harness = () => {
  const sessionChecks: string[] = [];
  const layer = Layer.mergeAll(
    AccountReadBudget.Default,
    Layer.succeed(CustomerSessionCheck, {
      recheck: Effect.sync(() => {
        sessionChecks.push("recheck");
      }),
    }),
    TestClock.layer()
  );
  const run = <A, E>(
    effect: Effect.Effect<A, E, AccountReadBudget | CustomerSessionCheck>
  ) =>
    Effect.gen(function* () {
      const fiber = yield* Effect.forkChild(Effect.result(effect));
      yield* TestClock.adjust("1 minute");
      const result = yield* Fiber.join(fiber);
      const remaining = yield* (yield* AccountReadBudget).remaining;
      return { result, remaining };
    }).pipe(Effect.provide(layer), Effect.runPromise);
  return { run, sessionChecks, layer };
};

/** What the client does when it sends the request: report the send. */
const sent = <A, E>(
  answer: Effect.Effect<A, E>
): Effect.Effect<A, E, CustomerRequestDispatch> =>
  Effect.flatMap(Effect.service(CustomerRequestDispatch), (dispatch) =>
    Effect.andThen(dispatch.onSend, answer)
  );

const transportFailure = new HttpClientError.HttpClientError({
  reason: new HttpClientError.TransportError({
    request: HttpClientRequest.post("https://workspace.deskohub.test/x"),
  }),
});

describe("customerRead", () => {
  test("leaves the budget alone for a Workspace-only read", async () => {
    const { run } = harness();

    const { remaining } = await run(
      customerRead({ accountRead: false })(sent(Effect.succeed("passkeys")))
    );

    expect(remaining).toBe(accountReadAllowance.reads);
  });

  /** Both clocks of a device, moved apart as sleep and clock changes do. */
  const makeDevice = (serverAheadMillis: number) => {
    let monotonic = 0;
    let wall = Date.UTC(2027, 0, 4, 8);
    const real = Effect.runSync(Clock.clockWith(Effect.succeed));
    const clock: Clock.Clock = {
      ...real,
      sleep: (duration) => real.sleep(duration),
      currentTimeMillisUnsafe: () => wall,
      currentTimeMillis: Effect.sync(() => wall),
      currentTimeNanosUnsafe: () => BigInt(wall) * BigInt(1_000_000),
      currentTimeNanos: Effect.sync(() => BigInt(wall) * BigInt(1_000_000)),
      monotonicTimeNanosUnsafe: () => BigInt(monotonic) * BigInt(1_000_000),
      monotonicTimeNanos: Effect.sync(
        () => BigInt(monotonic) * BigInt(1_000_000)
      ),
    };
    let sends = 0;
    let refusal: number | undefined;
    const layer = Layer.mergeAll(
      AccountReadBudget.Default,
      Layer.succeed(CustomerSessionCheck, { recheck: Effect.void }),
      Layer.succeed(Clock.Clock, clock)
    );
    const runtime = ManagedRuntime.make(layer);
    /** Asks once; resolves with whether the request was sent. */
    const ask = async (sentWhileRefused = false) => {
      const before = sends;
      const result = await runtime.runPromise(
        Effect.result(
          customerRead({ accountRead: true, sentWhileRefused })(
            sent(
              Effect.suspend(() => {
                sends += 1;
                return refusal === undefined
                  ? Effect.succeed("answer")
                  : Effect.fail(
                      new CustomerRateLimited({
                        retryAt: new Date(
                          wall + serverAheadMillis + refusal * 1000
                        ).toISOString(),
                        retryAfterSeconds: refusal,
                      })
                    );
              })
            )
          )
        )
      );
      return { sent: sends > before, result };
    };
    return {
      ask,
      refusedFor: async (seconds: number) => {
        refusal = seconds;
        const answer = await ask();
        refusal = undefined;
        return answer;
      },
      pass: (seconds: number) => {
        wall += seconds * 1000;
        monotonic += seconds * 1000;
      },
      /** The monotonic clock stands still, as on a sleeping phone. */
      sleep: (seconds: number) => {
        wall += seconds * 1000;
      },
      changeClock: (seconds: number) => {
        wall += seconds * 1000;
      },
      now: () => wall,
    };
  };

  describe("after the server refused an account read for a minute", () => {
    test.each([
      ["right", 0],
      ["ten minutes slow", 600_000],
      ["ten minutes fast", -600_000],
      ["a day slow", 86_400_000],
    ])(
      "a device whose clock is %s waits that minute, and no longer",
      async (_, ahead) => {
        const device = makeDevice(ahead);
        const { result } = await device.refusedFor(60);
        // Screens say when by the device's own clock.
        expect(result).toMatchObject({
          failure: { retryAt: new Date(device.now() + 60_000).toISOString() },
        });

        device.pass(59);
        expect(await device.ask()).toMatchObject({
          sent: false,
          result: { failure: { _tag: "CustomerRateLimited" } },
        });
        // The door code asks the server even then.
        expect((await device.ask(true)).sent).toBe(true);
        device.pass(1);
        expect((await device.ask()).sent).toBe(true);
      }
    );

    test("turning the clock back doesn't make the wait longer", async () => {
      const device = makeDevice(0);
      await device.refusedFor(60);
      device.changeClock(-3600);
      device.pass(59);
      expect((await device.ask()).sent).toBe(false);
      device.pass(1);
      expect((await device.ask()).sent).toBe(true);
    });

    test("turning the clock forward asks once early, then waits as told again", async () => {
      const device = makeDevice(0);
      await device.refusedFor(60);
      device.changeClock(3600);
      expect((await device.refusedFor(59)).sent).toBe(true);
      device.pass(58);
      expect((await device.ask()).sent).toBe(false);
      device.pass(1);
      expect((await device.ask()).sent).toBe(true);
    });

    test("time asleep counts", async () => {
      const device = makeDevice(600_000);
      await device.refusedFor(60);
      device.pass(10);
      device.sleep(49);
      expect((await device.ask()).sent).toBe(false);
      device.sleep(1);
      expect((await device.ask()).sent).toBe(true);
    });

    test("a restarted app asks again", async () => {
      await makeDevice(0).refusedFor(60);
      expect((await makeDevice(0).ask()).sent).toBe(true);
    });
  });

  test("never waits longer than the server's own window", async () => {
    const device = makeDevice(0);
    await device.refusedFor(86_400);
    device.pass(30 * 60 - 1);
    expect((await device.ask()).sent).toBe(false);
    device.pass(1);
    expect((await device.ask()).sent).toBe(true);
  });

  test("doesn't wait for a time it can't measure", async () => {
    const { run } = harness();
    const { result, remaining } = await run(
      Effect.gen(function* () {
        yield* Effect.exit(
          customerRead({ accountRead: true })(
            Effect.fail(
              new CustomerRateLimited({ retryAt: "2099-01-01T00:00:00Z" })
            )
          )
        );
        return yield* customerRead({ accountRead: true })(
          sent(Effect.succeed("answer"))
        );
      })
    );
    expect(result).toMatchObject({ _tag: "Success" });
    expect(remaining).toBe(accountReadAllowance.reads - 1);
  });

  test("gives up on a read with no answer in time", async () => {
    const { run } = harness();

    const { result } = await run(
      customerRead({ accountRead: false })(Effect.never)
    );

    expect(result).toMatchObject({
      _tag: "Failure",
      failure: { _tag: "CustomerRequestTimedOut" },
    });
  });
});

describe("customerWrite", () => {
  test("a write that never left the device times out as nothing applied", async () => {
    const { run } = harness();

    const { result } = await run(customerWrite(Effect.never));

    expect(result).toMatchObject({
      _tag: "Failure",
      failure: { _tag: "CustomerRequestTimedOut" },
    });
  });

  test("keeps a failure from before sending, such as an invalid payload", async () => {
    const { run } = harness();
    const invalid = { _tag: "SchemaError" as const };

    const { result } = await run(customerWrite(Effect.fail(invalid)));

    expect(result).toMatchObject({ _tag: "Failure", failure: invalid });
  });

  test("reports a write with no answer in time as unconfirmed", async () => {
    const { run } = harness();

    const { result } = await run(customerWrite(sent(Effect.never)));

    expect(result).toMatchObject({
      _tag: "Failure",
      failure: { _tag: "CustomerWriteUnconfirmed" },
    });
  });

  test("reports a broken connection as unconfirmed, keeping the cause", async () => {
    const { run } = harness();

    const { result } = await run(
      customerWrite(sent(Effect.fail(transportFailure)))
    );

    expect(result).toMatchObject({
      _tag: "Failure",
      failure: { _tag: "CustomerWriteUnconfirmed", cause: transportFailure },
    });
  });

  test("passes a refusal through: nothing was applied", async () => {
    const { run, sessionChecks } = harness();

    const { result } = await run(
      customerWrite(
        Effect.fail(
          new CustomerAccountLinkRequired({ reason: "profile-missing" })
        )
      )
    );

    expect(result).toMatchObject({
      _tag: "Failure",
      failure: { _tag: "CustomerAccountLinkRequired" },
    });
    expect(sessionChecks).toEqual([]);
  });
});

describe("refreshAfterWrite", () => {
  /** A registry whose `probe` counts its reads, and a write atom over it. */
  const setup = () => {
    let reads = 0;
    const probe = Atom.make(() => {
      reads += 1;
      return reads;
    });
    const write = Atom.fn(
      (outcome: Effect.Effect<string, unknown, CustomerRequestDispatch>, get) =>
        refreshAfterWrite(get, [probe])(customerWrite(outcome)).pipe(
          Effect.provideService(CustomerSessionCheck, { recheck: Effect.void })
        )
    );
    const registry = AtomRegistry.make();
    registry.mount(probe);
    registry.mount(write);
    const settleWrite = async (
      outcome: Effect.Effect<string, unknown, CustomerRequestDispatch>
    ) => {
      registry.set(write, outcome);
      await Effect.runPromise(
        Effect.result(
          AtomRegistry.getResult(write, { suspendOnWaiting: true })(registry)
        )
      );
      registry.get(probe);
      return reads - 1;
    };
    return { settleWrite };
  };

  test("refreshes after a write succeeds", async () => {
    expect(await setup().settleWrite(sent(Effect.succeed("saved")))).toBe(1);
  });

  test("refreshes nothing after a refusal", async () => {
    expect(
      await setup().settleWrite(
        sent(
          Effect.fail(
            new CustomerAccountLinkRequired({ reason: "support-required" })
          )
        )
      )
    ).toBe(0);
  });
});

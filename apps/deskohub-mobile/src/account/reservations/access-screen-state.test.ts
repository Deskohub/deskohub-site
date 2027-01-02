import { describe, expect, test } from "bun:test";
import {
  type CustomerReservationAccess,
  CustomerReservationOrderId,
} from "@deskohub/workspace-customer-api";
import { DateTime, Duration, Effect, Layer, Option } from "effect";
import { AsyncResult, AtomRegistry } from "effect/reactivity";
import { TestClock } from "effect/testing";
import { automaticRefreshReserve } from "../../customer-api/account-read-budget";
import { customerDataRuntime } from "../../customer-api/customer-data-runtime";
import {
  type CustomerRequestFailure,
  CustomerViewError,
  toCustomerViewError,
} from "../../customer-api/customer-view-error";
import {
  Clipboard,
  DeviceCapabilityFailed,
} from "../../customer-api/device-capabilities";
import {
  makeCustomerDataRegistry,
  makeFakeCustomerData,
  remainingAccountReads,
  settle,
} from "../../customer-api/testing/customer-data-test-registry";
import {
  fakeCustomerDataLayer,
  makeFakeDevice,
} from "../../customer-api/testing/fake-customer-data";
import { FakeWorkspace } from "../../customer-api/testing/fake-workspace";
import { sampleOrderIds } from "../../customer-api/testing/sample-fixtures";
import {
  AccessScreenState,
  accessCountdownAtom,
  accessErrorMessage,
  accessHeaderTone,
  accessScreenStateAtom,
  accessScreenStateOf,
  accessWindowKey,
  copyAccessCodeAtom,
  copyAddressAtom,
  copyPinWithFeedbackAtom,
  refreshPinAutomaticallyAtom,
  reservationAccessAtom,
  shownAccess,
  showsCopied,
} from "./access-screen-state";
import { reservationHistoryAtom } from "./reservations-list-state";

const orderId = CustomerReservationOrderId.make("test-order-access");
const pin = "482915";

/** Gives the fake Workspace's fulfilled order `orderId` with `access`. */
const withAccess = (
  workspace: FakeWorkspace,
  access: CustomerReservationAccess | undefined
) => {
  const fulfilled = workspace.data.orders.get(sampleOrderIds.fulfilled);
  if (fulfilled === undefined)
    throw new Error("fixture has no fulfilled order");
  workspace.data = {
    ...workspace.data,
    orders: new Map([
      ...workspace.data.orders,
      [orderId, { state: { ...fulfilled.state, orderId }, access }],
    ]),
  };
};

const atMillis = (millis: number) => new Date(millis).toISOString();

/** A fake account whose data runtime runs on the test clock (epoch start). */
const onTestClock = (extra: Layer.Layer<never> = Layer.empty) => {
  const workspace = FakeWorkspace.forKind("linked");
  const device = makeFakeDevice();
  const registry = makeCustomerDataRegistry(
    Layer.mergeAll(
      fakeCustomerDataLayer({ workspace, device }),
      TestClock.layer(),
      extra
    )
  );
  return { registry, workspace, device };
};

const advanceClock = customerDataRuntime.fn((duration: Duration.Input) =>
  TestClock.adjust(duration)
);

const advance = (
  registry: AtomRegistry.AtomRegistry,
  duration: Duration.Input
) => {
  registry.set(advanceClock, duration);
  return Effect.runPromise(
    AtomRegistry.getResult(advanceClock, { suspendOnWaiting: true })(registry)
  );
};

const holdsPin = (values: Iterable<string>) =>
  [...values].some((value) => value.includes(pin));

describe("reservationAccessAtom", () => {
  test("reads the order's PIN and window through the real client", async () => {
    const { registry, workspace } = makeFakeCustomerData("linked");
    withAccess(workspace, {
      code: pin,
      accessStartsAt: atMillis(0),
      accessEndsAt: atMillis(60_000),
    });

    const result = await settle(registry, reservationAccessAtom(orderId));

    expect(result).toMatchObject({ _tag: "Success", success: { code: pin } });
    expect(workspace.calls).toEqual(["getReservationAccess"]);
  });

  test("a missing order is the NotFound view error", async () => {
    const { registry } = makeFakeCustomerData("linked");

    const result = await settle(
      registry,
      reservationAccessAtom(CustomerReservationOrderId.make("no-such-order"))
    );

    expect(result._tag).toBe("Failure");
    if (result._tag === "Failure") {
      expect(toCustomerViewError(result.failure)).toEqual(
        CustomerViewError.NotFound()
      );
    }
  });

  test("an order without a PIN is the AccessCodeUnavailable view error", async () => {
    const { registry, workspace } = makeFakeCustomerData("linked");
    withAccess(workspace, undefined);

    const result = await settle(registry, reservationAccessAtom(orderId));

    expect(result._tag).toBe("Failure");
    if (result._tag === "Failure") {
      expect(toCustomerViewError(result.failure)).toEqual(
        CustomerViewError.AccessCodeUnavailable({})
      );
    }
  });
});

describe("accessErrorMessage", () => {
  test("explains a missing order itself", () => {
    for (const locale of ["en-US", "cs-CZ"] as const) {
      expect(accessErrorMessage(CustomerViewError.NotFound(), locale)).toEqual(
        expect.any(String)
      );
    }
  });

  test("leaves every other failure to the shared copy", () => {
    for (const error of [
      CustomerViewError.RateLimited({}),
      CustomerViewError.Unavailable(),
      CustomerViewError.InvoiceNotIssued(),
      CustomerViewError.Unexpected(),
      // A missing PIN is the screen's own No PIN state, not an error line.
      CustomerViewError.AccessCodeUnavailable({}),
    ]) {
      expect(accessErrorMessage(error, "en-US")).toBeUndefined();
    }
  });
});

const refreshedAccess = async (
  arrange: (workspace: FakeWorkspace) => void
): Promise<
  AsyncResult.AsyncResult<CustomerReservationAccess, CustomerRequestFailure>
> => {
  const { registry, workspace } = makeFakeCustomerData("linked");
  withAccess(workspace, {
    code: pin,
    accessStartsAt: atMillis(0),
    accessEndsAt: atMillis(60_000),
  });
  const atom = reservationAccessAtom(orderId);
  const unmount = registry.mount(atom);
  await settle(registry, atom);
  arrange(workspace);
  registry.refresh(atom);
  await Effect.runPromise(
    Effect.result(
      AtomRegistry.getResult(atom, { suspendOnWaiting: true })(registry)
    )
  );
  const result = registry.get(atom);
  unmount();
  return result;
};

describe("shownAccess", () => {
  const refreshed = refreshedAccess;

  test("drops the last PIN when a refresh finds it withdrawn", async () => {
    const result = await refreshed((workspace) =>
      withAccess(workspace, undefined)
    );

    // The read itself keeps the last success, as every refresh does …
    expect(Option.isSome(AsyncResult.value(result))).toBe(true);
    // … but the screen shows none of it, only the failure.
    const shown = shownAccess(result);
    expect(Option.isNone(AsyncResult.value(shown))).toBe(true);
    expect(AsyncResult.isFailure(shown)).toBe(true);
  });

  test("drops the last PIN when a refresh finds the order gone", async () => {
    const result = await refreshed((workspace) => {
      workspace.data = {
        ...workspace.data,
        orders: new Map(
          [...workspace.data.orders].filter(([id]) => id !== orderId)
        ),
      };
    });

    expect(Option.isNone(AsyncResult.value(shownAccess(result)))).toBe(true);
  });

  test("keeps the last PIN through a refresh that fails for a while", async () => {
    const result = await refreshed((workspace) =>
      workspace.fail("getReservationAccess", "rate-limited")
    );

    expect(AsyncResult.isFailure(result)).toBe(true);
    expect(AsyncResult.value(shownAccess(result))).toMatchObject(
      Option.some({ code: pin })
    );
  });
});

describe("a door code beside the account's other reads", () => {
  const open = async () => {
    const data = makeFakeCustomerData("linked");
    const { registry, workspace } = data;
    const read = reservationAccessAtom(orderId);
    registry.mount(read);
    registry.mount(refreshPinAutomaticallyAtom(orderId));
    await Effect.runPromise(
      Effect.result(AtomRegistry.getResult(read)(registry))
    );
    const asked = () =>
      workspace.calls.filter((call) => call === "getReservationAccess").length;
    const settled = () =>
      Effect.runPromise(
        Effect.result(
          AtomRegistry.getResult(read, { suspendOnWaiting: true })(registry)
        )
      );
    const askOnItsOwn = async () => {
      registry.set(refreshPinAutomaticallyAtom(orderId), undefined);
      await settle(registry, refreshPinAutomaticallyAtom(orderId));
      await settled();
    };
    const askByHand = async () => {
      registry.refresh(read);
      await settled();
    };
    return { ...data, asked, askOnItsOwn, askByHand };
  };

  test("is asked for by hand, and never automatically, while the server refuses them", async () => {
    const { registry, workspace, asked, askOnItsOwn, askByHand } = await open();
    workspace.rateLimitedForSeconds = 600;
    workspace.fail("listReservations", "rate-limited");
    await settle(registry, reservationHistoryAtom).catch(() => undefined);
    expect(await remainingAccountReads(registry)).toBe(0);

    await askOnItsOwn();
    expect(asked()).toBe(1);
    await askByHand();
    expect(asked()).toBe(2);
  });

  test("is asked for automatically only while reads are left for the customer", async () => {
    const { registry, asked, askOnItsOwn, askByHand } = await open();
    while ((await remainingAccountReads(registry)) >= automaticRefreshReserve) {
      await askOnItsOwn();
    }
    const automatic = asked();
    await askOnItsOwn();
    expect(asked()).toBe(automatic);

    await askByHand();
    expect(asked()).toBe(automatic + 1);
    expect(await remainingAccountReads(registry)).toBe(
      automaticRefreshReserve - 2
    );
  });
});

describe("copyAccessCodeAtom", () => {
  const runCopy = (registry: AtomRegistry.AtomRegistry) => {
    const copy = copyAccessCodeAtom(orderId);
    const unmount = registry.mount(copy);
    registry.set(copy, pin);
    return Effect.runPromise(
      Effect.result(
        AtomRegistry.getResult(copy, { suspendOnWaiting: true })(registry)
      )
    ).finally(unmount);
  };

  test("copies the PIN as sensitive and stores it nowhere", async () => {
    const { registry, workspace, device } = makeFakeCustomerData("linked");
    withAccess(workspace, {
      code: pin,
      accessStartsAt: atMillis(0),
      accessEndsAt: atMillis(60_000),
    });
    await settle(registry, reservationAccessAtom(orderId));

    expect(holdsPin(device.storage.keys())).toBe(false);
    expect(holdsPin(device.storage.values())).toBe(false);

    const copied = await runCopy(registry);

    expect(copied._tag).toBe("Success");
    expect(device.copied).toEqual([{ text: pin, sensitive: true }]);
    expect(holdsPin(device.storage.keys())).toBe(false);
    expect(holdsPin(device.storage.values())).toBe(false);
    expect(device.files.size).toBe(0);
    // Copying spends no read: it copies the PIN on screen.
    expect(workspace.calls).toEqual(["getReservationAccess"]);
  });

  test("a clipboard that fails is a failed copy", async () => {
    const { registry, device } = onTestClock(
      Layer.succeed(Clipboard, {
        copy: () =>
          Effect.fail(new DeviceCapabilityFailed({ capability: "clipboard" })),
      })
    );

    const copied = await runCopy(registry);

    expect(copied).toMatchObject({
      _tag: "Failure",
      failure: { _tag: "DeviceCapabilityFailed" },
    });
    expect(device.copied).toEqual([]);
  });
});

describe("accessCountdownAtom", () => {
  const countdownTag = (
    registry: AtomRegistry.AtomRegistry,
    atom: ReturnType<typeof accessCountdownAtom>
  ) =>
    Option.match(Option.flatten(AsyncResult.value(registry.get(atom))), {
      onNone: () => "none",
      onSome: (state) => state._tag,
    });

  test("ticks across the start and the end, then stops", async () => {
    const { registry } = onTestClock();
    const countdown = accessCountdownAtom(
      accessWindowKey({
        accessStartsAt: atMillis(2_000),
        accessEndsAt: atMillis(4_000),
      })
    );
    const unmount = registry.mount(countdown);
    await advance(registry, 0);
    const seen = [countdownTag(registry, countdown)];

    for (let second = 1; second <= 5; second += 1) {
      await advance(registry, "1 second");
      seen.push(countdownTag(registry, countdown));
    }
    const final = registry.get(countdown);
    unmount();

    expect(seen).toEqual([
      "Upcoming", // 0 s
      "Upcoming", // 1 s
      "Open", // 2 s, exactly the start
      "Open", // 3 s
      "Ended", // 4 s, exactly the end
      "Ended", // 5 s
    ]);
    // The stream has finished: nothing is waiting for another tick.
    expect(AsyncResult.isSuccess(final) && final.waiting).toBe(false);
  });

  test("runs on the window alone, without reading the API", async () => {
    const { registry, workspace } = onTestClock();
    const countdown = accessCountdownAtom(
      accessWindowKey({
        accessStartsAt: atMillis(0),
        accessEndsAt: atMillis(60_000),
      })
    );
    const unmount = registry.mount(countdown);

    await advance(registry, "10 seconds");
    const tag = countdownTag(registry, countdown);
    unmount();

    expect(tag).toBe("Open");
    expect(workspace.calls).toEqual([]);
  });

  test("says there is no countdown for a window it can't read", async () => {
    const { registry } = onTestClock();
    const countdown = accessCountdownAtom(
      accessWindowKey({
        accessStartsAt: "not a time",
        accessEndsAt: atMillis(60_000),
      })
    );
    const unmount = registry.mount(countdown);
    await advance(registry, "1 second");
    const result = registry.get(countdown);
    unmount();

    expect(result).toMatchObject({ _tag: "Success", waiting: false });
    expect(countdownTag(registry, countdown)).toBe("none");
  });

  test("is one atom per window, so a new window starts afresh", () => {
    const window = {
      accessStartsAt: atMillis(0),
      accessEndsAt: atMillis(60_000),
    };

    expect(accessCountdownAtom(accessWindowKey(window))).toBe(
      accessCountdownAtom(accessWindowKey({ ...window }))
    );
    expect(accessCountdownAtom(accessWindowKey(window))).not.toBe(
      accessCountdownAtom(
        accessWindowKey({ ...window, accessEndsAt: atMillis(120_000) })
      )
    );
  });
});

describe("accessScreenStateOf", () => {
  const access: CustomerReservationAccess = {
    code: pin,
    accessStartsAt: atMillis(0),
    accessEndsAt: atMillis(60_000),
  };

  test("loads until the first read answers", () => {
    expect(accessScreenStateOf(AsyncResult.initial(true))).toEqual(
      AccessScreenState.Loading()
    );
  });

  test("shows the PIN once read", () => {
    expect(accessScreenStateOf(AsyncResult.success(access))).toEqual(
      AccessScreenState.Pin({ access })
    );
  });

  /** The access read after its first answer, as the screen holds it. */
  const firstRead = async (arrange: (workspace: FakeWorkspace) => void) => {
    const { registry, workspace } = makeFakeCustomerData("linked");
    arrange(workspace);
    const atom = reservationAccessAtom(orderId);
    const unmount = registry.mount(atom);
    await settle(registry, atom);
    const result = registry.get(atom);
    unmount();
    return shownAccess(result);
  };

  test("an order without a PIN is the No PIN state", async () => {
    const result = await firstRead((workspace) =>
      withAccess(workspace, undefined)
    );
    expect(accessScreenStateOf(result)).toEqual(AccessScreenState.NoPin());
  });

  test("a PIN that shows later says from when, and never carries the PIN", async () => {
    const result = await firstRead((workspace) =>
      withAccess(workspace, {
        code: pin,
        accessStartsAt: "2099-03-29T10:00:00Z",
        accessEndsAt: "2099-03-29T12:00:00Z",
      })
    );
    expect(accessScreenStateOf(result)).toEqual(
      AccessScreenState.Upcoming({
        shownFrom: DateTime.makeUnsafe("2099-03-28T23:00:00Z"),
      })
    );
    expect(accessHeaderTone(accessScreenStateOf(result))).toBe("paper");
    expect(JSON.stringify(result)).not.toContain(pin);
  });

  test("a PIN withdrawn on refresh turns into the No PIN state", async () => {
    const result = await refreshedAccess((workspace) =>
      withAccess(workspace, undefined)
    );
    expect(accessScreenStateOf(shownAccess(result))).toEqual(
      AccessScreenState.NoPin()
    );
  });

  test("any other failure without a PIN is the shared failure", async () => {
    const result = await firstRead(() => undefined);
    expect(accessScreenStateOf(result)).toEqual(AccessScreenState.Failed());
  });

  test("a PIN on screen stays through a failed refresh", async () => {
    const result = await refreshedAccess((workspace) =>
      workspace.fail("getReservationAccess", "rate-limited")
    );
    expect(accessScreenStateOf(shownAccess(result))._tag).toBe("Pin");
  });
});

describe("accessScreenStateAtom", () => {
  const openUpcoming = async () => {
    const { registry, workspace } = makeFakeCustomerData("linked");
    withAccess(workspace, {
      code: pin,
      accessStartsAt: "2099-03-29T10:00:00Z",
      accessEndsAt: "2099-03-29T12:00:00Z",
    });
    const read = reservationAccessAtom(orderId);
    const state = accessScreenStateAtom(orderId);
    registry.mount(state);
    await settle(registry, read);
    const refresh = async () => {
      registry.refresh(read);
      await settle(registry, read);
      return registry.get(state)._tag;
    };
    expect(registry.get(state)._tag).toBe("Upcoming");
    return { workspace, refresh };
  };

  test("goes on saying when the PIN shows while reads fail, then shows it", async () => {
    const { workspace, refresh } = await openUpcoming();

    for (const outcome of [
      "transport-failure",
      "service-unavailable",
      "rate-limited",
    ] as const) {
      workspace.fail("getReservationAccess", outcome);
      expect(await refresh()).toBe("Upcoming");
    }

    withAccess(workspace, {
      code: pin,
      accessStartsAt: atMillis(0),
      accessEndsAt: atMillis(60_000),
    });
    expect(await refresh()).toBe("Pin");
  });

  test("gives way when the server says there is no PIN", async () => {
    const { workspace, refresh } = await openUpcoming();
    withAccess(workspace, undefined);
    expect(await refresh()).toBe("NoPin");
  });
});

describe("accessHeaderTone", () => {
  test("a No PIN that a refresh turns into a PIN goes back to the navy header", async () => {
    const { registry, workspace } = makeFakeCustomerData("linked");
    withAccess(workspace, undefined);
    const atom = reservationAccessAtom(orderId);
    const unmount = registry.mount(atom);
    await settle(registry, atom);
    const before = accessScreenStateOf(shownAccess(registry.get(atom)));

    withAccess(workspace, {
      code: pin,
      accessStartsAt: atMillis(0),
      accessEndsAt: atMillis(60_000),
    });
    registry.refresh(atom);
    await Effect.runPromise(
      Effect.result(
        AtomRegistry.getResult(atom, { suspendOnWaiting: true })(registry)
      )
    );
    const after = accessScreenStateOf(shownAccess(registry.get(atom)));
    unmount();

    expect([before._tag, accessHeaderTone(before)]).toEqual(["NoPin", "paper"]);
    expect([after._tag, accessHeaderTone(after)]).toEqual(["Pin", "navy"]);
  });

  test("loading and a failure keep the navy header", () => {
    expect(accessHeaderTone(AccessScreenState.Loading())).toBe("navy");
    expect(accessHeaderTone(AccessScreenState.Failed())).toBe("navy");
  });
});

describe("copy feedback", () => {
  const copiedNow = (
    registry: AtomRegistry.AtomRegistry,
    atom: Parameters<typeof registry.get>[0]
  ) =>
    showsCopied(
      registry.get(atom) as AsyncResult.AsyncResult<boolean, unknown>
    );

  test("Copy PIN copies only the PIN, as sensitive, and confirms it for two seconds", async () => {
    const { registry, device } = onTestClock();
    const copy = copyPinWithFeedbackAtom(orderId);
    const unmount = registry.mount(copy);
    registry.set(copy, pin);
    await advance(registry, 0);

    expect(device.copied).toEqual([{ text: pin, sensitive: true }]);
    expect(copiedNow(registry, copy)).toBe(true);

    await advance(registry, Duration.millis(1_999));
    expect(copiedNow(registry, copy)).toBe(true);
    await advance(registry, Duration.millis(1));
    expect(copiedNow(registry, copy)).toBe(false);
    unmount();
  });

  test("the address copies as plain text with the same feedback", async () => {
    const { registry, device } = onTestClock();
    const unmount = registry.mount(copyAddressAtom);
    registry.set(copyAddressAtom, "Sample address");
    await advance(registry, 0);
    expect(device.copied).toEqual([
      { text: "Sample address", sensitive: false },
    ]);
    expect(copiedNow(registry, copyAddressAtom)).toBe(true);
    await advance(registry, "2 seconds");
    expect(copiedNow(registry, copyAddressAtom)).toBe(false);
    unmount();
  });

  test("a failed copy never shows the check", async () => {
    const { registry } = onTestClock(
      Layer.succeed(Clipboard, {
        copy: () =>
          Effect.fail(new DeviceCapabilityFailed({ capability: "clipboard" })),
      })
    );
    const copy = copyPinWithFeedbackAtom(orderId);
    const unmount = registry.mount(copy);
    registry.set(copy, pin);
    await advance(registry, 0);
    expect(AsyncResult.isFailure(registry.get(copy))).toBe(true);
    expect(copiedNow(registry, copy)).toBe(false);
    unmount();
  });
});

import { expect, test } from "bun:test";
import { Effect, Exit, Layer } from "effect";

import { PaymentBrowser } from "../booking/payment-browser.service";
import {
  enrollSavedCard,
  removeSavedCardAtom,
  savedCardsAtom,
  verifySavedCardAtom,
} from "./saved-cards";
import {
  makeFakeCustomerData,
  remainingAccountReads,
  settle,
} from "./testing/customer-data-test-registry";
import {
  fakeCustomerDataLayer,
  makeFakeDevice,
} from "./testing/fake-customer-data";
import { FakeWorkspace } from "./testing/fake-workspace";

const enroll = (workspace: FakeWorkspace, result: "returned" | "dismissed") => {
  const opened: string[][] = [];
  const browser = Layer.succeed(PaymentBrowser, {
    open: (page, callback) =>
      Effect.sync(() => {
        opened.push([page, callback]);
        return result;
      }),
  });
  return {
    opened,
    operation: Effect.runPromiseExit(
      enrollSavedCard("en-US").pipe(
        Effect.provide(
          Layer.merge(
            fakeCustomerDataLayer({ workspace, device: makeFakeDevice() }),
            browser
          )
        )
      )
    ),
  };
};

test("a server-disabled enrollment never opens a payment browser", async () => {
  const workspace = FakeWorkspace.forKind("linked");
  const { opened, operation } = enroll(workspace, "returned");
  expect(Exit.isFailure(await operation)).toBe(true);
  expect(opened).toEqual([]);
  expect(workspace.calls).toEqual(["startSavedCardEnrollment"]);
});

test.each(["returned", "dismissed"] as const)(
  "checks the signed-in account after the verification browser %s",
  async (result) => {
    const workspace = FakeWorkspace.forKind("linked");
    workspace.savedCards = { enabled: true, cards: [] };
    const { opened, operation } = enroll(workspace, result);
    const exit = await operation;
    expect(Exit.isSuccess(exit) && exit.value).toBe(
      result === "returned" ? "confirmed" : "cancelled"
    );
    expect(opened).toEqual([
      [
        expect.stringContaining(
          "https://pay.sample.example/checkout/dhcard123456789abc"
        ),
        "deskohub://account/payment-methods?enrollment=dhcard123456789abc",
      ],
    ]);
    expect(workspace.calls).toEqual([
      "startSavedCardEnrollment",
      "verifySavedCardEnrollment",
    ]);
    expect(workspace.savedCards.cards).toHaveLength(
      result === "returned" ? 1 : 0
    );
  }
);

test("removing a saved card refreshes the account's masked card list", async () => {
  const { workspace, registry } = makeFakeCustomerData();
  const contractId = "dh123456789abc";
  workspace.savedCards = {
    enabled: true,
    cards: [{ contractId, suffix: "1234" }],
  };
  const unmount = registry.mount(savedCardsAtom);
  try {
    await settle(registry, savedCardsAtom);
    registry.set(removeSavedCardAtom, contractId);
    await settle(registry, removeSavedCardAtom);
    const result = await settle(registry, savedCardsAtom);
    expect(result).toMatchObject({ success: { cards: [], enabled: true } });
    expect(workspace.calls).toEqual([
      "getSavedCards",
      "removeSavedCard",
      "getSavedCards",
    ]);
  } finally {
    unmount();
    registry.dispose();
  }
});

test.each([true, false])(
  "reading cards preserves the payment polling budget when enabled is %s",
  async (enabled) => {
    const { workspace, registry } = makeFakeCustomerData();
    workspace.savedCards = { enabled, cards: [] };
    try {
      const before = await remainingAccountReads(registry);
      await settle(registry, savedCardsAtom);
      expect(await remainingAccountReads(registry)).toBe(before);
    } finally {
      registry.dispose();
    }
  }
);

test.each(["transport-failure", "service-unavailable"] as const)(
  "%s after card changes refreshes cards without repeating writes",
  async (failure) => {
    const { workspace, registry } = makeFakeCustomerData();
    workspace.savedCards = { enabled: true, cards: [] };
    const stop = registry.mount(savedCardsAtom);
    try {
      await settle(registry, savedCardsAtom);
      const contractId = "dh123456789abc";
      // A provider change can be visible on the next read despite a 503.
      if (failure === "service-unavailable") {
        workspace.savedCards = {
          enabled: true,
          cards: [{ contractId, suffix: "1234" }],
        };
      }
      workspace.fail("verifySavedCardEnrollment", failure);
      registry.set(verifySavedCardAtom, {
        orderId: "dhcard123456789abc",
        cancelled: false,
      });
      expect(await settle(registry, verifySavedCardAtom)).toMatchObject({
        success: "unconfirmed",
      });
      expect(await settle(registry, savedCardsAtom)).toMatchObject({
        success: { cards: [{ contractId }] },
      });
      if (failure === "service-unavailable") {
        workspace.savedCards = { enabled: true, cards: [] };
      }
      workspace.fail("removeSavedCard", failure);
      registry.set(removeSavedCardAtom, contractId);
      expect(await settle(registry, removeSavedCardAtom)).toMatchObject({
        success: "unconfirmed",
      });
      expect(await settle(registry, savedCardsAtom)).toMatchObject({
        success: { cards: [] },
      });
      expect(workspace.calls).toEqual([
        "getSavedCards",
        "verifySavedCardEnrollment",
        "getSavedCards",
        "removeSavedCard",
        "getSavedCards",
      ]);
    } finally {
      stop();
      registry.dispose();
    }
  }
);

test("a 503 while cancelling leaves the enrollment unconfirmed", async () => {
  const workspace = FakeWorkspace.forKind("linked");
  workspace.savedCards = { enabled: true, cards: [] };
  workspace.fail("verifySavedCardEnrollment", "service-unavailable");
  const exit = await enroll(workspace, "dismissed").operation;
  expect(Exit.isSuccess(exit) && exit.value).toBe("unconfirmed");
});

test("a lost hosted verification response preserves the unconfirmed outcome", async () => {
  const workspace = FakeWorkspace.forKind("linked");
  workspace.savedCards = { enabled: true, cards: [] };
  workspace.fail("verifySavedCardEnrollment", "transport-failure");
  const exit = await enroll(workspace, "returned").operation;
  expect(Exit.isSuccess(exit) && exit.value).toBe("unconfirmed");
  expect(workspace.savedCards.cards).toHaveLength(1);
});

test("a lost enrollment start response never starts a second enrollment", async () => {
  const workspace = FakeWorkspace.forKind("linked");
  workspace.savedCards = { enabled: true, cards: [] };
  workspace.fail("startSavedCardEnrollment", "transport-failure");
  const { opened, operation } = enroll(workspace, "returned");
  const exit = await operation;
  expect(Exit.isSuccess(exit) && exit.value).toBe("unconfirmed");
  expect(opened).toEqual([]);
  expect(workspace.calls).toEqual(["startSavedCardEnrollment"]);
});

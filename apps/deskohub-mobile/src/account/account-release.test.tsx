import { afterAll, describe, expect, test } from "bun:test";
import type { CustomerPassList } from "@deskohub/workspace-customer-api";
import { RegistryContext } from "@effect/atom-react";
import { Effect, Layer } from "effect";
import { act } from "react";
import type { StoredConsent } from "../consent/analytics-consent";
import { consentAnalyticsGate } from "../consent/analytics-gate";
import { makeFakeDeviceConsent } from "../consent/testing/fake-device-consent";
import { readNativeAnalyticsConsent } from "../customer-api/analytics-consent-header";
import {
  makeCustomerDataRegistry,
  makeFakeCustomerData,
} from "../customer-api/testing/customer-data-test-registry";
import {
  fakeCustomerDataLayer,
  makeFakeDevice,
} from "../customer-api/testing/fake-customer-data";
import { FakeWorkspace } from "../customer-api/testing/fake-workspace";
import { AppLocaleProvider } from "../i18n/locale-context";
import { clientRoot } from "../testing/client-root";
import { eventually, quietly } from "../testing/eventually";
import type { AccountRelease } from "./account-gating";

// The test runs as a development build without sample data.
const globals = globalThis as { __DEV__?: boolean };
globals.__DEV__ = true;
afterAll(() => {
  globals.__DEV__ = false;
});
const { useAccountRelease } = await import("./account-release");

const { render } = clientRoot();

describe("useAccountRelease", () => {
  test("payment methods stay hidden when the server says they are unavailable", async () => {
    const seen: { release?: AccountRelease } = {};
    function Probe() {
      seen.release = useAccountRelease();
      return null;
    }

    const { registry, workspace } = makeFakeCustomerData();
    try {
      await render(
        <RegistryContext.Provider value={registry}>
          <AppLocaleProvider locale="en-US">
            <Probe />
          </AppLocaleProvider>
        </RegistryContext.Provider>
      );
      await Effect.runPromise(
        eventually(() => workspace.calls.includes("getSavedCards"))
      );
      expect(seen.release).toEqual({ paymentMethods: false });
    } finally {
      registry.dispose();
    }
  });

  test("shows payment methods when the customer API enables them", async () => {
    const seen: { release?: AccountRelease } = {};
    function Probe() {
      seen.release = useAccountRelease();
      return null;
    }

    const { registry, workspace } = makeFakeCustomerData();
    workspace.savedCards = {
      enabled: true,
      cards: [
        { contractId: "dh123456789abc", circuit: "VISA", suffix: "4242" },
      ],
    };
    try {
      await render(
        <RegistryContext.Provider value={registry}>
          <AppLocaleProvider locale="en-US">
            <Probe />
          </AppLocaleProvider>
        </RegistryContext.Provider>
      );
      await Effect.runPromise(
        eventually(() => seen.release?.paymentMethods === true)
      );
      expect(workspace.calls).toContain("getSavedCards");
    } finally {
      registry.dispose();
    }
  });

  test("does not request saved-card availability for an unlinked account", async () => {
    const seen: { release?: AccountRelease } = {};
    function Probe() {
      seen.release = useAccountRelease();
      return null;
    }

    const { registry, workspace } = makeFakeCustomerData("completion-required");
    try {
      await render(
        <RegistryContext.Provider value={registry}>
          <AppLocaleProvider locale="en-US">
            <Probe />
          </AppLocaleProvider>
        </RegistryContext.Provider>
      );
      await Effect.runPromise(eventually(() => seen.release !== undefined));
      expect(seen.release?.paymentMethods).toBe(false);
      expect(workspace.calls).not.toContain("getSavedCards");
    } finally {
      registry.dispose();
    }
  });

  test("keeps the passes account section available for an existing renewal while pass sales are closed", async () => {
    const seen: { release?: AccountRelease } = {};
    function Probe() {
      seen.release = useAccountRelease();
      return null;
    }

    const { registry, workspace } = makeFakeCustomerData();
    workspace.autoRenewals = {
      enrollmentAvailable: false,
      renewalEveryDays: 30,
      renewals: [
        {
          orderId: "642ef6b9-48aa-495f-83a8-9a53f4791692",
          status: "pending",
          nextRenewalOn: "2026-12-01",
          amount: { value: 5200, exponent: 2, currency: "CZK" },
          canChangeCard: true,
          termsPath: "/en-US/terms#auto-renewal",
        },
      ],
    };
    try {
      await render(
        <RegistryContext.Provider value={registry}>
          <AppLocaleProvider locale="en-US">
            <Probe />
          </AppLocaleProvider>
        </RegistryContext.Provider>
      );
      await Effect.runPromise(
        eventually(() => seen.release?.passes !== undefined)
      );
      expect(seen.release?.passes).toEqual({ activeCount: undefined });
    } finally {
      registry.dispose();
    }
  });

  describe("passes", () => {
    const passList: CustomerPassList = {
      held: [
        {
          kind: "entry-pack",
          passId: "836223a1-29fd-4c4f-b876-49782ae18eda",
          tier: "open-space",
          size: 5,
          entriesLeft: 5,
          bookedDates: [],
          validFrom: "2026-12-01",
          lastUsableDate: "2027-01-31",
          status: "active",
        },
      ],
      boughtForOthers: [],
    };

    const releaseOf = async (
      arrange: (workspace: FakeWorkspace) => void,
      settled: (workspace: FakeWorkspace) => boolean
    ) => {
      const seen: { release?: AccountRelease } = {};
      function Probe() {
        seen.release = useAccountRelease();
        return null;
      }
      const { registry, workspace } = makeFakeCustomerData();
      arrange(workspace);
      try {
        await render(
          <RegistryContext.Provider value={registry}>
            <AppLocaleProvider locale="en-US">
              <Probe />
            </AppLocaleProvider>
          </RegistryContext.Provider>
        );
        await act(() =>
          Effect.runPromise(
            eventually(() => settled(workspace)).pipe(Effect.andThen(quietly))
          )
        );
        return seen.release?.passes;
      } finally {
        registry.dispose();
      }
    };

    test("a failed catalogue read keeps them, with the count of active passes", async () => {
      const passes = await releaseOf(
        (workspace) => {
          workspace.passList = passList;
          workspace.fail("listPassOffers", "service-unavailable", 10);
        },
        ({ calls }) => calls.includes("listPasses")
      );
      expect(passes).toEqual({ activeCount: 1 });
    });

    test("the server's answer that passes are off hides them", async () => {
      const passes = await releaseOf(
        () => undefined,
        ({ calls }) => calls.includes("listPassOffers")
      );
      expect(passes).toBeUndefined();
    });

    test("the held passes' answer that passes are off hides them when the catalogue failed", async () => {
      const passes = await releaseOf(
        (workspace) =>
          workspace.fail("listPassOffers", "service-unavailable", 10),
        ({ calls }) => calls.includes("listPasses")
      );
      expect(passes).toBeUndefined();
    });
  });

  test("updates saved-card visibility for a linked account after cold-launch consent hold settles and on revoke without foreground churn", async () => {
    const seen: { release?: AccountRelease } = {};
    function Probe() {
      seen.release = useAccountRelease();
      return null;
    }

    const granted: StoredConsent = {
      kind: "decided",
      categories: ["necessary", "analytics"],
      decidedAt: "2026-11-01T08:00:00.000Z",
      locale: "en-US",
    };
    const workspace = FakeWorkspace.forKind("linked");
    workspace.savedCards = {
      enabled: true,
      cards: [
        { contractId: "dh123456789abc", circuit: "VISA", suffix: "4242" },
      ],
    };
    workspace.savedCardsRequiresConsentHeader = true;
    const accountId = workspace.data.accountId;
    const device = makeFakeDeviceConsent({ stored: granted, accountId });
    const registry = makeCustomerDataRegistry(
      Layer.mergeAll(
        fakeCustomerDataLayer({
          workspace,
          device: makeFakeDevice(),
          readAnalyticsConsent: readNativeAnalyticsConsent({
            consent: () => device.consent,
            gate: () => consentAnalyticsGate(device.consent),
            accountCheck: () => device.check,
            readSession: () => ({
              data: { user: { id: accountId } },
              isPending: false,
            }),
          }),
        }),
        device.layer
      )
    );
    try {
      await render(
        <RegistryContext.Provider value={registry}>
          <AppLocaleProvider locale="en-US">
            <Probe />
          </AppLocaleProvider>
        </RegistryContext.Provider>
      );
      await Effect.runPromise(
        eventually(() => workspace.calls.includes("getSavedCards"))
      );
      expect(seen.release?.paymentMethods).toBe(false);

      // Cold-launch consent hold settles -> saved cards become visible.
      await act(async () => {
        device.check.settle(accountId, granted);
      });
      await Effect.runPromise(
        eventually(() => seen.release?.paymentMethods === true)
      );

      // Unchanged foreground recheck does not re-query account or saved cards.
      const callsAfterSettle = workspace.calls.length;
      await act(async () => {
        device.check.recheck();
        device.check.settle(accountId, granted);
      });
      await Effect.runPromise(quietly);
      expect(workspace.calls).toHaveLength(callsAfterSettle);
      expect(seen.release?.paymentMethods).toBe(true);

      // Revoking consent hides saved cards again.
      await act(async () => {
        const denied = await device.consent.applyAccountDecision({
          analytics: false,
          decidedAt: "2026-11-12T08:00:00.000Z",
        });
        device.check.settle(accountId, denied);
      });
      await Effect.runPromise(
        eventually(() => seen.release?.paymentMethods === false)
      );
    } finally {
      registry.dispose();
    }
  });

  test("still never requests saved cards for an unlinked account when consent settles", async () => {
    const seen: { release?: AccountRelease } = {};
    function Probe() {
      seen.release = useAccountRelease();
      return null;
    }

    const granted: StoredConsent = {
      kind: "decided",
      categories: ["necessary", "analytics"],
      decidedAt: "2026-11-01T08:00:00.000Z",
      locale: "en-US",
    };
    const workspace = FakeWorkspace.forKind("completion-required");
    const accountId = workspace.data.accountId;
    const device = makeFakeDeviceConsent({ stored: granted, accountId });
    const registry = makeCustomerDataRegistry(
      Layer.mergeAll(
        fakeCustomerDataLayer({ workspace, device: makeFakeDevice() }),
        device.layer
      )
    );
    try {
      await render(
        <RegistryContext.Provider value={registry}>
          <AppLocaleProvider locale="en-US">
            <Probe />
          </AppLocaleProvider>
        </RegistryContext.Provider>
      );
      await Effect.runPromise(
        eventually(() => workspace.calls.includes("getAccount"))
      );
      await act(async () => {
        device.check.settle(accountId, granted);
      });
      await Effect.runPromise(
        eventually(
          () =>
            workspace.calls.filter((call) => call === "getAccount").length === 2
        )
      );
      await Effect.runPromise(quietly);
      expect(seen.release?.paymentMethods).toBe(false);
      expect(workspace.calls).not.toContain("getSavedCards");
    } finally {
      registry.dispose();
    }
  });
});

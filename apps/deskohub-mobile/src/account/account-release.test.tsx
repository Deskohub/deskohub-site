import { afterAll, describe, expect, test } from "bun:test";
import { RegistryContext } from "@effect/atom-react";
import { Effect } from "effect";
import { makeFakeCustomerData } from "../customer-api/testing/customer-data-test-registry";
import { AppLocaleProvider } from "../i18n/locale-context";
import { clientRoot } from "../testing/client-root";
import { eventually } from "../testing/eventually";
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
  test("payment methods stay hidden while their flag hasn't loaded", async () => {
    const seen: { release?: AccountRelease } = {};
    function Probe() {
      seen.release = useAccountRelease();
      return null;
    }

    const { registry } = makeFakeCustomerData();
    try {
      await render(
        <RegistryContext.Provider value={registry}>
          <AppLocaleProvider locale="en-US">
            <Probe />
          </AppLocaleProvider>
        </RegistryContext.Provider>
      );
      expect(seen.release).toEqual({ paymentMethods: false });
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
});

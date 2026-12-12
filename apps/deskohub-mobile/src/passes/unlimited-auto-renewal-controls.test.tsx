import { afterAll, expect, mock, test } from "bun:test";
import { RegistryContext } from "@effect/atom-react";
import { Effect } from "effect";
import { act, createElement, type ReactNode, useEffect } from "react";
import { makeFakeCustomerData } from "../customer-api/testing/customer-data-test-registry";
import { fakeWorkspaceOrigin } from "../customer-api/testing/fake-workspace";
import { AppLocaleProvider } from "../i18n/locale-context";
import { m } from "../i18n/messages";
import { clientRoot } from "../testing/client-root";
import { eventually } from "../testing/eventually";

const reactNative = { ...(await import("react-native")) };
const openSitePage = mock(
  async (_url: string, _options?: { readonly failIfBlocked?: boolean }) => ({
    type: "opened" as const,
  })
);
mock.module("../auth/auth-client", () => ({
  apiOrigin: fakeWorkspaceOrigin,
}));
mock.module("../routing/open-site-page", () => ({ openSitePage }));
mock.module("expo-router", () => ({
  useFocusEffect: (effect: Parameters<typeof useEffect>[0]) =>
    useEffect(effect, [effect]),
  useIsFocused: () => true,
  useRouter: () => ({ push: () => undefined, replace: () => undefined }),
  Stack: ({ children }: { readonly children?: ReactNode }) =>
    createElement("div", null, children),
}));
mock.module("react-native", () => ({
  ...reactNative,
  Platform: {
    ...reactNative.Platform,
    OS: "web",
  },
  Animated: {
    ...reactNative.Animated,
    createAnimatedComponent: (component: unknown) => component,
  },
  Pressable: ({
    children,
    disabled,
    onPress,
  }: {
    readonly children?: ReactNode;
    readonly disabled?: boolean;
    readonly onPress?: () => void;
  }) =>
    createElement(
      "button",
      { type: "button", disabled, onClick: onPress },
      children
    ),
  Modal: ({
    children,
    visible,
  }: {
    readonly children?: ReactNode;
    readonly visible?: boolean;
  }) => (visible ? createElement("div", null, children) : null),
  Text: ({ children }: { readonly children?: ReactNode }) =>
    createElement("span", null, children),
  View: ({ children }: { readonly children?: ReactNode }) =>
    createElement("div", null, children),
}));
afterAll(() => {
  mock.module("react-native", () => reactNative);
});

const { ToastProvider } = await import("../ui/toast");
const { UnlimitedAutoRenewalControls } = await import(
  "./unlimited-auto-renewal-controls"
);
const { PassesScreen } = await import("./passes-screen");
const { render, container } = clientRoot({ keepFetch: true });

const passId = "642ef6b9-48aa-495f-83a8-9a53f4791692";
const renewalPath = `/en-US/passes/unlimited?renew=${passId}`;
const pass = {
  kind: "unlimited",
  passId,
  tier: "reserved-desk",
  status: "active",
  validFrom: "2026-11-08",
  lastUsableDate: "2026-12-07",
  today: { date: "2026-11-22", day: 15, totalDays: 30 },
  seatLabel: "14",
  renewalPath,
} satisfies import("@deskohub/workspace-customer-api").CustomerHeldUnlimitedPass;

const press = async (label: string) => {
  const button = [...container().querySelectorAll("button")].find(
    (candidate) => candidate.textContent?.trim() === label
  );
  if (!button) throw new Error(`Button not found: ${label}`);
  await act(async () => button.click());
};

test("the app confirms cancellation, refreshes after browser handoff, and leaves enrollment consent unchecked", async () => {
  openSitePage.mockClear();
  const { registry, workspace } = makeFakeCustomerData("linked");
  workspace.autoRenewals = {
    enrollmentAvailable: true,
    renewalEveryDays: 30,
    enrollmentTermsPath: "/en-US/terms#auto-renewal",
    renewals: [
      {
        orderId: passId,
        status: "pending",
        nextRenewalOn: "2026-12-01",
        amount: { value: 5200, exponent: 2, currency: "CZK" },
        canChangeCard: true,
        termsPath: "/en-US/terms#auto-renewal",
      },
    ],
  };
  Object.defineProperty(document, "visibilityState", {
    configurable: true,
    value: "visible",
  });
  try {
    await render(
      <AppLocaleProvider locale="en-US">
        <RegistryContext.Provider value={registry}>
          <ToastProvider>
            <UnlimitedAutoRenewalControls passes={[pass]} />
          </ToastProvider>
        </RegistryContext.Provider>
      </AppLocaleProvider>
    );
    await act(async () => {
      await Effect.runPromise(
        eventually(() =>
          container().textContent?.includes(
            m.passes_renewal_replace_card({}, { locale: "en-US" })
          )
        )
      );
    });

    await press(m.passes_renewal_replace_card({}, { locale: "en-US" }));
    expect(openSitePage).toHaveBeenLastCalledWith(
      `${fakeWorkspaceOrigin}/en-US/account/passes`,
      { failIfBlocked: true }
    );
    const firstStatusRead = workspace.calls.filter(
      (call) => call === "getUnlimitedAutoRenewals"
    ).length;
    await act(async () =>
      document.dispatchEvent(new Event("visibilitychange"))
    );
    await act(async () => {
      await Effect.runPromise(
        eventually(
          () =>
            workspace.calls.filter(
              (call) => call === "getUnlimitedAutoRenewals"
            ).length > firstStatusRead
        )
      );
    });

    await press(m.passes_renewal_cancel({}, { locale: "en-US" }));
    expect(container().textContent).toContain(
      m.passes_renewal_confirm_prompt({}, { locale: "en-US" })
    );
    expect(workspace.calls).not.toContain("cancelUnlimitedAutoRenewal");

    await press(m.passes_renewal_confirm({}, { locale: "en-US" }));
    await act(async () => {
      await Effect.runPromise(
        eventually(() =>
          container().textContent?.includes(
            m.passes_renewal_stopped({}, { locale: "en-US" })
          )
        )
      );
    });
    expect(workspace.calls).toContain("cancelUnlimitedAutoRenewal");

    await press(m.passes_renewal_start({}, { locale: "en-US" }));
    expect(openSitePage).toHaveBeenLastCalledWith(
      `${fakeWorkspaceOrigin}${renewalPath}`,
      { failIfBlocked: true }
    );
    expect(openSitePage.mock.calls.at(-1)?.[0]).not.toContain("autoRenew=true");
  } finally {
    registry.dispose();
  }
});

test("a lost cancellation response closes the obsolete dialog when status confirms it", async () => {
  const { registry, workspace } = makeFakeCustomerData("linked");
  workspace.autoRenewals = {
    enrollmentAvailable: false,
    renewalEveryDays: 30,
    renewals: [
      {
        orderId: passId,
        status: "pending",
        nextRenewalOn: "2026-12-01",
        amount: { value: 5200, exponent: 2, currency: "CZK" },
        canChangeCard: true,
        termsPath: "/en-US/terms#auto-renewal",
      },
    ],
  };
  workspace.fail("cancelUnlimitedAutoRenewal", "unreadable-answer");
  try {
    await render(
      <AppLocaleProvider locale="en-US">
        <RegistryContext.Provider value={registry}>
          <ToastProvider>
            <UnlimitedAutoRenewalControls passes={[pass]} />
          </ToastProvider>
        </RegistryContext.Provider>
      </AppLocaleProvider>
    );
    await act(async () => {
      await Effect.runPromise(
        eventually(() =>
          container().textContent?.includes(
            m.passes_renewal_cancel({}, { locale: "en-US" })
          )
        )
      );
    });
    await press(m.passes_renewal_cancel({}, { locale: "en-US" }));
    await press(m.passes_renewal_confirm({}, { locale: "en-US" }));

    await act(async () => {
      await Effect.runPromise(
        eventually(() =>
          container().textContent?.includes(
            m.passes_renewal_stopped({}, { locale: "en-US" })
          )
        )
      );
    });
    expect(container().textContent).not.toContain(
      m.passes_renewal_confirm_prompt({}, { locale: "en-US" })
    );
    expect(container().textContent).not.toContain(
      m.passes_renewal_error({}, { locale: "en-US" })
    );
  } finally {
    registry.dispose();
  }
});

test("an unresolved cancellation closes the dialog and reports an unknown outcome", async () => {
  const { registry, workspace } = makeFakeCustomerData("linked");
  workspace.autoRenewals = {
    enrollmentAvailable: false,
    renewalEveryDays: 30,
    renewals: [
      {
        orderId: passId,
        status: "pending",
        nextRenewalOn: "2026-12-01",
        amount: { value: 5200, exponent: 2, currency: "CZK" },
        canChangeCard: true,
        termsPath: "/en-US/terms#auto-renewal",
      },
    ],
  };
  workspace.autoRenewalCancellationApplied = false;
  workspace.fail("cancelUnlimitedAutoRenewal", "unreadable-answer");
  try {
    await render(
      <AppLocaleProvider locale="en-US">
        <RegistryContext.Provider value={registry}>
          <ToastProvider>
            <UnlimitedAutoRenewalControls passes={[pass]} />
          </ToastProvider>
        </RegistryContext.Provider>
      </AppLocaleProvider>
    );
    await act(async () => {
      await Effect.runPromise(
        eventually(() =>
          container().textContent?.includes(
            m.passes_renewal_cancel({}, { locale: "en-US" })
          )
        )
      );
    });
    await press(m.passes_renewal_cancel({}, { locale: "en-US" }));
    await press(m.passes_renewal_confirm({}, { locale: "en-US" }));

    await act(async () => {
      await Effect.runPromise(
        eventually(() =>
          container().textContent?.includes(
            m.passes_renewal_cancel_unconfirmed({}, { locale: "en-US" })
          )
        )
      );
    });
    expect(container().textContent).not.toContain(
      m.passes_renewal_confirm_prompt({}, { locale: "en-US" })
    );
    expect(container().textContent).not.toContain(
      m.passes_renewal_error({}, { locale: "en-US" })
    );
    expect(container().textContent).toContain("Planned renewal on Dec 1, 2026");
  } finally {
    registry.dispose();
  }
});

test("existing renewal controls remain available when pass listing and sales are closed", async () => {
  const { registry, workspace } = makeFakeCustomerData("linked");
  workspace.autoRenewals = {
    enrollmentAvailable: false,
    renewalEveryDays: 30,
    renewals: [
      {
        orderId: passId,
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
      <AppLocaleProvider locale="en-US">
        <RegistryContext.Provider value={registry}>
          <ToastProvider>
            <PassesScreen />
          </ToastProvider>
        </RegistryContext.Provider>
      </AppLocaleProvider>
    );
    await act(async () => {
      await Effect.runPromise(
        eventually(() =>
          [...container().querySelectorAll("button")].some(
            (button) =>
              button.textContent?.trim() ===
              m.passes_renewal_cancel({}, { locale: "en-US" })
          )
        )
      );
    });
    expect(container().textContent).toContain(
      m.passes_renewal_scope({}, { locale: "en-US" })
    );
    expect(container().textContent).not.toContain(
      m.passes_buy({}, { locale: "en-US" })
    );
    expect(container().textContent).not.toContain(
      m.passes_renewal_start({}, { locale: "en-US" })
    );
  } finally {
    registry.dispose();
  }
});

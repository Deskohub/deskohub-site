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
const push = mock((_href: unknown) => undefined);
const openSitePage = mock(
  async (_url: string, _options?: { readonly failIfBlocked?: boolean }) => ({
    type: "opened" as const,
  })
);
mock.module("../auth/auth-client", () => ({
  apiOrigin: fakeWorkspaceOrigin,
}));
const { appBrowserTabColors } = await import("../routing/open-site-page");
mock.module("../routing/open-site-page", () => ({
  openSitePage,
  appBrowserTabColors,
}));
mock.module("expo-router", () => ({
  useFocusEffect: (effect: Parameters<typeof useEffect>[0]) =>
    useEffect(effect, [effect]),
  useIsFocused: () => true,
  useRouter: () => ({ push, replace: () => undefined }),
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
  Text: ({
    children,
    "aria-live": live,
  }: {
    readonly children?: ReactNode;
    readonly "aria-live"?: "polite";
  }) => createElement("span", { "aria-live": live }, children),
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
const { PassPurchaseStatusScreen } = await import(
  "./purchase/status/pass-purchase-status-screen"
);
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

test.each([
  [
    "in-progress",
    { status: "pending", inProgress: true },
    m.passes_renewal_in_progress({}, { locale: "en-US" }),
  ],
  [
    "payment-failed",
    { status: "cancelled", failure: "payment-failed" },
    m.passes_renewal_payment_failed({}, { locale: "en-US" }),
  ],
  [
    "not-renewed",
    { status: "cancelled", failure: "not-renewed" },
    m.passes_renewal_not_renewed({}, { locale: "en-US" }),
  ],
] as const)(
  "the app says when a renewal is %s",
  async (_label, state, copy) => {
    const { registry, workspace } = makeFakeCustomerData("linked");
    workspace.autoRenewals = {
      enrollmentAvailable: false,
      renewalEveryDays: 30,
      renewals: [
        {
          orderId: passId,
          ...state,
          nextRenewalOn: "2026-12-01",
          amount: { value: 5200, exponent: 2, currency: "CZK" },
          canChangeCard: false,
          termsPath: "/en-US/terms#auto-renewal",
        },
      ],
    };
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
          eventually(() => container().textContent?.includes(copy))
        );
      });
      // A renewal under way can still be stopped for the periods after it.
      expect(
        container().textContent?.includes(
          m.passes_renewal_cancel({}, { locale: "en-US" })
        )
      ).toBe(state.status === "pending");
    } finally {
      registry.dispose();
    }
  }
);

test("the app says before and after a stop that a charge may be under way", async () => {
  const show = async (
    state:
      | { readonly status: "pending"; readonly inProgress: true }
      | { readonly status: "cancelled"; readonly inProgress?: true }
  ) => {
    const { registry, workspace } = makeFakeCustomerData("linked");
    workspace.autoRenewals = {
      enrollmentAvailable: false,
      renewalEveryDays: 30,
      renewals: [
        { orderId: passId, ...state, termsPath: "/en-US/terms#auto-renewal" },
      ],
    };
    await render(
      <AppLocaleProvider locale="en-US">
        <RegistryContext.Provider value={registry}>
          <ToastProvider>
            <UnlimitedAutoRenewalControls passes={[pass]} />
          </ToastProvider>
        </RegistryContext.Provider>
      </AppLocaleProvider>
    );
    const shown =
      state.status === "pending"
        ? m.passes_renewal_in_progress({}, { locale: "en-US" })
        : m.passes_renewal_stopped({}, { locale: "en-US" });
    await act(async () => {
      await Effect.runPromise(
        eventually(() => container().textContent?.includes(shown))
      );
    });
    return registry;
  };

  const due = await show({ status: "pending", inProgress: true });
  try {
    await press(m.passes_renewal_cancel({}, { locale: "en-US" }));
    expect(container().textContent).toContain(
      m.passes_renewal_confirm_under_way({}, { locale: "en-US" })
    );
  } finally {
    due.dispose();
  }

  const underWay = m.passes_renewal_stopped_under_way({}, { locale: "en-US" });
  const stopped = await show({ status: "cancelled", inProgress: true });
  expect(container().textContent).toContain(underWay);
  stopped.dispose();
  const settled = await show({ status: "cancelled" });
  expect(container().textContent).not.toContain(underWay);
  settled.dispose();
});

const unclearCancellations = (
  ["unreadable-answer", "unavailable-once-applied"] as const
).flatMap((answer) =>
  (["customer", "replaced", "pending", "unavailable"] as const).map(
    (result) => [answer, result] as const
  )
);

test.each(unclearCancellations)(
  "a cancellation whose answer was %s closes the dialog and shows what the check found (%s)",
  async (answer, result) => {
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
    workspace.fail("cancelUnlimitedAutoRenewal", answer);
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
      // A replacement may settle after the customer opened the dialog.
      if (result === "replaced") {
        workspace.autoRenewals = {
          ...workspace.autoRenewals,
          renewals: [
            {
              orderId: passId,
              status: "cancelled",
              reason: "replaced",
              termsPath: "/en-US/terms#auto-renewal",
            },
            {
              orderId: "642ef6b9-48aa-495f-83a8-9a53f4791693",
              status: "pending",
              nextRenewalOn: "2026-12-31",
              amount: { value: 5200, exponent: 2, currency: "CZK" },
              termsPath: "/en-US/terms#auto-renewal",
            },
          ],
        };
      }
      if (result === "pending")
        workspace.autoRenewalCancellationApplied = false;
      if (result === "unavailable")
        workspace.fail("getUnlimitedAutoRenewals", "service-unavailable", 3);
      await press(m.passes_renewal_confirm({}, { locale: "en-US" }));

      const options = { locale: "en-US" } as const;
      const stopped = m.passes_renewal_stopped({}, options);
      const replaced = m.passes_renewal_replaced({}, options);
      const notStopped = m.passes_renewal_not_stopped({}, options);
      const unknown = m.passes_renewal_cancel_unconfirmed({}, options);
      const expected = {
        customer: stopped,
        replaced,
        pending: notStopped,
        unavailable: unknown,
      };
      await act(async () => {
        await Effect.runPromise(
          eventually(() =>
            [...container().querySelectorAll("span[aria-live]")].some(
              (region) => region.textContent === expected[result]
            )
          )
        );
      });
      const text = container().textContent;
      expect(text).not.toContain(m.passes_renewal_confirm_prompt({}, options));
      expect(text).not.toContain(m.passes_renewal_error({}, options));
      expect(
        workspace.calls.filter((name) => name === "cancelUnlimitedAutoRenewal")
      ).toHaveLength(1);
      if (result === "replaced") {
        expect(text).toContain("Planned renewal on Dec 31, 2026");
        expect(text).not.toContain(stopped);
        expect(text).not.toContain(unknown);
      }
      if (result === "pending")
        expect(text).toContain("Planned renewal on Dec 1, 2026");
    } finally {
      registry.dispose();
    }
  }
);

test.each(["other", "none", "nothing readable"] as const)(
  "a stop with an unclear answer says so when the renewal is no longer listed (%s left)",
  async (left) => {
    const { registry, workspace } = makeFakeCustomerData("linked");
    const renewal = {
      orderId: passId,
      status: "pending",
      nextRenewalOn: "2026-12-01",
      amount: { value: 5200, exponent: 2, currency: "CZK" },
      termsPath: "/en-US/terms#auto-renewal",
    } as const;
    const other = {
      ...renewal,
      orderId: "642ef6b9-48aa-495f-83a8-9a53f4791693",
    };
    workspace.autoRenewals = {
      enrollmentAvailable: false,
      renewalEveryDays: 30,
      renewals: [renewal],
    };
    workspace.fail("cancelUnlimitedAutoRenewal", "transport-failure");
    const options = { locale: "en-US" } as const;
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
              m.passes_renewal_cancel({}, options)
            )
          )
        );
      });
      await press(m.passes_renewal_cancel({}, options));
      if (left === "nothing readable") workspace.autoRenewalsWithheld = true;
      workspace.autoRenewals = {
        ...workspace.autoRenewals,
        renewals: left === "other" ? [other] : [],
      };
      await press(m.passes_renewal_confirm({}, options));

      // It asks for an email: there is nothing left to press here.
      const message = m.passes_renewal_cancel_unconfirmed_after_reason(
        {},
        options
      );
      await act(async () => {
        await Effect.runPromise(
          eventually(() => container().textContent?.includes(message))
        );
      });
      expect(
        container().textContent?.includes(m.passes_renewal_scope({}, options))
      ).toBe(left === "other");
    } finally {
      registry.dispose();
    }
  }
);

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

test.each([
  ["sent", m.passes_delivery_sent],
  ["failed", m.passes_delivery_failed],
  ["pending", m.passes_delivery_pending],
  ["not_sent", m.passes_delivery_not_sent],
] as const)(
  "gift delivery %s is separate from claim status and opens the buyer order",
  async (invitation, label) => {
    const { registry, workspace } = makeFakeCustomerData("linked");
    workspace.passList = {
      held: [],
      boughtForOthers: [
        {
          passId,
          product: { kind: "entry-pack", tier: "open-space", size: 5 },
          invitation,
          claimed: false,
          canResend: invitation === "failed",
        },
      ],
    };
    push.mockClear();
    const locale = "en-US";
    try {
      await render(
        <AppLocaleProvider locale={locale}>
          <RegistryContext.Provider value={registry}>
            <ToastProvider>
              <PassesScreen />
            </ToastProvider>
          </RegistryContext.Provider>
        </AppLocaleProvider>
      );
      await act(async () => {
        await Effect.runPromise(
          eventually(
            () =>
              container().textContent?.includes(label({}, { locale })) === true
          )
        );
      });
      expect(container().textContent).toContain(
        m.passes_unclaimed({}, { locale })
      );
      expect(
        container().textContent?.includes(m.passes_resend({}, { locale }))
      ).toBe(invitation === "failed");
      await press(m.passes_gift_order({}, { locale }));
      expect(push).toHaveBeenCalledWith({
        pathname: "/passes/purchases/[orderId]",
        params: { orderId: passId },
      });
    } finally {
      await render(null);
      registry.dispose();
    }
  }
);

test("a paid gift opens the authenticated order page only on buyer request", async () => {
  const { registry, workspace } = makeFakeCustomerData("linked");
  const locale = "en-US";
  const statusPath = `/en-US/reservation/status/${passId}`;
  workspace.passPurchaseStatus = {
    orderId: passId,
    status: "paid",
    gift: true,
    productKind: "entry-pack",
    tier: "open-space",
    statusPath,
  };
  openSitePage.mockClear();
  try {
    await render(
      <AppLocaleProvider locale={locale}>
        <RegistryContext.Provider value={registry}>
          <ToastProvider>
            <PassPurchaseStatusScreen
              orderId={passId}
              afterPayment={false}
              onClose={() => undefined}
            />
          </ToastProvider>
        </RegistryContext.Provider>
      </AppLocaleProvider>
    );
    const label = m.passes_view_order({}, { locale });
    await act(async () => {
      await Effect.runPromise(
        eventually(() => container().textContent?.includes(label) === true)
      );
    });
    expect(openSitePage).not.toHaveBeenCalled();
    await press(label);
    expect(openSitePage).toHaveBeenCalledWith(
      new URL(statusPath, fakeWorkspaceOrigin).href,
      { failIfBlocked: true }
    );
  } finally {
    await render(null);
    registry.dispose();
  }
});

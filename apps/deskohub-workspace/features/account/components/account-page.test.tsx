import {
  afterAll,
  afterEach,
  beforeAll,
  describe,
  expect,
  mock,
  test,
} from "bun:test";
import assert from "node:assert/strict";
import { testEmailAddress } from "@deskohub/test-email";
import { useEffect, useState } from "react";
import type { AccountUnlimitedPasses } from "@/features/account/account-unlimited-passes.server";
import type * as AccountActions from "@/features/account/actions";
import type {
  CustomerInvoiceHistory,
  CustomerReservationHistory,
  CustomerSavedCards,
} from "@/features/account/contracts";
import { type Locale, m } from "@/features/i18n";
import { orderIdSchema } from "@/features/order";
import {
  formatReferralInvitationDiscount,
  parseReferralCode,
} from "@/features/referrals/client";
import {
  workspaceRouterPush,
  workspaceRouterRefresh,
  workspaceRouterReplace,
  workspaceUseSearchParams,
} from "@/shared/testing/workspace-component-module-mocks";
import {
  flushWorkspaceComponentWork,
  registerWorkspaceComponentTestEnv,
  unregisterWorkspaceComponentTestEnv,
} from "@/shared/testing/workspace-component-test-env";
import type { CustomerAccountPageState } from "../page-data.server";
import { unavailableSavedCardActions } from "./saved-card-actions.test-utils";

registerWorkspaceComponentTestEnv();
const { act, cleanup, fireEvent, render, waitFor, within } = await import(
  "@testing-library/react"
);

const adaAddress = testEmailAddress("ada");

// A settled history React reads without suspending, so every rerender
// commits at once; the panel's loading states have their own tests.
const emptyInvoiceHistory: CustomerInvoiceHistory = { kind: "empty" };
const loadedInvoiceHistory = Object.assign(
  Promise.resolve(emptyInvoiceHistory),
  { status: "fulfilled", value: emptyInvoiceHistory }
);
const loadInvoiceHistory = mock(() => loadedInvoiceHistory);
const savedCard = {
  contractId: "dhcardcontract0001",
  circuit: "VISA",
  suffix: "4242",
} as const;
const loadedSavedCards: CustomerSavedCards = {
  kind: "loaded",
  cards: [savedCard],
};
const settledSavedCards = Object.assign(Promise.resolve(loadedSavedCards), {
  status: "fulfilled",
  value: loadedSavedCards,
});
const loadSavedCards = mock(() => settledSavedCards);

const signInMagicLink = mock(() => Promise.resolve({ error: null }));
const getSession = mock(() => Promise.resolve({ data: null, error: null }));
const refreshAnalyticsAccountIdentity = mock(() => Promise.resolve());
const acknowledgeSignupReferralNotice = mock<
  typeof AccountActions.acknowledgeSignupReferralNotice
>(() => Promise.resolve({ data: { status: "acknowledged" } }));
const completeCustomerProfile = mock<
  typeof AccountActions.completeCustomerProfile
>(() => Promise.resolve({ data: { status: "completed" } }));

type ActionResult<Data> = {
  readonly data?: Data;
  readonly serverError?: string;
  readonly validationErrors?: unknown;
};
mock.module("@/features/account/account-exit", () => ({
  beginAccountExit: () => ({ left: () => undefined, stayed: () => undefined }),
  signOutOfAccount: () => Promise.resolve("signed-out"),
}));
mock.module("@/features/account/analytics-identity", () => ({
  countAnalyticsAccountChanges: () => 0,
  getAnalyticsAccountIdentity: () => ({ status: "anonymous" }),
  refreshAnalyticsAccountIdentity,
  subscribeAnalyticsAccountIdentity: () => () => undefined,
}));
let pathname = "/en-US/account";
const nextNavigation = await import("next/navigation");
mock.module("next/navigation", () => ({
  ...nextNavigation,
  unstable_rethrow: (cause: unknown) => {
    throw cause;
  },
  usePathname: () => pathname,
  useRouter: () => ({
    push: workspaceRouterPush,
    refresh: workspaceRouterRefresh,
    replace: workspaceRouterReplace,
  }),
  useSearchParams: workspaceUseSearchParams,
}));
mock.module("@/shared/utils/use-workspace-action", () => ({
  useWorkspaceAction: <Input, Data>(
    action: (input: Input) => Promise<ActionResult<Data>>,
    options?: {
      readonly onSuccess?: (args: {
        readonly data: Data | undefined;
        readonly input: Input;
      }) => void;
    }
  ) => {
    const [result, setResult] = useState<ActionResult<Data>>({});
    const [isExecuting, setExecuting] = useState(false);
    return {
      result,
      isExecuting,
      execute: (input: Input) => {
        setExecuting(true);
        void action(input).then((nextResult) => {
          setExecuting(false);
          setResult(nextResult);
          if (
            nextResult.serverError === undefined &&
            nextResult.validationErrors === undefined
          ) {
            options?.onSuccess?.({ data: nextResult.data, input });
          }
        });
      },
      reset: () => setResult({}),
    };
  },
}));
mock.module("@/features/account/actions", () => ({
  acknowledgeSignupReferralNotice,
  lookupAresBusiness: () =>
    Promise.resolve({ data: { status: "not-found", message: "" } }),
  completeCustomerProfile,
  readCustomerProfile: () => Promise.resolve({ serverError: "unused" }),
  updateCustomerProfile: () => Promise.resolve({ data: { status: "updated" } }),
  updateLocalePreference: () => Promise.resolve({ data: { status: "saved" } }),
  deleteCustomerAccount: () => Promise.resolve({ data: { status: "deleted" } }),
}));

mock.module("@/features/passes/entry-pack-gift-actions", () => ({
  resendEntryPackInvitation: () => Promise.resolve("unavailable"),
}));

mock.module(
  "@/features/account/saved-card-actions",
  unavailableSavedCardActions
);

mock.module("@/features/account/unlimited-auto-renewal-actions", () => ({
  cancelAccountUnlimitedAutoRenewal: () =>
    Promise.resolve({ data: { status: "unavailable" } }),
  readAccountUnlimitedAutoRenewal: () =>
    Promise.resolve({ serverError: "unused" }),
}));

mock.module(
  "@/features/withdrawal/components/reservation-withdrawal-link",
  () => ({ ReservationWithdrawalLink: () => null })
);

mock.module("@/features/account/avatar-actions", () => ({
  prepareCustomerAvatarUpload: () => Promise.resolve({ serverError: "unused" }),
  commitCustomerAvatarUpload: () =>
    Promise.resolve({ data: { status: "retryable" } }),
  removeCustomerAvatar: () => Promise.resolve({ data: { status: "removed" } }),
  uploadCustomerAvatar: () =>
    Promise.resolve({
      data: {
        avatar: { url: "https://res.cloudinary.test/avatar.webp", version: 1 },
        status: "uploaded",
      },
    }),
}));
type MarketingPreferenceSaveInput = {
  readonly confirmed: true;
  readonly context: string;
  readonly granted: boolean;
  readonly locale: Locale;
  readonly source: "link" | "account";
};

type MarketingManagementInput = {
  readonly context: string;
};

type LegalActionResult = ActionResult<{ readonly status: string }>;

const saveMarketingPreferencesAction = mock(
  (_input: MarketingPreferenceSaveInput): Promise<LegalActionResult> =>
    Promise.resolve({ data: { status: "saved" } })
);
const confirmMarketingManagementAction = mock(
  (_input: MarketingManagementInput): Promise<LegalActionResult> =>
    Promise.resolve({ data: { status: "confirmed" } })
);
const clearMarketingManagementAction = mock(
  (_input: MarketingManagementInput): Promise<LegalActionResult> =>
    Promise.resolve({ data: { status: "cleared" } })
);

mock.module("@/features/legal/actions", () => ({
  clearMarketingManagementAction,
  confirmMarketingManagementAction,
  saveMarketingPreferencesAction,
}));
mock.module("@/features/account/auth.client", () => ({
  authClient: {
    getSession,
    signIn: { magicLink: signInMagicLink },
  },
}));

class TestResizeObserver implements ResizeObserver {
  readonly callback: ResizeObserverCallback;

  constructor(callback: ResizeObserverCallback) {
    this.callback = callback;
  }

  disconnect() {}

  observe(_target: Element) {}

  unobserve(_target: Element) {}
}

const originalResizeObserver = globalThis.ResizeObserver;
const en = { locale: "en-US" } as const;

const linkedState = {
  kind: "linked",
  deletion: "offered",
  email: adaAddress,
  profile: {
    firstName: "Ada",
    lastName: "Lovelace",
    phone: null,
    billing: null,
  },
  history: {
    kind: "available",
    groups: { current: [], past: [], unavailable: [] },
  },
  avatar: { kind: "hidden" },
  referralsEnabled: true,
} as const;

describe("AccountPage states", () => {
  beforeAll(() => {
    registerWorkspaceComponentTestEnv();
    globalThis.ResizeObserver = TestResizeObserver;
  });

  afterEach(() => {
    cleanup();
    pathname = "/en-US/account";
    completeCustomerProfile.mockClear();
    workspaceRouterRefresh.mockClear();
    workspaceRouterRefresh.mockImplementation(() => undefined);
    workspaceRouterReplace.mockClear();
    refreshAnalyticsAccountIdentity.mockClear();
    workspaceUseSearchParams.mockReturnValue(new URLSearchParams());
    getSession.mockClear();
    loadInvoiceHistory.mockClear();
    loadSavedCards.mockClear();
  });

  afterAll(async () => {
    cleanup();
    await flushWorkspaceComponentWork();
    globalThis.ResizeObserver = originalResizeObserver;
    await unregisterWorkspaceComponentTestEnv();
  });

  const renderState = async (
    state: CustomerAccountPageState,
    locale: "en-US" | "cs-CZ" = "en-US",
    unlimitedPasses?: AccountUnlimitedPasses,
    savedCardsEnabled = true
  ) => {
    const { AccountPage } = await import("./account-page");
    if (state.kind === "unauthenticated") {
      return render(
        <AccountPage
          loadInvoiceHistory={loadInvoiceHistory}
          loadSavedCards={loadSavedCards}
          locale={locale}
          state={state}
          unlimitedPasses={unlimitedPasses}
        />
      );
    }

    const { AccountLayoutShell } = await import("./account-layout-shell");
    const signedIn =
      state.kind !== "unauthenticated" && state.kind !== "unavailable";
    const view = render(
      <AccountLayoutShell
        locale={locale}
        passkeysEnabled={"passkeys" in state && state.passkeys !== undefined}
        referralsEnabled
        signedIn={signedIn}
      >
        <AccountPage
          loadInvoiceHistory={loadInvoiceHistory}
          loadSavedCards={savedCardsEnabled ? loadSavedCards : undefined}
          locale={locale}
          state={state}
          unlimitedPasses={unlimitedPasses}
        />
      </AccountLayoutShell>
    );

    expect(view.container.querySelectorAll("main")).toHaveLength(1);
    expect(
      within(view.container).getAllByRole("heading", { level: 1 })
    ).toHaveLength(1);
    expect(
      within(view.container).getAllByText(m.accountTitle({}, { locale }))
    ).toHaveLength(1);
    expect(view.container.querySelectorAll("#account-sign-out")).toHaveLength(
      signedIn ? 1 : 0
    );

    return view;
  };

  test("asks for profile completion with the read-only verified email", async () => {
    const view = await renderState({
      kind: "completion-required",
      deletion: "offered",
      referralsEnabled: true,
      email: adaAddress,
    });

    expect(
      view.getByRole("heading", {
        level: 2,
        name: m.accountCompletionTitle({}, en),
      })
    ).toBeTruthy();
    const email = view.getByLabelText(m.accountProfileEmailLabel({}, en));
    expect(email).toHaveProperty("value", adaAddress);
    expect(email).toHaveProperty("readOnly", true);
    expect(
      view.getByLabelText(m.accountProfileFirstNameLabel({}, en))
    ).toBeTruthy();
    expect(view.getByText(m.accountSignOut({}, en))).toBeTruthy();
    await act(async () => {
      fireEvent.click(
        view.getByRole("button", { name: m.accountDeletionButton({}, en) })
      );
    });
    expect(
      view.getByRole("button", { name: m.accountDeletionConfirm({}, en) })
    ).toBeTruthy();
  });

  const authoredHistory: CustomerReservationHistory = {
    kind: "available",
    groups: {
      current: [
        {
          id: "workspace-reservation-1",
          workspaceReservationId: "workspace-reservation-1",
          party: { kind: "booked-for", customerName: "Karla Ukázková" },
          product: { kind: "meeting-room" },
          startsAt: "2999-01-01T10:00:00.000Z",
          endsAt: "2999-01-01T11:00:00.000Z",
          seats: 4,
          status: "confirmed",
        },
      ],
      past: [],
      unavailable: [],
    },
  };

  test("shows the reservation an account booked for someone else beside profile completion", async () => {
    const view = await renderState({
      kind: "completion-required",
      deletion: "offered",
      referralsEnabled: true,
      email: adaAddress,
      history: authoredHistory,
    });

    expect(
      view.getByText(
        m.accountReservationBookedFor({ name: "Karla Ukázková" }, en)
      )
    ).toBeTruthy();
    expect(
      view.getByRole("heading", {
        level: 2,
        name: m.accountCompletionTitle({}, en),
      })
    ).toBeTruthy();
  });

  test("shows the reservation an account booked for someone else beside the support notice", async () => {
    const view = await renderState({
      kind: "support-required",
      deletion: "offered",
      email: adaAddress,
      history: authoredHistory,
    });

    expect(
      view.getByText(
        m.accountReservationBookedFor({ name: "Karla Ukázková" }, en)
      )
    ).toBeTruthy();
    expect(
      view.getByRole("heading", {
        level: 2,
        name: m.accountSupportTitle({}, en),
      })
    ).toBeTruthy();
    expect(view.queryByText(m.accountProfileSave({}, en))).toBeNull();
  });

  test("shows a review account's sandbox reservations beside its card, without profile completion or PIN links", async () => {
    const view = await renderState({
      kind: "review-account",
      deletion: "withheld",
      email: adaAddress,
      history: {
        kind: "available",
        groups: {
          current: [
            {
              id: "review-sample-order",
              workspaceReservationId: "review-sample-order",
              reviewSandbox: true,
              product: { kind: "meeting-room" },
              startsAt: "2999-01-01T10:00:00.000Z",
              endsAt: "2999-01-01T11:00:00.000Z",
              seats: 1,
              status: "confirmed",
            },
          ],
          past: [],
          unavailable: [],
        },
      },
    });
    const hrefs = view
      .getAllByRole("link")
      .map((link) => link.getAttribute("href") ?? "");

    expect(
      view.container.querySelector("#account-review-account")
    ).toBeTruthy();
    expect(
      view.container.querySelector("#account-completion-required")
    ).toBeNull();
    expect(
      hrefs.some((href) =>
        href.endsWith("/reservation/status/review-sample-order")
      )
    ).toBe(true);
    expect(hrefs.some((href) => href.includes("/reservation/access/"))).toBe(
      false
    );
    expect(loadInvoiceHistory).toHaveBeenCalledTimes(1);
    expect(
      view.container.querySelector('[data-slot="invoice-history"]')
    ).toBeTruthy();
    expect(loadSavedCards).not.toHaveBeenCalled();
    expect(
      view.queryByText(m.accountBillingPaymentMethodsTitle({}, en))
    ).toBeNull();
  });

  test("offers a review account no account deletion", async () => {
    const view = await renderState({
      kind: "review-account",
      deletion: "withheld",
      email: adaAddress,
      history: {
        kind: "available",
        groups: { current: [], past: [], unavailable: [] },
      },
    });

    expect(
      view.container.querySelector("#account-review-account")
    ).toBeTruthy();
    expect(view.container.querySelector("#delete-account-trigger")).toBeNull();
  });

  test("offers no account deletion while deletion eligibility is unknown", async () => {
    const view = await renderState({
      kind: "authenticated-unavailable",
      deletion: "withheld",
      email: adaAddress,
    });

    expect(
      view.container.querySelector("#account-profile-unavailable")
    ).toBeTruthy();
    expect(view.container.querySelector("#delete-account-trigger")).toBeNull();
  });

  test("renders the linked account with profile, reservations, sign out, and deletion", async () => {
    const view = await renderState(linkedState);
    const sectionNavigation = within(
      view.getByRole("group", { name: m.accountSectionLabel({}, en) })
    );

    expect(view.getByText(m.accountTitle({}, en))).toBeTruthy();
    expect(
      sectionNavigation.getByRole("link", {
        name: new RegExp(`^${m.accountSectionReservations({}, en)}`),
      })
    ).toBeTruthy();
    expect(view.getByText(m.accountDeletionButton({}, en))).toBeTruthy();
    expect(view.getByText(m.accountSignOut({}, en))).toBeTruthy();
    expect(view.container.querySelectorAll("main")).toHaveLength(1);

    fireEvent.click(
      sectionNavigation.getByRole("link", {
        name: m.accountSectionProfile({}, en),
      })
    );
    expect(view.getByText(m.accountProfileSave({}, en))).toBeTruthy();
    expect(view.getByText("Ada Lovelace")).toBeTruthy();
    expect(view.getByText(adaAddress)).toBeTruthy();

    fireEvent.click(
      sectionNavigation.getByRole("link", {
        name: m.accountSectionBilling({}, en),
      })
    );
    expect(view.getByText(m.accountBillingDetailsTitle({}, en))).toBeTruthy();
    expect(view.getByText(m.accountProfileSave({}, en))).toBeTruthy();
  });

  test("streams the invoice history into its own Billing panel beside the billing form", async () => {
    const view = await renderState(linkedState);
    const invoicePanel = view.container.querySelector(
      '[data-slot="invoice-history"]'
    );

    expect(loadInvoiceHistory).toHaveBeenCalledTimes(1);
    expect(invoicePanel?.closest("[hidden]")).toBeTruthy();

    fireEvent.click(
      within(
        view.getByRole("group", { name: m.accountSectionLabel({}, en) })
      ).getByRole("link", { name: m.accountSectionBilling({}, en) })
    );

    const billingForm = view
      .getByText(m.accountBillingDetailsTitle({}, en))
      .closest('[data-slot="account-section-panel"]');
    expect(invoicePanel?.closest("[hidden]")).toBeNull();
    expect(billingForm).toBeTruthy();
    expect(billingForm?.contains(invoicePanel ?? null)).toBe(false);
    expect(
      invoicePanel?.querySelector('[data-slot="invoice-history-empty"]')
    ).toBeTruthy();
  });

  test("a linked account with saved cards disabled does not load or render them", async () => {
    const view = await renderState(linkedState, "en-US", undefined, false);
    expect(loadSavedCards).not.toHaveBeenCalled();
    expect(view.container.querySelector('[data-slot="saved-card"]')).toBeNull();
  });

  test("streams a linked account's saved cards into the Billing panel", async () => {
    const view = await renderState(linkedState);

    expect(loadSavedCards).toHaveBeenCalledTimes(1);
    fireEvent.click(
      within(
        view.getByRole("group", { name: m.accountSectionLabel({}, en) })
      ).getByRole("link", { name: m.accountSectionBilling({}, en) })
    );

    const billingPanel = view
      .getByText(m.accountBillingDetailsTitle({}, en))
      .closest('[data-slot="account-section-panel"]');
    assert(billingPanel instanceof HTMLElement);
    const savedCards = within(billingPanel).getByRole("list", {
      name: m.accountBillingPaymentMethodsTitle({}, en),
    });
    expect(
      within(savedCards).getByText(
        m.accountSavedCardDisplayWithSuffix(
          { circuit: "Visa", suffix: savedCard.suffix },
          en
        )
      )
    ).toBeTruthy();
  });

  test("submits the remembered referral code with completion and shows its outcome after the refresh", async () => {
    completeCustomerProfile.mockImplementationOnce(() =>
      Promise.resolve({
        data: { status: "completed", referral: { status: "applied" } },
      })
    );
    const referralCode = parseReferralCode("RFL12345");
    if (referralCode === undefined) throw new Error("invalid referral code");
    function ProfileCompletionRefreshJourney() {
      const [state, setState] = useState<CustomerAccountPageState>({
        kind: "completion-required",
        deletion: "offered",
        referralsEnabled: true,
        email: adaAddress,
        referralCode,
      });
      useEffect(() => {
        workspaceRouterRefresh.mockImplementation(() => {
          setState({ ...linkedState, signupReferral: { status: "applied" } });
          return undefined;
        });
      }, []);

      return (
        <AccountLayoutShell locale="en-US" signedIn>
          <AccountPage
            loadInvoiceHistory={loadInvoiceHistory}
            loadSavedCards={loadSavedCards}
            locale="en-US"
            state={state}
          />
        </AccountLayoutShell>
      );
    }

    const { AccountLayoutShell } = await import("./account-layout-shell");
    const { AccountPage } = await import("./account-page");
    const view = render(<ProfileCompletionRefreshJourney />);
    expect(
      view.container.querySelector("#profile-referral-code")
    ).toHaveProperty("value", "RFL12345");

    fireEvent.change(
      view.getByLabelText(m.accountProfileFirstNameLabel({}, en)),
      { target: { value: "Ada" } }
    );
    const form = view.container.querySelector("#account-profile-form");
    assert(form instanceof HTMLFormElement);
    await act(async () => {
      fireEvent.submit(form);
    });

    await waitFor(() => {
      expect(completeCustomerProfile).toHaveBeenCalledWith({
        firstName: "Ada",
        referralCode: "RFL12345",
        prefilledReferralCode: "RFL12345",
      });
      expect(workspaceRouterRefresh).toHaveBeenCalledTimes(1);
    });
    await waitFor(() => {
      expect(
        view.container.querySelector('[data-screen="referrals-screen"]')
      ).toBeTruthy();
    });
    expect(
      view.getByText(
        m.accountProfileReferralApplied(
          { discount: formatReferralInvitationDiscount(en.locale) },
          en
        )
      )
    ).toBeTruthy();
    expect(view.container.querySelector("#profile-referral-code")).toBeNull();
    expect(view.queryByRole("button", { name: /accept/i })).toBeNull();
  });

  test("supersedes pending completion feedback when the refresh settles the stored code", async () => {
    completeCustomerProfile.mockImplementationOnce(() =>
      Promise.resolve({
        data: { status: "completed", referral: { status: "pending" } },
      })
    );
    function PendingCompletionJourney() {
      const [state, setState] = useState<CustomerAccountPageState>({
        kind: "completion-required",
        deletion: "offered",
        referralsEnabled: true,
        email: adaAddress,
      });
      useEffect(() => {
        workspaceRouterRefresh.mockImplementation(() => {
          setState((current) =>
            current.kind === "linked"
              ? linkedState
              : { ...linkedState, signupReferral: { status: "applied" } }
          );
          return undefined;
        });
      }, []);

      return (
        <AccountLayoutShell locale="en-US" signedIn>
          <AccountPage
            loadInvoiceHistory={loadInvoiceHistory}
            loadSavedCards={loadSavedCards}
            locale="en-US"
            state={state}
          />
        </AccountLayoutShell>
      );
    }

    const { AccountLayoutShell } = await import("./account-layout-shell");
    const { AccountPage } = await import("./account-page");
    const view = render(<PendingCompletionJourney />);
    fireEvent.change(
      view.getByLabelText(m.accountProfileFirstNameLabel({}, en)),
      { target: { value: "Ada" } }
    );
    const referralCode = view.container.querySelector("#profile-referral-code");
    assert(referralCode instanceof HTMLInputElement);
    fireEvent.change(referralCode, {
      target: { value: "RFLTYPED1" },
    });
    const form = view.container.querySelector("#account-profile-form");
    assert(form instanceof HTMLFormElement);
    await act(async () => {
      fireEvent.submit(form);
    });

    await waitFor(() => {
      expect(
        view.container.querySelector('[data-screen="referrals-screen"]')
      ).toBeTruthy();
    });
    expect(
      view.getByText(
        m.accountProfileReferralApplied(
          { discount: formatReferralInvitationDiscount(en.locale) },
          en
        )
      )
    ).toBeTruthy();
    expect(
      view.queryByText(m.accountProfileReferralPending({}, en))
    ).toBeNull();

    // A later refresh with no stored outcome (it was acknowledged) never
    // brings back the completion's pending feedback.
    await act(async () => {
      workspaceRouterRefresh();
    });
    expect(
      view.queryByText(m.accountProfileReferralPending({}, en))
    ).toBeNull();
    expect(view.getByRole("status").textContent).toBe("");
  });

  test.each([
    [
      "applied",
      { status: "applied" },
      () =>
        m.accountProfileReferralApplied(
          { discount: formatReferralInvitationDiscount(en.locale) },
          en
        ),
    ],
    [
      "rejected",
      { status: "not-applied", reason: "not-eligible" },
      () => m.accountProfileReferralNotEligible({}, en),
    ],
  ] as const)(
    "shows a stored code settled as %s from server state, and nothing once acknowledged",
    async (_name, signupReferral, message) => {
      const settlingVisit = await renderState({
        ...linkedState,
        signupReferral,
      });
      expect(settlingVisit.getByText(message())).toBeTruthy();
      settlingVisit.unmount();

      const freshVisit = await renderState(linkedState);
      expect(freshVisit.queryByText(message())).toBeNull();
      expect(freshVisit.getByRole("status").textContent).toBe("");
    }
  );

  test("forgets the remembered referral code only on a linked visit that used it", async () => {
    const { referralCodeCookieName } = await import(
      "@/features/referrals/referral-code-cookie"
    );
    const rememberedCookie = `${referralCodeCookieName}=RFL12345`;
    const originalUrl = window.location.href;
    window.happyDOM.setURL("https://deskohub.test/en-US/account");
    try {
      // biome-ignore lint/suspicious/noDocumentCookie: The browser test needs to remember a code synchronously.
      document.cookie = `${rememberedCookie}; Path=/`;

      const openVisit = await renderState(linkedState);
      await act(async () => undefined);
      expect(document.cookie).toContain(rememberedCookie);
      openVisit.unmount();

      await renderState({ ...linkedState, rememberedReferralCodeUsed: true });
      await act(async () => undefined);
      expect(document.cookie).not.toContain(referralCodeCookieName);
    } finally {
      // biome-ignore lint/suspicious/noDocumentCookie: The browser test needs to clear the code synchronously.
      document.cookie = `${referralCodeCookieName}=; Path=/; Max-Age=0`;
      window.happyDOM.setURL(originalUrl);
    }
  });

  test.each([
    [
      "applied",
      { status: "applied" },
      () =>
        m.accountProfileReferralApplied(
          { discount: formatReferralInvitationDiscount(en.locale) },
          en
        ),
    ],
    [
      "rejected",
      { status: "not-applied", reason: "not-eligible" },
      () => m.accountProfileReferralNotEligible({}, en),
    ],
  ] as const)(
    "never revives pending feedback on a mounted notice after the code settles as %s",
    async (_name, settled, message) => {
      const { AccountLayoutShell } = await import("./account-layout-shell");
      const { AccountPage } = await import("./account-page");
      const page = (state: CustomerAccountPageState) => (
        <AccountLayoutShell locale="en-US" signedIn>
          <AccountPage
            loadInvoiceHistory={loadInvoiceHistory}
            loadSavedCards={loadSavedCards}
            locale="en-US"
            state={state}
          />
        </AccountLayoutShell>
      );
      const pendingMessage = m.accountProfileReferralPending({}, en);
      const view = render(
        page({ ...linkedState, signupReferral: { status: "pending" } })
      );
      expect(view.getByText(pendingMessage)).toBeTruthy();
      expect(
        view.queryByRole("button", {
          name: m.accountProfileReferralNoticeDismiss({}, en),
        })
      ).toBeNull();

      view.rerender(page({ ...linkedState, signupReferral: settled }));
      expect(view.getByText(message())).toBeTruthy();

      // A later refresh, such as after an avatar change, still loads the
      // stored outcome.
      view.rerender(page({ ...linkedState, signupReferral: settled }));
      expect(view.getByText(message())).toBeTruthy();
      expect(view.queryByText(pendingMessage)).toBeNull();

      // Once acknowledged, a refresh carries no outcome and nothing returns.
      view.rerender(page(linkedState));
      expect(view.queryByText(message())).toBeNull();
      expect(view.queryByText(pendingMessage)).toBeNull();
    }
  );

  test("dismisses a settled outcome through the account and reloads its state", async () => {
    acknowledgeSignupReferralNotice.mockClear();
    workspaceRouterRefresh.mockClear();
    const view = await renderState({
      ...linkedState,
      signupReferral: { status: "not-applied", reason: "already-referred" },
    });

    await act(async () => {
      fireEvent.click(
        view.getByRole("button", {
          name: m.accountProfileReferralNoticeDismiss({}, en),
        })
      );
    });

    await waitFor(() => {
      expect(acknowledgeSignupReferralNotice).toHaveBeenCalledWith({});
      expect(workspaceRouterRefresh).toHaveBeenCalledTimes(1);
    });
  });

  test("offers no completion referral field while the program is withheld", async () => {
    const view = await renderState({
      kind: "completion-required",
      deletion: "offered",
      referralsEnabled: false,
      email: adaAddress,
    });

    expect(
      view.getByRole("heading", {
        level: 2,
        name: m.accountCompletionTitle({}, en),
      })
    ).toBeTruthy();
    expect(view.container.querySelector("#profile-referral-code")).toBeNull();
    expect(
      view.queryByText(m.accountProfileReferralCodeLabel({}, en))
    ).toBeNull();
  });

  test("renders the support state with the contact destination and no profile data", async () => {
    const view = await renderState({
      kind: "support-required",
      deletion: "offered",
      email: adaAddress,
    });

    expect(
      view.getByRole("heading", {
        level: 2,
        name: m.accountSupportTitle({}, en),
      })
    ).toBeTruthy();
    expect(
      view
        .getAllByRole("link")
        .some((link) => link.getAttribute("href") === "/en-US/contact")
    ).toBe(true);
    expect(view.queryByText(m.accountProfileSave({}, en))).toBeNull();
    await act(async () => {
      fireEvent.click(
        view.getByRole("button", { name: m.accountDeletionButton({}, en) })
      );
    });
    expect(
      view.getByRole("button", { name: m.accountDeletionConfirm({}, en) })
    ).toBeTruthy();
    expect(loadInvoiceHistory).not.toHaveBeenCalled();
    expect(loadSavedCards).not.toHaveBeenCalled();
  });

  test("renders the pending deletion state with retry and sign out", async () => {
    const view = await renderState({
      kind: "deletion-pending",
      deletion: "pending",
      email: adaAddress,
    });

    expect(view.getByText(m.accountDeletionPendingTitle({}, en))).toBeTruthy();
    expect(view.getByText(m.accountDeletionConfirm({}, en))).toBeTruthy();
    expect(view.getByText(m.accountSignOut({}, en))).toBeTruthy();
    expect(loadInvoiceHistory).not.toHaveBeenCalled();
    expect(loadSavedCards).not.toHaveBeenCalled();
    expect(
      view.container.querySelector('[data-slot="invoice-history"]')
    ).toBeNull();
  });

  test("keeps the deletion notice and retry visible at the Passes path", async () => {
    pathname = "/en-US/account/passes";
    const { AccountPage } = await import("./account-page");
    const { AccountLayoutShell } = await import("./account-layout-shell");
    const loadPasses = mock(async () => []);
    const view = render(
      <AccountLayoutShell
        locale="en-US"
        passkeysEnabled={false}
        passesEnabled
        referralsEnabled
        signedIn
      >
        <AccountPage
          loadInvoiceHistory={loadInvoiceHistory}
          loadPasses={loadPasses}
          loadSavedCards={loadSavedCards}
          locale="en-US"
          state={{
            kind: "deletion-pending",
            deletion: "pending",
            email: adaAddress,
          }}
        />
      </AccountLayoutShell>
    );

    expect(
      view.getByRole("heading", { name: m.accountDeletionPendingTitle({}, en) })
    ).toBeTruthy();
    expect(
      view.getByRole("button", { name: m.accountDeletionConfirm({}, en) })
    ).toBeTruthy();
    expect(loadPasses).not.toHaveBeenCalled();
  });

  test("redirects unauthenticated visitors without loading account data", async () => {
    const originalReplace = window.location.replace;
    const documentNavigations: string[] = [];
    window.location.replace = (href) => {
      documentNavigations.push(String(href));
    };
    const view = await renderState({ kind: "unauthenticated" }).finally(() => {
      window.location.replace = originalReplace;
    });

    expect(
      view.getByRole("status", { name: m.accountSignInLoading({}, en) })
    ).toBeTruthy();
    // A document navigation loads the sign-in page, not its modal.
    expect(documentNavigations).toEqual(["/en-US/auth/sign-in"]);
    expect(workspaceRouterReplace).not.toHaveBeenCalled();
    expect(refreshAnalyticsAccountIdentity).not.toHaveBeenCalled();
    expect(view.queryByText(m.accountTitle({}, en))).toBeNull();
    expect(view.queryByText(m.accountSectionReservations({}, en))).toBeNull();
    expect(getSession).not.toHaveBeenCalled();
    expect(view.queryByText(m.accountDeletionButton({}, en))).toBeNull();
    expect(
      view.queryByLabelText(m.accountProfileScreenVerifiedEmail({}, en))
    ).toBeNull();
    expect(view.container.textContent).not.toContain(adaAddress);
  });

  test("renders the authenticated unavailable state with account controls", async () => {
    const view = await renderState({
      kind: "authenticated-unavailable",
      deletion: "offered",
      email: adaAddress,
    });

    expect(view.getByText(m.accountTitle({}, en))).toBeTruthy();
    expect(view.getByText(m.accountSignOut({}, en))).toBeTruthy();
    expect(view.getByText(m.accountDeletionButton({}, en))).toBeTruthy();
    expect(view.getAllByRole("heading", { level: 1 })).toHaveLength(1);
    expect(
      view.getByRole("heading", {
        level: 2,
        name: m.accountUnavailableTitle({}, en),
      })
    ).toBeTruthy();
  });

  test("keeps the holder's Unlimited period in Reservations during a profile outage", async () => {
    const orderId = orderIdSchema.make(crypto.randomUUID());
    const accessPath = `/en-US/reservation/access/${orderId}`;
    const view = await renderState(
      {
        kind: "authenticated-unavailable",
        deletion: "offered",
        email: adaAddress,
      },
      "en-US",
      [
        {
          orderId,
          tier: "Open Space",
          boughtOn: "Nov 10, 2026",
          boughtForYou: false,
          period: "Nov 10 – Dec 9, 2026",
          seating: { kind: "shared" },
          status: "active",
          day: 8,
          totalDays: 30,
          daysLeft: 23,
          accessPath,
        },
      ]
    );
    expect(view.getByText(m.accountUnavailableTitle({}, en))).toBeTruthy();
    expect(view.getByText("Day 8 of 30")).toBeTruthy();
    expect(
      view.queryByText(m.accountReservationsProviderUnavailable({}, en))
    ).toBeNull();
    expect(
      view
        .getByRole("link", { name: m.unlimitedAccessTodayTitle({}, en) })
        .getAttribute("href")
    ).toBe(accessPath);
  });

  test("manages passkeys under Sign-in & security while the profile is unavailable", async () => {
    const view = await renderState({
      kind: "authenticated-unavailable",
      deletion: "offered",
      email: adaAddress,
      passkeys: {
        accountId: "account-1",
        passkeys: [
          {
            id: "passkey-1",
            name: "Work laptop",
            provider: undefined,
            createdAt: "2026-10-14T16:40:00.000Z",
          },
        ],
      },
    });
    const unavailableTitle = view.getByText(m.accountUnavailableTitle({}, en));
    expect(unavailableTitle.closest("[hidden]")).toBeNull();

    fireEvent.click(
      within(
        view.getByRole("group", { name: m.accountSectionLabel({}, en) })
      ).getByRole("link", { name: m.accountSectionSecurity({}, en) })
    );

    const list = view.getByRole("list", {
      name: m.accountSecurityPasskeysTitle({}, en),
    });
    expect(within(list).getByText("Work laptop")).toBeTruthy();
    expect(
      view.getByText(m.accountSecurityPasskeysAdd({}, en)).closest("[hidden]")
    ).toBeNull();
    expect(unavailableTitle.closest("[hidden]")).not.toBeNull();
  });

  const openSection = (
    view: Awaited<ReturnType<typeof renderState>>,
    locale: "en-US" | "cs-CZ",
    name: string
  ) =>
    fireEvent.click(
      within(
        view.getByRole("group", {
          name: m.accountSectionLabel({}, { locale }),
        })
      ).getByRole("link", { name })
    );

  test("lists connected assistants while the profile needs completion", async () => {
    const cs = { locale: "cs-CZ" } as const;
    const view = await renderState(
      {
        kind: "completion-required",
        deletion: "offered",
        email: adaAddress,
        referralsEnabled: false,
        assistants: [
          {
            id: "consent-1",
            name: "Synthetic Assistant",
            host: "assistant.invalid",
            scopes: ["reservations:read"],
            administration: false,
            connectedAt: "2026-10-14T16:40:00.000Z",
          },
        ],
      },
      "cs-CZ"
    );
    const completion = view.container.querySelector(
      "#account-completion-required"
    );
    expect(completion).toBeTruthy();
    expect(completion?.closest("[hidden]")).toBeNull();

    openSection(view, "cs-CZ", m.accountSectionAssistants({}, cs));

    const list = view.container.querySelector(
      "ul[aria-labelledby='account-assistants-title']"
    );
    assert(list instanceof HTMLUListElement);
    expect(within(list).getByText("Synthetic Assistant")).toBeTruthy();
    expect(list.closest("[hidden]")).toBeNull();
    expect(within(list).getByRole("button")).toBeTruthy();
    expect(completion?.closest("[hidden]")).not.toBeNull();
  });

  test("shows no connected assistants while the profile is unavailable", async () => {
    const view = await renderState({
      kind: "authenticated-unavailable",
      deletion: "offered",
      email: adaAddress,
      assistants: [],
    });

    openSection(view, "en-US", m.accountSectionAssistants({}, en));

    const empty = view.container.querySelector("#account-assistants-empty");
    expect(empty).toBeTruthy();
    expect(empty?.closest("[hidden]")).toBeNull();
    const unavailable = view.container.querySelector(
      "#account-profile-unavailable"
    );
    expect(unavailable).toBeTruthy();
    expect(unavailable?.closest("[hidden]")).not.toBeNull();
  });

  test("lists connected assistants for a linked account", async () => {
    const view = await renderState({
      ...linkedState,
      assistants: [],
    });

    openSection(view, "en-US", m.accountSectionAssistants({}, en));

    const empty = view.container.querySelector("#account-assistants-empty");
    expect(empty).toBeTruthy();
    expect(empty?.closest("[hidden]")).toBeNull();
  });

  const withEmailSignInOnCapableBrowser = async () => {
    Object.defineProperty(globalThis, "PublicKeyCredential", {
      configurable: true,
      value: {
        getClientCapabilities: async () => ({
          passkeyPlatformAuthenticator: true,
        }),
      },
    });
    const { noteEmailSignInForPasskeyPrompt } = await import(
      "@/features/account/passkey-prompt"
    );
    noteEmailSignInForPasskeyPrompt();
  };

  const withoutPasskeyBrowser = () => {
    Reflect.deleteProperty(globalThis, "PublicKeyCredential");
    window.sessionStorage.clear();
    window.localStorage.clear();
  };

  test("offers a passkey after an email sign-in while the profile is unavailable", async () => {
    await withEmailSignInOnCapableBrowser();
    try {
      const view = await renderState({
        kind: "authenticated-unavailable",
        deletion: "offered",
        email: adaAddress,
        passkeys: { accountId: "account-1", passkeys: [] },
      });

      await waitFor(() =>
        expect(
          view.getByRole("dialog", {
            name: m.accountPasskeyPromptTitle({}, en),
          })
        ).toBeTruthy()
      );
    } finally {
      withoutPasskeyBrowser();
    }
  });

  test("keeps Sign-in & security out of an account pending deletion", async () => {
    await withEmailSignInOnCapableBrowser();
    const view = await renderState({
      kind: "deletion-pending",
      deletion: "pending",
      email: adaAddress,
      passkeys: { accountId: "account-1", passkeys: [] },
    });

    fireEvent.click(
      within(
        view.getByRole("group", { name: m.accountSectionLabel({}, en) })
      ).getByRole("link", { name: m.accountSectionSecurity({}, en) })
    );

    expect(view.queryByText(m.accountSecurityPasskeysTitle({}, en))).toBeNull();
    expect(
      view.getByText(m.accountDeletionPendingTitle({}, en)).closest("[hidden]")
    ).toBeNull();
    await flushWorkspaceComponentWork();
    expect(view.queryByText(m.accountPasskeyPromptTitle({}, en))).toBeNull();
    withoutPasskeyBrowser();
  });

  test("offers deletion only where the state does, retrying a pending one", async () => {
    const deletionTrigger = (view: Awaited<ReturnType<typeof renderState>>) =>
      view.container.querySelector("#delete-account-trigger");
    const withheld = [
      {
        kind: "authenticated-unavailable",
        deletion: "withheld",
        email: adaAddress,
      },
      {
        kind: "completion-required",
        deletion: "withheld",
        email: adaAddress,
        referralsEnabled: true,
      },
      { kind: "support-required", deletion: "withheld", email: adaAddress },
    ] as const satisfies readonly CustomerAccountPageState[];
    for (const state of withheld) {
      expect(deletionTrigger(await renderState(state))).toBeNull();
      cleanup();
    }

    const offered = await renderState({
      kind: "support-required",
      deletion: "offered",
      email: adaAddress,
    });
    expect(deletionTrigger(offered)?.closest("[hidden]")).toBeNull();
    cleanup();

    const pending = await renderState({
      kind: "deletion-pending",
      deletion: "pending",
      email: adaAddress,
    });
    expect(deletionTrigger(pending)?.closest("[hidden]")).toBeNull();
    expect(
      pending.getByText(m.accountDeletionPendingTitle({}, en))
    ).toBeTruthy();
    cleanup();

    // A linked account keeps deletion to its own section.
    const linked = await renderState(linkedState);
    expect(deletionTrigger(linked)?.closest("[hidden]")).not.toBeNull();
    openSection(linked, "en-US", m.accountSectionDanger({}, en));
    expect(deletionTrigger(linked)?.closest("[hidden]")).toBeNull();
  });

  test("keeps a profile completion draft mounted while Sign-in & security is open", async () => {
    const view = await renderState({
      kind: "completion-required",
      deletion: "offered",
      email: adaAddress,
      referralsEnabled: true,
      passkeys: {
        accountId: "account-1",
        passkeys: [
          {
            id: "passkey-1",
            name: "Work laptop",
            provider: undefined,
            createdAt: "2026-10-14T16:40:00.000Z",
          },
        ],
      },
    });
    const firstName = view.getByLabelText(
      m.accountProfileFirstNameLabel({}, en)
    );
    fireEvent.change(firstName, { target: { value: "Grace" } });

    openSection(view, "en-US", m.accountSectionSecurity({}, en));
    expect(firstName.isConnected).toBe(true);
    expect(firstName.closest("[hidden]")).not.toBeNull();
    expect(
      view.getByText(m.accountSecurityPasskeysAdd({}, en)).closest("[hidden]")
    ).toBeNull();

    openSection(view, "en-US", m.accountSectionProfile({}, en));
    expect(firstName.closest("[hidden]")).toBeNull();
    expect(firstName).toHaveProperty("value", "Grace");
  });

  test("reads the passkeys afresh when a refresh links the completed account", async () => {
    const { AccountLayoutShell } = await import("./account-layout-shell");
    const { AccountPage } = await import("./account-page");
    const passkeys = (name: string) => ({
      accountId: "account-1",
      passkeys: [
        {
          id: name,
          name,
          provider: undefined,
          createdAt: "2026-10-14T16:40:00.000Z",
        },
      ],
    });
    const page = (state: CustomerAccountPageState) => (
      <AccountLayoutShell
        locale="en-US"
        passkeysEnabled
        referralsEnabled
        signedIn
      >
        <AccountPage
          loadInvoiceHistory={loadInvoiceHistory}
          loadSavedCards={loadSavedCards}
          locale="en-US"
          state={state}
        />
      </AccountLayoutShell>
    );
    const view = render(
      page({
        kind: "completion-required",
        deletion: "offered",
        email: adaAddress,
        referralsEnabled: true,
        passkeys: passkeys("Work laptop"),
      })
    );

    view.rerender(page({ ...linkedState, passkeys: passkeys("Home phone") }));
    openSection(view, "en-US", m.accountSectionSecurity({}, en));

    const list = view.getByRole("list", {
      name: m.accountSecurityPasskeysTitle({}, en),
    });
    expect(within(list).getByText("Home phone")).toBeTruthy();
    expect(within(list).queryByText("Work laptop")).toBeNull();
  });

  test("publishes a linked account's referral badge and clears it when the state leaves linked", async () => {
    const code = parseReferralCode("RFL12345");
    if (code === undefined) throw new Error("Invalid referral test code");
    const { AccountLayoutShell } = await import("./account-layout-shell");
    const { AccountPage } = await import("./account-page");
    const page = (state: CustomerAccountPageState) => (
      <AccountLayoutShell
        locale="en-US"
        passkeysEnabled={false}
        referralsEnabled
        signedIn
      >
        <AccountPage
          loadInvoiceHistory={loadInvoiceHistory}
          loadSavedCards={loadSavedCards}
          locale="en-US"
          state={state}
        />
      </AccountLayoutShell>
    );
    const view = render(
      page({
        ...linkedState,
        referrals: {
          summary: {
            code,
            inviteeCount: 2,
            eligibleInviteeCount: 1,
            discount: "5",
            savings: [],
          },
          shareUrl: "https://workspace.example/account?ref=RFL12345",
          discountPerInvitee: "5",
          invitationDiscount: "15",
          savingsCurrency: "CZK",
        },
      })
    );
    const referralBadge = () =>
      view.container.querySelector(
        '[data-account-navigation-badge="referrals"]'
      );
    expect(referralBadge()).not.toBeNull();

    view.rerender(
      page({
        kind: "completion-required",
        deletion: "offered",
        email: adaAddress,
        referralsEnabled: true,
      })
    );
    expect(referralBadge()).toBeNull();
  });

  test("asks the account identity adapter to refresh once per authenticated view", async () => {
    await renderState(linkedState);
    expect(refreshAnalyticsAccountIdentity).toHaveBeenCalledTimes(1);

    await renderState({ kind: "unavailable" });
    expect(refreshAnalyticsAccountIdentity).toHaveBeenCalledTimes(1);
  });
});

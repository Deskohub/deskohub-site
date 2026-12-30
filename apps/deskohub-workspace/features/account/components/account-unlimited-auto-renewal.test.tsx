import { afterAll, afterEach, beforeEach, expect, mock, test } from "bun:test";
import type { AccountUnlimitedPass } from "@/features/account/account-unlimited-passes.server";
import {
  getAccountSectionPath,
  unlimitedRenewalCardReplacementOrderParam,
} from "@/features/account/routes";
import { m } from "@/features/i18n";
import { type OrderId, orderIdSchema } from "@/features/order";
import {
  getUnlimitedAccessPath,
  getUnlimitedRenewalPath,
} from "@/features/passes/routes";
import { UnsavedChangesProvider } from "@/shared/components/unsaved-changes-guard";
import { currencyCZK } from "@/shared/money/currencies";
import { formatMoney } from "@/shared/money/money";
import {
  registerWorkspaceComponentTestEnv,
  unregisterWorkspaceComponentTestEnv,
} from "@/shared/testing/workspace-component-test-env";
import { formatPlainDate } from "@/shared/utils/date-time-format";
import { workspaceSiteConstants } from "@/shared/utils/site-constants";

registerWorkspaceComponentTestEnv();
const { act, cleanup, fireEvent, render, waitFor } = await import(
  "@testing-library/react"
);

type ActionResult = Awaited<
  ReturnType<
    typeof import("@/features/account/unlimited-auto-renewal-actions").cancelAccountUnlimitedAutoRenewal
  >
>;
type ReadRenewalActionResult = Awaited<
  ReturnType<
    typeof import("@/features/account/unlimited-auto-renewal-actions").readAccountUnlimitedAutoRenewal
  >
>;
type ReplaceCardActionResult = Awaited<
  ReturnType<
    typeof import("@/features/account/saved-card-actions").replaceUnlimitedRenewalCard
  >
>;
type VerifyReplacementActionResult = Awaited<
  ReturnType<
    typeof import("@/features/account/saved-card-actions").verifyUnlimitedRenewalCardReplacement
  >
>;

const stopRenewal = mock(
  (_input: { readonly orderId: OrderId }): Promise<ActionResult> =>
    Promise.resolve({ data: { status: "cancelled" } })
);
const readRenewal = mock(
  (_input: { readonly orderId: OrderId }): Promise<ReadRenewalActionResult> =>
    Promise.resolve({ data: { status: "pending" } })
);
const hostedPage = "https://nexi.invalid/hosted/card-replacement";
const replaceCard = mock(
  (_input: { readonly orderId: OrderId }): Promise<ReplaceCardActionResult> =>
    Promise.resolve({ data: { hostedPage } })
);
const verifyReplacement = mock(
  (_input: {
    readonly orderId: string;
  }): Promise<VerifyReplacementActionResult> =>
    Promise.resolve({ data: { status: "confirmed" } })
);
const refresh = mock(() => undefined);
const originalAssign = window.location.assign;
const assigned: string[] = [];
const navigation = await import("next/navigation");

mock.module("next/navigation", () => ({
  ...navigation,
  useRouter: () => ({ refresh }),
}));
mock.module("@/features/account/unlimited-auto-renewal-actions", () => ({
  cancelAccountUnlimitedAutoRenewal: stopRenewal,
  readAccountUnlimitedAutoRenewal: readRenewal,
}));
mock.module("@/features/account/saved-card-actions", () => ({
  replaceUnlimitedRenewalCard: replaceCard,
  verifyUnlimitedRenewalCardReplacement: verifyReplacement,
}));

const { AccountUnlimitedPassCard } = await import("./account-unlimited-pass");

const locale = "cs-CZ";
const orderId = orderIdSchema.make(crypto.randomUUID());
const accessPath = getUnlimitedAccessPath(locale, orderId);
const renewalPath = getUnlimitedRenewalPath(locale, orderId);
const replacementOrderId = "dhswap-test-order";
const nextRenewalOn = formatPlainDate({
  date: Temporal.PlainDate.from("2026-12-10"),
  locale,
});
const amount = formatMoney(currencyCZK(3500), locale);
const endsOn = formatPlainDate({
  date: Temporal.PlainDate.from("2026-12-09"),
  locale,
});
const pass: AccountUnlimitedPass = {
  orderId,
  tier: "Open Space",
  boughtForYou: false,
  period: "10. 11. – 9. 12. 2026",
  endsOn,
  seating: { kind: "shared" },
  status: "active",
  day: 1,
  totalDays: 30,
  daysLeft: 30,
  accessPath,
  renewalPath,
  autoRenewal: {
    status: "pending",
    nextRenewalOn,
    amount,
    canChangeCard: true,
    latestCardOrderId: replacementOrderId,
  },
};

function renderCard(pass: AccountUnlimitedPass) {
  return render(
    <UnsavedChangesProvider>
      <AccountUnlimitedPassCard locale={locale} pass={pass} />
    </UnsavedChangesProvider>
  );
}

beforeEach(() => {
  stopRenewal.mockClear();
  readRenewal.mockClear();
  replaceCard.mockClear();
  verifyReplacement.mockClear();
  assigned.length = 0;
  window.happyDOM.setURL(
    `https://deskohub.test${getAccountSectionPath(locale, "passes")}`
  );
  window.location.assign = (url) => assigned.push(url.toString());
  refresh.mockClear();
});
afterEach(cleanup);
afterAll(() => {
  window.location.assign = originalAssign;
  unregisterWorkspaceComponentTestEnv();
});

test("starts card replacement for the pending membership and opens Nexi", async () => {
  const view = renderCard(pass);
  fireEvent.click(
    view.getByRole("button", {
      name: m.accountUnlimitedAutoRenewalReplaceCard({}, { locale }),
    })
  );

  await waitFor(() => expect(assigned).toEqual([hostedPage]));
  expect(replaceCard).toHaveBeenCalledWith({ orderId });
  expect(
    view.getByText(
      m.accountUnlimitedAutoRenewalReplaceCardDescription({}, { locale })
    )
  ).toBeTruthy();
});

test("says before and after a stop that a charge may be under way", () => {
  const due = renderCard({
    ...pass,
    autoRenewal: { status: "pending", nextRenewalOn, amount, inProgress: true },
  });
  const warning = m.accountUnlimitedAutoRenewalConfirmUnderWay({}, { locale });
  expect(due.queryByText(warning)).toBeNull();
  fireEvent.click(
    due.getByRole("button", {
      name: m.accountUnlimitedAutoRenewalCancel({}, { locale }),
    })
  );
  expect(due.getByText(warning)).toBeTruthy();
  due.unmount();

  const underWay = m.accountUnlimitedAutoRenewalStoppedUnderWay({}, { locale });
  const stopped = renderCard({
    ...pass,
    autoRenewal: { status: "cancelled", reason: "customer", inProgress: true },
  });
  expect(stopped.getByText(underWay)).toBeTruthy();
  stopped.unmount();
  const settled = renderCard({
    ...pass,
    autoRenewal: { status: "cancelled", reason: "customer" },
  });
  expect(settled.queryByText(underWay)).toBeNull();
});

test("offers card replacement only while renewal is pending", () => {
  const stopped = renderCard({
    ...pass,
    autoRenewal: { status: "cancelled", reason: "customer" },
  });
  expect(
    stopped.queryByRole("button", {
      name: m.accountUnlimitedAutoRenewalReplaceCard({}, { locale }),
    })
  ).toBeNull();
  stopped.unmount();

  const oneTime = renderCard({ ...pass, autoRenewal: undefined });
  expect(
    oneTime.queryByRole("button", {
      name: m.accountUnlimitedAutoRenewalReplaceCard({}, { locale }),
    })
  ).toBeNull();
});

test.each([
  ["in-progress", m.accountUnlimitedAutoRenewalInProgress({}, { locale })],
  [
    "payment-failed",
    m.accountUnlimitedAutoRenewalPaymentFailed({}, { locale }),
  ],
  ["not-renewed", m.accountUnlimitedAutoRenewalNotRenewed({}, { locale })],
] as const)("says when the renewal is %s", (state, copy) => {
  const view = renderCard({
    ...pass,
    autoRenewal:
      state === "in-progress"
        ? {
            status: "pending",
            nextRenewalOn,
            amount,
            canChangeCard: false,
            inProgress: true,
          }
        : { status: "cancelled", failure: state },
  });
  expect(view.getByRole("status").textContent).toBe(copy);
  const stop = view.queryByRole("button", {
    name: m.accountUnlimitedAutoRenewalCancel({}, { locale }),
  });
  // A renewal under way can still be stopped for the periods after it.
  expect(stop !== null).toBe(state === "in-progress");
  // The renewal date has come, so nothing can be renewed before it.
  expect(
    view.queryByText(
      m.accountUnlimitedAutoRenewalManualRenewNote({}, { locale })
    )
  ).toBeNull();
});

test("ignores another membership's card verification on return", async () => {
  window.happyDOM.setURL(
    `https://deskohub.test${getAccountSectionPath(locale, "passes")}?${unlimitedRenewalCardReplacementOrderParam}=dhswap-other`
  );
  renderCard(pass);
  await new Promise((resolve) => requestAnimationFrame(resolve));
  expect(verifyReplacement).not.toHaveBeenCalled();
});
test("rechecks the returned order before announcing replacement success", async () => {
  const search = `?${new URLSearchParams({
    [unlimitedRenewalCardReplacementOrderParam]: replacementOrderId,
  })}`;
  window.happyDOM.setURL(
    `https://deskohub.test${getAccountSectionPath(locale, "passes")}${search}`
  );
  const view = renderCard(pass);

  await waitFor(() =>
    expect(view.getByRole("status").textContent).toContain(
      m.accountUnlimitedAutoRenewalCardReplacementConfirmed({}, { locale })
    )
  );
  expect(verifyReplacement).toHaveBeenCalledWith({
    orderId: replacementOrderId,
  });
  expect(window.location.search).toBe("");
  expect(refresh).toHaveBeenCalledTimes(1);
});

test("does not show success when a replacement order cannot be verified", async () => {
  verifyReplacement.mockResolvedValueOnce({ data: { status: "not_found" } });
  window.happyDOM.setURL(
    `https://deskohub.test${getAccountSectionPath(locale, "passes")}?${new URLSearchParams(
      {
        [unlimitedRenewalCardReplacementOrderParam]: replacementOrderId,
      }
    )}`
  );
  const view = renderCard(pass);

  await waitFor(() => expect(verifyReplacement).toHaveBeenCalledTimes(1));
  expect(view.getByRole("status").textContent).not.toContain(
    m.accountUnlimitedAutoRenewalCardReplacementConfirmed({}, { locale })
  );
  expect(refresh).not.toHaveBeenCalled();
});

test.each([
  [
    "pending",
    m.accountUnlimitedAutoRenewalCardReplacementPending({}, { locale }),
  ],
  [
    "cancelled",
    m.accountUnlimitedAutoRenewalCardReplacementCancelled({}, { locale }),
  ],
  [
    "failed",
    m.accountUnlimitedAutoRenewalCardReplacementFailed({}, { locale }),
  ],
] as const)(
  "shows the verified %s replacement outcome",
  async (status, copy) => {
    verifyReplacement.mockResolvedValueOnce({ data: { status } });
    window.happyDOM.setURL(
      `https://deskohub.test${getAccountSectionPath(locale, "passes")}?${new URLSearchParams(
        {
          [unlimitedRenewalCardReplacementOrderParam]: replacementOrderId,
        }
      )}`
    );
    const view = renderCard(pass);

    await waitFor(() =>
      expect(view.getByRole("status").textContent).toContain(copy)
    );
    expect(refresh).not.toHaveBeenCalled();
  }
);

test("lets a customer recheck a replacement that is still pending", async () => {
  verifyReplacement
    .mockResolvedValueOnce({ data: { status: "pending" } })
    .mockResolvedValueOnce({ data: { status: "confirmed" } });
  window.happyDOM.setURL(
    `https://deskohub.test${getAccountSectionPath(locale, "passes")}?${new URLSearchParams(
      {
        [unlimitedRenewalCardReplacementOrderParam]: replacementOrderId,
      }
    )}`
  );
  const view = renderCard(pass);
  const checkButton = m.accountUnlimitedAutoRenewalCardReplacementCheck(
    {},
    { locale }
  );

  await waitFor(() =>
    expect(view.getByRole("status").textContent).toContain(
      m.accountUnlimitedAutoRenewalCardReplacementPending({}, { locale })
    )
  );
  fireEvent.click(view.getByRole("button", { name: checkButton }));
  await waitFor(() =>
    expect(view.getByRole("status").textContent).toContain(
      m.accountUnlimitedAutoRenewalCardReplacementConfirmed({}, { locale })
    )
  );
  expect(verifyReplacement).toHaveBeenCalledTimes(2);
  expect(refresh).toHaveBeenCalledTimes(1);
});

test("shows a localized error when replacement verification is unavailable", async () => {
  verifyReplacement.mockResolvedValueOnce({
    serverError: m.accountUnlimitedAutoRenewalCardReplacementError(
      {},
      { locale }
    ),
  });
  window.happyDOM.setURL(
    `https://deskohub.test${getAccountSectionPath(locale, "passes")}?${new URLSearchParams(
      {
        [unlimitedRenewalCardReplacementOrderParam]: replacementOrderId,
      }
    )}`
  );
  const view = renderCard(pass);

  await waitFor(() =>
    expect(view.getByRole("alert").textContent).toContain(
      m.accountUnlimitedAutoRenewalCardReplacementError({}, { locale })
    )
  );
});

test("stops the displayed renewal while keeping paid access and manual renewal", async () => {
  const action = Promise.withResolvers<ActionResult>();
  stopRenewal.mockReturnValueOnce(action.promise);
  const view = renderCard(pass);
  const stopButton = view.getByRole("button", {
    name: m.accountUnlimitedAutoRenewalCancel({}, { locale }),
  });
  const status = view.getByRole("status");

  expect(status.textContent).toContain(
    m.accountUnlimitedAutoRenewalPlan(
      { date: nextRenewalOn, amount },
      { locale }
    )
  );
  expect(
    view.getByText(m.accountUnlimitedAutoRenewalScope({}, { locale }))
  ).toBeTruthy();
  expect(
    view.getByText(m.accountUnlimitedAutoRenewalManualRenewNote({}, { locale }))
  ).toBeTruthy();

  fireEvent.click(stopButton);
  expect(stopRenewal).not.toHaveBeenCalled();
  expect(
    view.getByText(m.accountUnlimitedAutoRenewalConfirmPrompt({}, { locale }))
  ).toBeTruthy();

  const confirmButton = view.getByRole("button", {
    name: m.accountUnlimitedAutoRenewalConfirm({}, { locale }),
  });
  fireEvent.click(confirmButton);
  await waitFor(() =>
    expect(confirmButton.getAttribute("aria-busy")).toBe("true")
  );
  expect(stopRenewal).toHaveBeenCalledWith({ orderId });
  await act(async () => action.resolve({ data: { status: "cancelled" } }));

  expect(status.textContent).toBe(
    m.accountUnlimitedAutoRenewalStoppedUntil({ date: endsOn }, { locale })
  );
  expect(view.queryByRole("button")).toBeNull();
  expect(refresh).toHaveBeenCalledTimes(1);
  expect(
    view
      .getByRole("link", { name: m.unlimitedAccessTodayTitle({}, { locale }) })
      .getAttribute("href")
  ).toBe(accessPath);
  expect(
    view
      .getByRole("link", { name: m.unlimitedPassRenew({}, { locale }) })
      .getAttribute("href")
  ).toBe(renewalPath);
});

test("lets the customer dismiss the inline confirmation without stopping renewal", () => {
  const view = renderCard(pass);

  fireEvent.click(
    view.getByRole("button", {
      name: m.accountUnlimitedAutoRenewalCancel({}, { locale }),
    })
  );
  fireEvent.click(
    view.getByRole("button", {
      name: m.accountUnlimitedAutoRenewalKeep({}, { locale }),
    })
  );

  expect(stopRenewal).not.toHaveBeenCalled();
  expect(
    view.getByRole("button", {
      name: m.accountUnlimitedAutoRenewalCancel({}, { locale }),
    })
  ).toBeTruthy();
  expect(view.getByRole("status").textContent).toContain(nextRenewalOn);
});

test("shows permanent unavailable copy with support email when cancellation is unavailable", async () => {
  stopRenewal.mockResolvedValueOnce({ data: { status: "unavailable" } });
  const view = renderCard(pass);
  const alert = view.getByRole("alert");
  expect(alert.textContent).toBe("");

  fireEvent.click(
    view.getByRole("button", {
      name: m.accountUnlimitedAutoRenewalCancel({}, { locale }),
    })
  );
  fireEvent.click(
    view.getByRole("button", {
      name: m.accountUnlimitedAutoRenewalConfirm({}, { locale }),
    })
  );

  const supportEmail = workspaceSiteConstants.contact.infoEmail;
  await waitFor(() => expect(alert.textContent).toContain(supportEmail));
  expect(
    view.getByRole("link", { name: supportEmail }).getAttribute("href")
  ).toBe(`mailto:${supportEmail}`);
  expect(view.getByRole("status").textContent).toContain(nextRenewalOn);
  expect(refresh).not.toHaveBeenCalled();
});

const confirmStop = async (view: ReturnType<typeof renderCard>) => {
  fireEvent.click(
    view.getByRole("button", {
      name: m.accountUnlimitedAutoRenewalCancel({}, { locale }),
    })
  );
  await act(async () => {
    fireEvent.click(
      view.getByRole("button", {
        name: m.accountUnlimitedAutoRenewalConfirm({}, { locale }),
      })
    );
  });
  // Reading back never sends the cancellation again.
  expect(stopRenewal).toHaveBeenCalledTimes(1);
  expect(readRenewal).toHaveBeenCalledWith({ orderId });
};
const textOf = (copy: string) => copy.replaceAll(/<[^>]+>/g, "");

test.each([
  [
    "customer",
    m.accountUnlimitedAutoRenewalStoppedUntil({ date: endsOn }, { locale }),
  ],
  [
    "replaced",
    m.accountUnlimitedAutoRenewalReplaced({ date: endsOn }, { locale }),
  ],
] as const)(
  "shows renewal as stopped (%s) behind an unclear answer once it reads as stopped",
  async (reason, copy) => {
    stopRenewal.mockResolvedValueOnce({ serverError: "unavailable" });
    readRenewal.mockResolvedValueOnce({
      data: { status: "cancelled", reason },
    });
    const view = renderCard(pass);
    await confirmStop(view);

    expect(view.getByRole("status").textContent).toBe(copy);
    expect(view.getByRole("alert").textContent).toBe("");
    expect(refresh).toHaveBeenCalledTimes(1);
  }
);

test.each([
  [
    "still on",
    { data: { status: "pending" } },
    textOf(m.accountUnlimitedAutoRenewalNotStopped({}, { locale })),
  ],
  [
    "unlisted",
    { data: { status: "unavailable" } },
    textOf(m.accountUnlimitedAutoRenewalUnconfirmed({}, { locale })),
  ],
  [
    "unreadable",
    { serverError: "Session expired." },
    `Session expired. ${textOf(m.accountUnlimitedAutoRenewalUnconfirmedAfterReason({}, { locale }))}`,
  ],
] satisfies [string, ReadRenewalActionResult, string][])(
  "lets the customer stop again or write when renewal reads as %s after a lost answer",
  async (_name, read, copy) => {
    stopRenewal.mockRejectedValueOnce(new Error("synthetic network loss"));
    readRenewal.mockResolvedValueOnce(read);
    const view = renderCard(pass);
    await confirmStop(view);

    expect(view.getByRole("alert").textContent).toBe(copy);
    expect(
      view
        .getByRole("link", { name: workspaceSiteConstants.contact.infoEmail })
        .getAttribute("href")
    ).toBe(`mailto:${workspaceSiteConstants.contact.infoEmail}`);
    expect(view.getByRole("status").textContent).toContain(nextRenewalOn);
    expect(
      view.getByRole("button", {
        name: m.accountUnlimitedAutoRenewalConfirm({}, { locale }),
      })
    ).toBeTruthy();
    expect(refresh).not.toHaveBeenCalled();
  }
);

test("distinguishes customer-stopped and replaced-by-newer-membership states with paid end date", () => {
  const customerStopped = renderCard({
    ...pass,
    autoRenewal: { status: "cancelled", reason: "customer" },
  });
  expect(customerStopped.getByRole("status").textContent).toBe(
    m.accountUnlimitedAutoRenewalStoppedUntil({ date: endsOn }, { locale })
  );
  expect(customerStopped.queryByRole("button")).toBeNull();
  customerStopped.unmount();

  const replacedActive = renderCard({
    ...pass,
    autoRenewal: { status: "cancelled", reason: "replaced" },
  });
  expect(replacedActive.getByRole("status").textContent).toBe(
    m.accountUnlimitedAutoRenewalReplaced({ date: endsOn }, { locale })
  );
  expect(replacedActive.queryByRole("button")).toBeNull();
  replacedActive.unmount();

  const replacedExpired = renderCard({
    orderId,
    tier: "Open Space",
    boughtForYou: false,
    period: "10. 11. – 9. 12. 2026",
    endsOn,
    seating: { kind: "shared" },
    status: "expired",
    autoRenewal: { status: "cancelled", reason: "replaced" },
  });
  expect(replacedExpired.getByRole("status").textContent).toBe(
    m.accountUnlimitedAutoRenewalReplacedEnded({ date: endsOn }, { locale })
  );
  expect(replacedExpired.queryByRole("button")).toBeNull();
  replacedExpired.unmount();

  const oneTime = renderCard({ ...pass, autoRenewal: undefined });
  expect(
    oneTime.queryByText(m.accountUnlimitedAutoRenewalTitle({}, { locale }))
  ).toBeNull();
});

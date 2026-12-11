import {
  afterAll,
  afterEach,
  beforeEach,
  describe,
  expect,
  mock,
  spyOn,
  test,
} from "bun:test";
import type {
  CustomerSavedCards,
  SavedCardView,
} from "@/features/account/contracts";
import { getAccountSectionPath } from "@/features/account/routes";
import type * as SavedCardActions from "@/features/account/saved-card-actions";
import { m } from "@/features/i18n";
import {
  registerWorkspaceComponentTestEnv,
  unregisterWorkspaceComponentTestEnv,
} from "@/shared/testing/workspace-component-test-env";

registerWorkspaceComponentTestEnv();
// @testing-library/react must load after the happy-dom registration.
const { act, cleanup, fireEvent, render, within } = await import(
  "@testing-library/react"
);

const locale = "en-US";
const en = { locale } as const;
const hostedPage = "https://nexi.invalid/hosted/card-verification";

const startSavedCardEnrollment = mock<
  typeof SavedCardActions.startSavedCardEnrollment
>(() => Promise.resolve({ data: { hostedPage } }));
const removeSavedCard = mock<typeof SavedCardActions.removeSavedCard>(() =>
  Promise.resolve({ data: { status: "removed" as const } })
);
mock.module("@/features/account/saved-card-actions", () => ({
  startSavedCardEnrollment,
  removeSavedCard,
}));

const { SavedPaymentCards } = await import("./saved-payment-cards");

const visa: SavedCardView = {
  contractId: "dhcardcontract0001",
  circuit: "VISA",
  suffix: "4242",
};
const mastercard: SavedCardView = {
  contractId: "dhcardcontract0002",
  circuit: "MC",
  suffix: "5100",
};
const unknownCircuit: SavedCardView = {
  contractId: "dhcardcontract0003",
  circuit: "JCB",
  suffix: "0005",
};
const withoutSuffix: SavedCardView = {
  contractId: "dhcardcontract0004",
  circuit: "VISA",
};
const withoutCircuit: SavedCardView = {
  contractId: "dhcardcontract0005",
  suffix: "1111",
};

const visaLabel = m.accountSavedCardDisplayWithSuffix(
  { circuit: "Visa", suffix: "4242" },
  en
);

const loaded = (cards: readonly SavedCardView[]) =>
  Promise.resolve<CustomerSavedCards>({ kind: "loaded", cards });

const renderCards = async (cards: Promise<CustomerSavedCards>) => {
  let view: ReturnType<typeof render> | undefined;
  await act(async () => {
    view = render(<SavedPaymentCards cards={cards} locale={locale} />);
  });
  if (view === undefined) throw new Error("The section did not render");
  const rendered = view;
  const notice = () => {
    const status = rendered.container.querySelector(
      '[data-slot="saved-card-notice"] [role="status"]'
    );
    if (status === null) throw new Error("Missing the notice region");
    return status;
  };
  const addTile = () =>
    rendered.container.querySelector<HTMLButtonElement>(
      '[data-slot="saved-card-add"]'
    );
  const dialog = () => rendered.queryByRole("dialog");
  return { view: rendered, notice, addTile, dialog };
};

/** Lets the section's pending animation frames run. */
const nextFrame = async () => {
  await act(async () => {
    await new Promise<void>((resolve) => {
      requestAnimationFrame(() => resolve());
    });
  });
};

const click = async (element: Element) => {
  await act(async () => {
    fireEvent.click(element);
  });
};

const billingPath = getAccountSectionPath(locale, "billing");
const originalHref = window.location.href;
const visitBilling = (search = "") => {
  window.happyDOM.setURL(`https://deskohub.test${billingPath}${search}`);
};

const assign = spyOn(window.location, "assign");
const replaceState = spyOn(window.history, "replaceState");

beforeEach(() => {
  visitBilling();
  startSavedCardEnrollment.mockClear();
  startSavedCardEnrollment.mockImplementation(() =>
    Promise.resolve({ data: { hostedPage } })
  );
  removeSavedCard.mockClear();
  removeSavedCard.mockImplementation(() =>
    Promise.resolve({ data: { status: "removed" as const } })
  );
  assign.mockClear();
  assign.mockImplementation(() => undefined);
  replaceState.mockClear();
});

afterEach(cleanup);
afterAll(async () => {
  window.happyDOM.setURL(originalHref);
  assign.mockRestore();
  replaceState.mockRestore();
  await unregisterWorkspaceComponentTestEnv();
});

describe("SavedPaymentCards loading", () => {
  test("shows row skeletons and announces loading until the cards arrive", async () => {
    const pending = Promise.withResolvers<CustomerSavedCards>();
    const { view } = await renderCards(pending.promise);
    const loadingStatus = view.getByText(m.accountSavedCardLoading({}, en));

    expect(loadingStatus.closest('[role="status"]')).toBeTruthy();
    expect(
      view.container.querySelector('[data-slot="saved-cards-skeleton"]')
    ).toBeTruthy();

    await act(async () => {
      pending.resolve({ kind: "loaded", cards: [visa] });
      await pending.promise;
    });

    expect(view.queryByText(m.accountSavedCardLoading({}, en))).toBeNull();
    expect(
      view.container.querySelector('[data-slot="saved-cards-skeleton"]')
    ).toBeNull();
    expect(view.getByText(visaLabel)).toBeTruthy();
  });
});

describe("SavedPaymentCards list", () => {
  test("labels each card by its scheme name and last digits", async () => {
    const { view } = await renderCards(
      loaded([visa, mastercard, unknownCircuit, withoutSuffix, withoutCircuit])
    );
    const list = view.getByRole("list", {
      name: m.accountBillingPaymentMethodsTitle({}, en),
    });
    const rows = within(list).getAllByRole("listitem");
    const labels = rows.map(
      (row) =>
        (row.querySelector("p .sr-only") ?? row.querySelector("p"))?.textContent
    );

    expect(labels).toEqual([
      visaLabel,
      m.accountSavedCardDisplayWithSuffix(
        { circuit: "Mastercard", suffix: "5100" },
        en
      ),
      m.accountSavedCardDisplayWithSuffix(
        { circuit: "JCB", suffix: "0005" },
        en
      ),
      m.accountSavedCardDisplayWithoutSuffix({}, en),
      m.accountSavedCardDisplayWithoutSuffix({}, en),
    ]);
    expect(rows[0]?.querySelector('p [aria-hidden="true"]')?.textContent).toBe(
      "Visa•••• 4242"
    );
    expect(rows[1]?.querySelector('p [aria-hidden="true"]')?.textContent).toBe(
      "Mastercard•••• 5100"
    );
    expect(rows[3]?.querySelector("p .sr-only")).toBeNull();
    expect(rows[4]?.querySelector("p .sr-only")).toBeNull();
  });

  test("says when the account has no saved cards", async () => {
    const { view } = await renderCards(loaded([]));

    expect(view.getByText(m.accountSavedCardListEmpty({}, en))).toBeTruthy();
    expect(view.queryByRole("list")).toBeNull();
    expect(
      view.container.querySelectorAll('[data-slot="saved-card-add"]')
    ).toHaveLength(1);
    expect(
      view.container.querySelector(
        '[data-slot="saved-cards-empty"] [data-slot="saved-card-add"]'
      )
    ).not.toBeNull();
  });

  test("renders exactly one Add button in loaded and failed states", async () => {
    const loadedView = await renderCards(loaded([visa]));
    expect(
      loadedView.view.container.querySelectorAll('[data-slot="saved-card-add"]')
    ).toHaveLength(1);
    cleanup();

    const failedView = await renderCards(Promise.resolve({ kind: "failed" }));
    const addButtons = failedView.view.container.querySelectorAll(
      '[data-slot="saved-card-add"]'
    );
    expect(addButtons).toHaveLength(1);
    const failedAddButton = addButtons.item(0);
    if (failedAddButton === null) {
      throw new Error("Missing Add button in failed state");
    }
    await click(failedAddButton);
    expect(startSavedCardEnrollment).toHaveBeenCalledTimes(1);
  });

  test("says when the cards couldn't be listed, never as an empty list", async () => {
    const { view } = await renderCards(Promise.resolve({ kind: "failed" }));

    expect(
      view.getByText(m.accountSavedCardListUnavailable({}, en))
    ).toBeTruthy();
    expect(view.queryByText(m.accountSavedCardListEmpty({}, en))).toBeNull();
    expect(view.queryByRole("list")).toBeNull();
  });
});

describe("SavedPaymentCards adding a card", () => {
  test("opens Nexi's hosted card verification from the add tile", async () => {
    const { addTile, view } = await renderCards(loaded([]));
    const tile = view.getByRole("button", {
      name: m.accountBillingAddPaymentCard({}, en),
    });

    expect(tile).toBe(addTile());
    expect(tile.getAttribute("type")).toBe("button");
    expect(tile).toHaveProperty("disabled", false);

    await click(tile);

    expect(startSavedCardEnrollment.mock.calls).toEqual([[{}]]);
    expect(assign.mock.calls).toEqual([[hostedPage]]);
    expect(addTile()?.textContent).toBe(m.accountSavedCardAdding({}, en));
    expect(addTile()).toHaveProperty("disabled", true);
  });

  test("shows the tile as adding while the enrollment starts", async () => {
    const started = Promise.withResolvers<{ data: { hostedPage: string } }>();
    startSavedCardEnrollment.mockImplementation(() => started.promise);
    const { addTile } = await renderCards(loaded([]));
    const tile = addTile();
    if (tile === null) throw new Error("Missing the add tile");

    await click(tile);

    expect(addTile()?.textContent).toBe(m.accountSavedCardAdding({}, en));
    expect(addTile()).toHaveProperty("disabled", true);
    expect(assign).not.toHaveBeenCalled();

    await act(async () => {
      started.resolve({ data: { hostedPage } });
      await started.promise;
    });
    expect(assign.mock.calls).toEqual([[hostedPage]]);
  });

  test("offers the tile again on a page restored from the back-forward cache", async () => {
    const { addTile } = await renderCards(loaded([]));
    const tile = addTile();
    if (tile === null) throw new Error("Missing the add tile");
    await click(tile);
    expect(addTile()).toHaveProperty("disabled", true);

    await act(async () => {
      window.dispatchEvent(
        Object.assign(new Event("pageshow"), { persisted: true })
      );
    });

    expect(addTile()).toHaveProperty("disabled", false);
    expect(addTile()?.textContent).toBe(m.accountBillingAddPaymentCard({}, en));
  });

  test("reports the action's refusal in the notice region", async () => {
    const refusal = m.accountSavedCardEnrollmentLimit({}, en);
    startSavedCardEnrollment.mockImplementation(() =>
      Promise.resolve({ serverError: refusal })
    );
    const { addTile, notice } = await renderCards(loaded([]));
    const tile = addTile();
    if (tile === null) throw new Error("Missing the add tile");

    await click(tile);

    expect(notice().textContent).toBe(refusal);
    expect(assign).not.toHaveBeenCalled();
    expect(addTile()).toHaveProperty("disabled", false);
  });

  test("falls back to the generic failure when the action gives no message", async () => {
    startSavedCardEnrollment.mockImplementation(() =>
      Promise.reject(new Error("Synthetic transport failure"))
    );
    const { addTile, notice } = await renderCards(loaded([]));
    const tile = addTile();
    if (tile === null) throw new Error("Missing the add tile");

    await click(tile);

    expect(notice().textContent).toBe(m.accountSavedCardGenericError({}, en));
    expect(assign).not.toHaveBeenCalled();
  });
});

describe("SavedPaymentCards returned card verification", () => {
  const dismissButton = (view: ReturnType<typeof render>) =>
    view.queryByRole("button", {
      name: m.accountSavedCardFeedbackDismiss({}, en),
    });

  test.each([
    ["confirmed", m.accountSavedCardFlowConfirmed({}, en)],
    ["pending", m.accountSavedCardFlowPending({}, en)],
    ["cancelled", m.accountSavedCardFlowCancelled({}, en)],
    ["failed", m.accountSavedCardFlowFailed({}, en)],
  ])(
    "reports a %s verification once, dropping it from the URL",
    async (flow, message) => {
      const search = `?${new URLSearchParams({ cardFlow: flow })}`;
      visitBilling(search);
      // Holds the section's animation frames, so the first paint is seen.
      const frames: FrameRequestCallback[] = [];
      const requestFrame = spyOn(
        globalThis,
        "requestAnimationFrame"
      ).mockImplementation((callback) => {
        frames.push(callback);
        return frames.length;
      });
      const { notice } = await renderCards(loaded([visa]));
      requestFrame.mockRestore();

      // The status region paints empty first, so screen readers announce
      // the outcome when it arrives.
      expect(notice().textContent).toBe("");
      expect(window.location.search).toBe(search);

      await act(async () => {
        for (const run of frames) run(0);
      });

      expect(notice().textContent).toBe(message);
      expect(window.location.pathname).toBe(billingPath);
      expect(window.location.search).toBe("");
    }
  );

  test("keeps the URL's other parameters and fragment", async () => {
    visitBilling("?ref=menu&cardFlow=confirmed#payment-methods");
    await renderCards(loaded([visa]));
    await nextFrame();

    expect(window.location.pathname).toBe(billingPath);
    expect(window.location.search).toBe("?ref=menu");
    expect(window.location.hash).toBe("#payment-methods");
  });

  test("clears the report on dismiss", async () => {
    visitBilling("?cardFlow=confirmed");
    const { notice, view } = await renderCards(loaded([visa]));
    await nextFrame();
    const dismiss = dismissButton(view);
    if (dismiss === null) throw new Error("Missing the dismiss control");
    expect(dismiss.getAttribute("type")).toBe("button");

    await click(dismiss);

    expect(notice().textContent).toBe("");
    expect(dismissButton(view)).toBeNull();
    expect(replaceState).toHaveBeenCalledTimes(1);
  });

  test("clears the report when another card is added", async () => {
    visitBilling("?cardFlow=failed");
    const { addTile, notice } = await renderCards(loaded([visa]));
    await nextFrame();
    const tile = addTile();
    if (tile === null) throw new Error("Missing the add tile");

    await click(tile);

    expect(notice().textContent).toBe("");
    expect(assign.mock.calls).toEqual([[hostedPage]]);
  });

  test("replaces the report with a removal's, which doesn't bring it back", async () => {
    visitBilling("?cardFlow=confirmed");
    const { dialog, notice, view } = await renderCards(loaded([visa]));
    await nextFrame();

    await click(
      view.getByRole("button", {
        name: m.accountSavedCardRemoveConfirmAction({}, en),
      })
    );
    const confirmation = dialog();
    if (confirmation === null) throw new Error("The dialog did not open");
    await click(
      within(confirmation).getByRole("button", {
        name: m.accountSavedCardRemoveConfirmAction({}, en),
      })
    );
    expect(notice().textContent).toBe(m.accountSavedCardRemoved({}, en));

    const dismiss = dismissButton(view);
    if (dismiss === null) throw new Error("Missing the dismiss control");
    await click(dismiss);

    expect(notice().textContent).toBe("");
  });

  test("ignores an unknown outcome and leaves the URL alone", async () => {
    visitBilling("?cardFlow=approved");
    const { notice, view } = await renderCards(loaded([visa]));
    await nextFrame();

    expect(notice().textContent).toBe("");
    expect(dismissButton(view)).toBeNull();
    expect(window.location.search).toBe("?cardFlow=approved");
    expect(replaceState).not.toHaveBeenCalled();
  });
});

describe("SavedPaymentCards removing a card", () => {
  const removeButtonFor = (
    view: ReturnType<typeof render>,
    description: string
  ) => {
    const button = view.getByRole("button", {
      name: m.accountSavedCardRemoveConfirmAction({}, en),
      description,
    });
    expect(button.getAttribute("type")).toBe("button");
    return button;
  };

  const confirmBody = (label: string) =>
    m.accountSavedCardRemoveConfirmBody({ card: label }, en);
  const mastercardLabel = m.accountSavedCardDisplayWithSuffix(
    { circuit: "Mastercard", suffix: "5100" },
    en
  );
  const openRemoval = async (
    rendered: Awaited<ReturnType<typeof renderCards>>,
    label: string
  ) => {
    await click(removeButtonFor(rendered.view, label));
    const confirmation = rendered.dialog();
    if (confirmation === null) throw new Error("The dialog did not open");
    const button = (name: string) => {
      const element = within(confirmation).getByRole("button", { name });
      if (!(element instanceof HTMLButtonElement)) {
        throw new Error(`Expected ${name} to be a button`);
      }
      return element;
    };
    return {
      confirmation,
      confirm: () => button(m.accountSavedCardRemoveConfirmAction({}, en)),
      cancel: () => button(m.accountSavedCardRemoveCancelAction({}, en)),
    };
  };

  test("names each row's Remove control by the card it removes", async () => {
    const { view } = await renderCards(loaded([visa, mastercard]));

    expect(removeButtonFor(view, visaLabel)).toBeTruthy();
    expect(removeButtonFor(view, mastercardLabel)).toBeTruthy();
  });

  test("removes the confirmed card and reports it removed", async () => {
    const { dialog, notice, view } = await renderCards(
      loaded([visa, mastercard])
    );

    await click(removeButtonFor(view, mastercardLabel));
    const confirmation = dialog();
    if (confirmation === null) throw new Error("The dialog did not open");
    expect(
      within(confirmation).getByText(
        m.accountSavedCardRemoveConfirmTitle({}, en)
      )
    ).toBeTruthy();
    expect(
      within(confirmation).getByText(confirmBody(mastercardLabel))
    ).toBeTruthy();

    await click(
      within(confirmation).getByRole("button", {
        name: m.accountSavedCardRemoveConfirmAction({}, en),
      })
    );

    expect(removeSavedCard.mock.calls).toEqual([
      [{ contractId: mastercard.contractId }],
    ]);
    expect(dialog()).toBeNull();
    expect(notice().textContent).toBe(m.accountSavedCardRemoved({}, en));
  });

  test("dismisses the removal report without touching the URL", async () => {
    const { dialog, notice, view } = await renderCards(loaded([visa]));
    await click(removeButtonFor(view, visaLabel));
    const confirmation = dialog();
    if (confirmation === null) throw new Error("The dialog did not open");
    await click(
      within(confirmation).getByRole("button", {
        name: m.accountSavedCardRemoveConfirmAction({}, en),
      })
    );
    expect(notice().textContent).toBe(m.accountSavedCardRemoved({}, en));

    await click(
      view.getByRole("button", {
        name: m.accountSavedCardFeedbackDismiss({}, en),
      })
    );

    expect(notice().textContent).toBe("");
    expect(replaceState).not.toHaveBeenCalled();
  });

  test("keeps the dialog open with the action's refusal", async () => {
    const refusal = m.accountSavedCardRemovalRetry({}, en);
    removeSavedCard.mockImplementation(() =>
      Promise.resolve({ serverError: refusal })
    );
    const { dialog, notice, view } = await renderCards(loaded([visa]));

    await click(removeButtonFor(view, visaLabel));
    const confirmation = dialog();
    if (confirmation === null) throw new Error("The dialog did not open");
    await click(
      within(confirmation).getByRole("button", {
        name: m.accountSavedCardRemoveConfirmAction({}, en),
      })
    );

    expect(dialog()).toBe(confirmation);
    expect(within(confirmation).getByText(refusal)).toBeTruthy();
    expect(notice().textContent).toBe("");
  });

  test("falls back to the removal failure when the action gives no message", async () => {
    removeSavedCard.mockImplementation(() =>
      Promise.reject(new Error("Synthetic transport failure"))
    );
    const { dialog, view } = await renderCards(loaded([visa]));

    await click(removeButtonFor(view, visaLabel));
    const confirmation = dialog();
    if (confirmation === null) throw new Error("The dialog did not open");
    await click(
      within(confirmation).getByRole("button", {
        name: m.accountSavedCardRemoveConfirmAction({}, en),
      })
    );

    expect(dialog()).toBe(confirmation);
    expect(
      within(confirmation).getByText(m.accountSavedCardRemovalFailed({}, en))
    ).toBeTruthy();
  });

  test("closes on cancel without removing the card", async () => {
    const { dialog, notice, view } = await renderCards(loaded([visa]));

    await click(removeButtonFor(view, visaLabel));
    const confirmation = dialog();
    if (confirmation === null) throw new Error("The dialog did not open");
    await click(
      within(confirmation).getByRole("button", {
        name: m.accountSavedCardRemoveCancelAction({}, en),
      })
    );

    expect(removeSavedCard).not.toHaveBeenCalled();
    expect(dialog()).toBeNull();
    expect(notice().textContent).toBe("");
  });

  test("can't be cancelled or confirmed again while the removal runs", async () => {
    const removal = Promise.withResolvers<{
      data: { status: "removed" };
    }>();
    removeSavedCard.mockImplementation(() => removal.promise);
    const rendered = await renderCards(loaded([visa]));
    const { confirm, cancel, confirmation } = await openRemoval(
      rendered,
      visaLabel
    );

    await click(confirm());

    expect(confirm().disabled).toBe(true);
    expect(cancel().disabled).toBe(true);
    await act(async () => {
      fireEvent.keyDown(confirmation, { key: "Escape" });
    });
    expect(rendered.dialog()).toBe(confirmation);
    expect(removeSavedCard).toHaveBeenCalledTimes(1);

    await act(async () => {
      removal.resolve({ data: { status: "removed" } });
      await removal.promise;
    });
    expect(rendered.dialog()).toBeNull();
    expect(rendered.notice().textContent).toBe(
      m.accountSavedCardRemoved({}, en)
    );
  });

  test("clears a removal failure once the dialog closes", async () => {
    const refusal = m.accountSavedCardRemovalRetry({}, en);
    removeSavedCard.mockImplementation(() =>
      Promise.resolve({ serverError: refusal })
    );
    const rendered = await renderCards(loaded([visa, mastercard]));
    const first = await openRemoval(rendered, visaLabel);
    await click(first.confirm());
    expect(within(first.confirmation).getByText(refusal)).toBeTruthy();

    await click(first.cancel());
    expect(rendered.dialog()).toBeNull();
    const second = await openRemoval(rendered, mastercardLabel);

    expect(
      within(second.confirmation).getByText(confirmBody(mastercardLabel))
    ).toBeTruthy();
    expect(within(second.confirmation).queryByText(refusal)).toBeNull();
  });
});

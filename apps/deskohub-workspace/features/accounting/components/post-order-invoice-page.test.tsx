import {
  afterAll,
  afterEach,
  beforeEach,
  describe,
  expect,
  mock,
  test,
} from "bun:test";
import { m } from "@/features/i18n";
import { workspaceReservationIdSchema } from "@/features/reservation/persistence-contracts";
import { elementOf } from "@/shared/testing/dom-element.test-utils";
import { visitEarly } from "@/shared/testing/early-visitor.test-utils";
import {
  type WorkspaceActionExecute,
  workspaceActionCallbacks,
  workspaceUseAction,
} from "@/shared/testing/workspace-component-module-mocks";
import {
  registerWorkspaceComponentTestEnv,
  unregisterWorkspaceComponentTestEnv,
} from "@/shared/testing/workspace-component-test-env";

mock.module("@/features/accounting/actions/manage-post-order-invoice", () => ({
  managePostOrderInvoice: async () => ({}),
}));

registerWorkspaceComponentTestEnv();
// React DOM, which @testing-library/react loads, must load after the
// happy-dom registration to handle input events.
const { act, cleanup, fireEvent, render } = await import(
  "@testing-library/react"
);
const { PostOrderInvoicePage } = await import("./post-order-invoice-page");
const locale = "en-US";
const orderId = workspaceReservationIdSchema.make("reservation-id");

type InvoiceAction =
  typeof import("@/features/accounting/actions/manage-post-order-invoice").managePostOrderInvoice;
type InvoiceResult = Awaited<ReturnType<InvoiceAction>>["data"];
type ActionCallbacks = ReturnType<
  typeof workspaceActionCallbacks<InvoiceResult>
>;

// Captures the page's action callbacks and lets a test choose whether the
// action is running.
const captureAction = ({ isExecuting = false } = {}) => {
  const execute = mock<WorkspaceActionExecute>();
  let callbacks: ActionCallbacks | undefined;
  workspaceUseAction.mockImplementation((_action, options) => {
    callbacks = workspaceActionCallbacks(options, execute);
    return { execute, isExecuting };
  });
  const settle = (run: (callbacks: ActionCallbacks) => void) =>
    act(() => {
      if (!callbacks) throw new Error("Invoice action was not set up");
      run(callbacks);
    });
  return { execute, settle };
};

const stateOf = (container: HTMLElement) =>
  container
    .querySelector("[data-post-order-invoice]")
    ?.getAttribute("data-post-order-invoice");

const linkTargets = (container: HTMLElement) =>
  Array.from(
    container.querySelectorAll("[data-post-order-invoice] a"),
    (link) => link.getAttribute("href")?.split("?")[0]
  );

describe("PostOrderInvoicePage", () => {
  beforeEach(() => {
    workspaceUseAction.mockReset();
  });
  afterEach(async () => {
    cleanup();
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
  afterAll(unregisterWorkspaceComponentTestEnv);

  test("renders a blank masked personal billing form with visible validation", async () => {
    const { execute } = captureAction();
    const view = render(
      <PostOrderInvoicePage
        initialState="create"
        locale={locale}
        orderId={orderId}
      />
    );

    expect(
      elementOf(
        view.getByLabelText(
          m.reservationBillingAddressLine1Label({}, { locale })
        ),
        HTMLInputElement
      ).value
    ).toBe("");
    expect(view.queryByLabelText("Legal company name")).toBeNull();
    expect(view.queryByLabelText("Email")).toBeNull();
    expect(view.getByRole("option", { name: "Czechia" })).toBeTruthy();
    expect(
      view.getByRole("button", {
        name: m.postOrderInvoiceCreateButton({}, { locale }),
      })
    ).toBeTruthy();
    expect(
      view.container
        .querySelector("[data-post-order-invoice]")
        ?.getAttribute("data-ph-no-capture")
    ).toBe("");

    const form = view.container.querySelector("form");
    if (!form) throw new Error("Invoice form missing");
    fireEvent.submit(form);
    expect(
      (await view.findAllByText("This field is required.")).length
    ).toBeGreaterThan(0);
    expect(execute).not.toHaveBeenCalled();
  });

  const fillAddress = (view: ReturnType<typeof render>) => {
    const fields = {
      [m.reservationBillingAddressLine1Label({}, { locale })]: "Test street 1",
      [m.reservationBillingCityLabel({}, { locale })]: "Prague",
      [m.reservationBillingPostalCodeLabel({}, { locale })]: "110 00",
    };
    for (const [label, value] of Object.entries(fields)) {
      act(() => {
        fireEvent.change(view.getByLabelText(label), { target: { value } });
      });
    }
  };

  // Submits the address form and lets its asynchronous validation settle.
  const submitAddress = async (view: ReturnType<typeof render>) => {
    const form = view.container.querySelector("form");
    if (!form) throw new Error("Invoice form missing");
    await act(async () => {
      fireEvent.submit(form);
    });
  };

  const resend = (view: ReturnType<typeof render>) => {
    fireEvent.click(
      view.getByRole("button", {
        name: m.postOrderInvoiceResendButton({}, { locale }),
      })
    );
  };

  test("creates the invoice for the entered address with the reservation access", async () => {
    const { execute, settle } = captureAction();
    const view = render(
      <PostOrderInvoicePage
        initialState="create"
        locale={locale}
        orderId={orderId}
      />
    );
    fillAddress(view);
    await submitAddress(view);
    settle(({ onTransportError }) => onTransportError());
    expect(view.container.querySelector("output")?.textContent).toBe(
      m.postOrderInvoiceActionError({}, { locale })
    );
    await submitAddress(view);

    expect(execute).toHaveBeenCalledTimes(2);
    expect(execute.mock.calls[1]?.[0]).toEqual({
      locale,
      orderId,
      operation: "create",
      address: {
        line1: "Test street 1",
        city: "Prague",
        postalCode: "110 00",
        country: "CZ",
      },
    });
    // Starting a request clears the previous notice.
    expect(view.container.querySelector("output")).toBeNull();
  });

  test.each(["Floor 2", ""])(
    "sends the address shown, entered before the page was ready (line 2 %p)",
    async (line2) => {
      const { execute } = captureAction();
      const entries = {
        "address.line1": "Test street 1",
        "address.line2": line2,
        "address.city": "Bratislava",
        "address.postalCode": "811 01",
        "address.country": "SK",
      };
      const { container, shown } = await visitEarly(
        <PostOrderInvoicePage
          initialState="create"
          locale={locale}
          orderId={orderId}
        />,
        entries
      );
      expect(shown()).toEqual(entries);
      await act(async () => {
        fireEvent.submit(
          elementOf(container.querySelector("form"), HTMLFormElement)
        );
      });

      expect(execute.mock.calls[0]?.[0]).toEqual({
        locale,
        orderId,
        operation: "create",
        address: {
          line1: "Test street 1",
          ...(line2 && { line2 }),
          city: "Bratislava",
          postalCode: "811 01",
          country: "SK",
        },
      });
    }
  );

  test.each([false, true])(
    "shows the created invoice and offers a resend only on failed delivery (delivered %s)",
    async (delivered) => {
      const { settle } = captureAction();
      const view = render(
        <PostOrderInvoicePage
          initialState="create"
          locale={locale}
          orderId={orderId}
        />
      );

      fillAddress(view);
      await submitAddress(view);
      settle(({ onSuccess }) =>
        onSuccess({ data: { status: "created", delivered } })
      );
      expect(stateOf(view.container)).toBe("created");
      expect(view.container.querySelector("form")).toBeNull();
      expect(
        view.getByText(
          delivered
            ? m.postOrderInvoiceCreatedLead({}, { locale })
            : m.postOrderInvoiceCreatedDeliveryFailedLead({}, { locale })
        )
      ).toBeTruthy();
      expect(
        Boolean(
          view.queryByRole("button", {
            name: m.postOrderInvoiceResendButton({}, { locale }),
          })
        )
      ).toBe(!delivered);
    }
  );

  test("switches to the issued invoice when one already exists", async () => {
    const { settle } = captureAction();
    const view = render(
      <PostOrderInvoicePage
        initialState="create"
        locale={locale}
        orderId={orderId}
      />
    );

    fillAddress(view);
    await submitAddress(view);
    settle(({ onSuccess }) => onSuccess({ data: undefined }));
    expect(stateOf(view.container)).toBe("create");

    await submitAddress(view);
    settle(({ onSuccess }) =>
      onSuccess({ data: { status: "already-issued", delivered: true } })
    );
    expect(stateOf(view.container)).toBe("issued");
    expect(
      view.getByText(m.postOrderInvoiceIssuedTitle({}, { locale }))
    ).toBeTruthy();
    expect(
      view.getByRole("button", {
        name: m.postOrderInvoiceResendButton({}, { locale }),
      })
    ).toBeTruthy();
  });

  test("resends the issued invoice and reports failures in the notice", () => {
    const { execute, settle } = captureAction();
    const view = render(
      <PostOrderInvoicePage
        initialState="issued"
        locale={locale}
        orderId={orderId}
      />
    );

    resend(view);
    settle(({ onError }) => onError({ error: { serverError: "Server says" } }));
    expect(view.container.querySelector("output")?.textContent).toBe(
      "Server says"
    );

    resend(view);
    expect(execute).toHaveBeenCalledWith({
      locale,
      orderId,
      operation: "resend",
    });
    expect(view.container.querySelector("output")).toBeNull();

    settle(({ onError }) => onError({ error: {} }));
    expect(view.container.querySelector("output")?.textContent).toBe(
      m.postOrderInvoiceActionError({}, { locale })
    );
  });

  test("clears the delivery warning after a successful resend", () => {
    const { settle } = captureAction();
    const view = render(
      <PostOrderInvoicePage
        initialDeliveryFailed
        initialState="created"
        locale={locale}
        orderId={orderId}
      />
    );

    expect(
      view.getByText(
        m.postOrderInvoiceCreatedDeliveryFailedLead({}, { locale })
      )
    ).toBeTruthy();
    resend(view);
    settle(({ onSuccess }) => onSuccess({ data: { status: "resent" } }));

    expect(
      view.queryByText(
        m.postOrderInvoiceCreatedDeliveryFailedLead({}, { locale })
      )
    ).toBeNull();
    expect(view.queryByRole("button")).toBeNull();
    expect(
      view.getByText(m.postOrderInvoiceResentLead({}, { locale }))
    ).toBeTruthy();
  });

  test("disables and relabels the request buttons while a request runs", () => {
    captureAction({ isExecuting: true });
    const createView = render(
      <PostOrderInvoicePage
        initialState="create"
        locale={locale}
        orderId={orderId}
      />
    );
    const creating = elementOf(
      createView.getByRole("button", {
        name: m.postOrderInvoiceCreatingButton({}, { locale }),
      }),
      HTMLButtonElement
    );
    expect(creating.disabled).toBe(true);
    cleanup();

    const resendView = render(
      <PostOrderInvoicePage
        initialState="issued"
        locale={locale}
        orderId={orderId}
      />
    );
    const resending = elementOf(
      resendView.getByRole("button", {
        name: m.postOrderInvoiceResendingButton({}, { locale }),
      }),
      HTMLButtonElement
    );
    expect(resending.disabled).toBe(true);
  });

  test.each([
    [
      "invoice management is unavailable",
      "unavailable",
      m.postOrderInvoiceUnavailableTitle,
    ],
    [
      "the reservation's invoice was cancelled",
      "cancelled",
      m.postOrderInvoiceCancelledTitle,
    ],
  ] as const)("offers no form or resend when %s", (_, initialState, title) => {
    captureAction();
    const view = render(
      <PostOrderInvoicePage
        initialState={initialState}
        locale={locale}
        orderId={orderId}
      />
    );

    expect(stateOf(view.container)).toBe(initialState);
    expect(view.getByText(title({}, { locale }))).toBeTruthy();
    expect(view.container.querySelector("form")).toBeNull();
    expect(view.queryByRole("button")).toBeNull();
    expect(linkTargets(view.container)).toEqual([
      "/en-US/account/billing",
      "/en-US/contact",
    ]);
  });
});

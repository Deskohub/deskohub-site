import {
  afterAll,
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  mock,
  test,
} from "bun:test";
import {
  DotyposCustomerIdSchema,
  DotyposDiscountGroupIdSchema,
} from "@deskohub/dotypos";
import type { ReactNode } from "react";
import { m } from "@/features/administration/i18n";
import { formatDiscountAdjustment } from "@/features/checkout/format-discount-adjustment";
import {
  discountCodeIdSchema,
  voucherIdSchema,
} from "@/features/discounts/persistence-contracts";
import { elementOf } from "@/shared/testing/dom-element.test-utils";
import { workspaceUseAction } from "@/shared/testing/workspace-component-module-mocks";
import {
  registerWorkspaceComponentTestEnv,
  unregisterWorkspaceComponentTestEnv,
} from "@/shared/testing/workspace-component-test-env";

// react-dom decides how to synthesize change events while it is evaluated, so
// the DOM environment must exist before @testing-library/react loads.
registerWorkspaceComponentTestEnv();
const { act, cleanup, fireEvent, render, waitFor, within } = await import(
  "@testing-library/react"
);

const locale = "en-US";
const refresh = mock();

const navigation = await import("next/navigation");
mock.module("next/navigation", () => ({
  ...navigation,
  useParams: () => ({ locale }),
  useRouter: () => ({ back: mock(), push: mock(), refresh, replace: mock() }),
  unstable_rethrow: () => {},
}));

const mutateDiscountAdmin = mock();
mock.module("./actions", () => ({
  createDiscountAdminForm: mock(),
  createDiscountCodeAdminForm: mock(),
  deleteDiscountAdminForm: mock(),
  deleteDiscountCodeAdminForm: mock(),
  mutateDiscountAdmin,
  updateDiscountAdminForm: mock(),
  updateDiscountCodeAdminForm: mock(),
}));

type ActionCallbacks = {
  readonly onSuccess: (result: { readonly data?: unknown }) => void;
  readonly onError: (result: {
    readonly error: { readonly serverError?: string };
  }) => void;
  readonly onTransportError: () => void;
};

// Each test mounts one component, so the latest hook options per action are
// the ones its callbacks report to.
type WorkspaceAction = typeof mutateDiscountAdmin;
const actionCallbacks = new Map<unknown, ActionCallbacks>();
const execute = mock();
let isExecuting = false;

const callbacksOf = (action: WorkspaceAction) => {
  const callbacks = actionCallbacks.get(action);
  if (!callbacks) throw new Error("The action hook was not mounted.");
  return callbacks;
};

const report = (
  action: WorkspaceAction,
  run: (callbacks: ActionCallbacks) => void
) => act(() => run(callbacksOf(action)));

const renderInLocale = async (node: ReactNode) => {
  const { RouteLocaleProvider } = await import("@/shared/i18n/route-locale");
  return render(
    <RouteLocaleProvider locale={locale}>{node}</RouteLocaleProvider>
  );
};

const customerId = DotyposCustomerIdSchema.make("dotypos-customer");
const codeId = discountCodeIdSchema.make(
  "019c91dd-c560-7e55-b9d8-c95065efd52d"
);

describe("customer administration client controls", () => {
  beforeAll(() => {
    registerWorkspaceComponentTestEnv();
  });

  beforeEach(() => {
    refresh.mockClear();
    execute.mockReset();
    isExecuting = false;
    actionCallbacks.clear();
    workspaceUseAction.mockReset();
    workspaceUseAction.mockImplementation((action, options) => {
      actionCallbacks.set(action, {
        onSuccess: (result) => {
          options.onSuccess?.({ data: result.data, input: undefined });
        },
        onError: (result) => {
          options.onError?.({ error: result.error, input: undefined });
        },
        onTransportError: () => {
          options.onTransportError?.({
            error: new Error("transport"),
            input: undefined,
          });
        },
      });
      return { execute, isExecuting, result: {} };
    });
  });

  afterEach(() => {
    cleanup();
  });

  afterAll(async () => {
    await unregisterWorkspaceComponentTestEnv();
  });

  describe("confirmed mutation button", () => {
    const mutation = {
      kind: "make-code-unrestricted",
      codeId,
    } as const;
    const originalConfirm = globalThis.confirm;
    const confirm = mock(() => true);

    beforeEach(() => {
      confirm.mockReset();
      confirm.mockReturnValue(true);
      globalThis.confirm = confirm;
    });

    afterEach(() => {
      globalThis.confirm = originalConfirm;
    });

    const renderButton = async () => {
      const { ConfirmedMutationButton } = await import("./mutation-controls");
      return renderInLocale(
        <ConfirmedMutationButton confirmation="Really?" mutation={mutation}>
          Open to everyone
        </ConfirmedMutationButton>
      );
    };

    test("runs only when the operator confirms and refreshes after it succeeds", async () => {
      const view = await renderButton();
      const button = view.getByRole("button", { name: "Open to everyone" });

      confirm.mockReturnValue(false);
      fireEvent.click(button);
      expect(confirm).toHaveBeenCalledWith("Really?");
      expect(execute).not.toHaveBeenCalled();

      confirm.mockReturnValue(true);
      fireEvent.click(button);
      expect(execute).toHaveBeenCalledWith(mutation);

      await report(mutateDiscountAdmin, ({ onSuccess }) =>
        onSuccess({ data: { notice: "Saved." } })
      );
      expect(refresh).toHaveBeenCalledTimes(1);
    });

    test("shows the server's error or a fallback and clears it on the next click", async () => {
      const view = await renderButton();
      await report(mutateDiscountAdmin, ({ onError }) =>
        onError({ error: { serverError: "Code is gone." } })
      );
      expect(view.getByRole("alert").textContent).toBe("Code is gone.");

      await report(mutateDiscountAdmin, ({ onError }) =>
        onError({ error: {} })
      );
      expect(view.getByRole("alert").textContent).toBe(
        m.discountsSaveFailed({}, { locale })
      );

      await report(mutateDiscountAdmin, ({ onTransportError }) =>
        onTransportError()
      );
      expect(view.getByRole("alert").textContent).toBe(
        m.discountsSaveFailedRetry({}, { locale })
      );

      fireEvent.click(view.getByRole("button", { name: "Open to everyone" }));
      expect(view.queryByRole("alert")).toBeNull();
    });

    test("shows that it is saving while the mutation runs", async () => {
      isExecuting = true;
      const view = await renderButton();
      const button = view.getByRole("button", {
        name: m.discountsSaving({}, { locale }),
      });
      expect(button.hasAttribute("disabled")).toBe(true);
    });
  });

  describe("mutation forms", () => {
    test("adds a customer to a code and clears the form after it saves", async () => {
      const { AddCodeCustomerForm } = await import("./customer-admin-client");
      const view = await renderInLocale(
        <AddCodeCustomerForm codeId={codeId} />
      );
      const input = elementOf(
        view.getByRole("textbox", {
          name: m.discountsDotyposCustomerIdLabel({}, { locale }),
        }),
        HTMLInputElement
      );
      fireEvent.change(input, { target: { value: ` ${customerId} ` } });
      fireEvent.click(
        view.getByRole("button", {
          name: m.discountsAddCustomer({}, { locale }),
        })
      );
      await waitFor(() => {
        expect(execute).toHaveBeenCalledWith({
          kind: "add-code-customer",
          codeId,
          customerId,
        });
      });

      await report(mutateDiscountAdmin, ({ onSuccess }) =>
        onSuccess({ data: { notice: "Customer added." } })
      );
      expect(view.getByRole("status").textContent).toBe("Customer added.");
      expect(input.value).toBe("");
      expect(refresh).toHaveBeenCalledTimes(1);

      // Submitting the emptied field is refused before any request, and the
      // earlier success no longer describes the form.
      fireEvent.click(
        view.getByRole("button", {
          name: m.discountsAddCustomer({}, { locale }),
        })
      );
      await waitFor(() =>
        expect(input.getAttribute("aria-invalid")).toBe("true")
      );
      expect(execute).toHaveBeenCalledTimes(1);
      expect(view.queryByRole("status")).toBeNull();
    });

    test("adds a customer to a voucher by the trimmed Dotypos id", async () => {
      const { AddVoucherCustomerForm } = await import(
        "./customer-admin-client"
      );
      const voucherId = voucherIdSchema.make(
        "019c91dd-c560-7e55-b9d8-c95065efd55d"
      );
      const view = await renderInLocale(
        <AddVoucherCustomerForm voucherId={voucherId} />
      );
      fireEvent.change(
        view.getByRole("textbox", {
          name: m.discountsDotyposCustomerIdLabel({}, { locale }),
        }),
        { target: { value: ` ${customerId} ` } }
      );
      fireEvent.click(
        view.getByRole("button", {
          name: m.discountsAddCustomer({}, { locale }),
        })
      );
      await waitFor(() => {
        expect(execute).toHaveBeenCalledWith({
          kind: "add-voucher-customer",
          voucherId,
          customerId,
        });
      });
    });

    test("ignores a mutation success without data", async () => {
      const { AddCodeCustomerForm } = await import("./customer-admin-client");
      const view = await renderInLocale(
        <AddCodeCustomerForm codeId={codeId} />
      );
      await report(mutateDiscountAdmin, ({ onSuccess }) => onSuccess({}));
      expect(view.queryByRole("status")).toBeNull();
      expect(refresh).not.toHaveBeenCalled();
    });

    test("reports a form's save failures as alerts", async () => {
      const { AddCodeCustomerForm } = await import("./customer-admin-client");
      const view = await renderInLocale(
        <AddCodeCustomerForm codeId={codeId} />
      );
      await report(mutateDiscountAdmin, ({ onError }) =>
        onError({ error: { serverError: "Customer not found." } })
      );
      expect(view.getByRole("alert").textContent).toBe("Customer not found.");

      await report(mutateDiscountAdmin, ({ onError }) =>
        onError({ error: {} })
      );
      expect(view.getByRole("alert").textContent).toBe(
        m.discountsSaveFailedCheckForm({}, { locale })
      );

      await report(mutateDiscountAdmin, ({ onTransportError }) =>
        onTransportError()
      );
      expect(view.getByRole("alert").textContent).toBe(
        m.discountsSaveFailedRetry({}, { locale })
      );
    });

    test("drops an earlier failure as soon as the form is submitted again", async () => {
      const { CustomerDiscountGroupForm } = await import(
        "./customer-admin-client"
      );
      const view = await renderInLocale(
        <CustomerDiscountGroupForm
          currentGroupId={null}
          customerId={customerId}
          discountGroups={[]}
        />
      );
      await report(mutateDiscountAdmin, ({ onTransportError }) =>
        onTransportError()
      );
      expect(view.getByRole("alert")).toBeDefined();

      fireEvent.click(
        view.getByRole("button", { name: m.discountsSaveGroup({}, { locale }) })
      );
      await waitFor(() => expect(execute).toHaveBeenCalledTimes(1));
      expect(view.queryByRole("alert")).toBeNull();
    });

    test("keeps the saved discount group selected after it saves", async () => {
      const { CustomerDiscountGroupForm } = await import(
        "./customer-admin-client"
      );
      const groups = [
        {
          id: DotyposDiscountGroupIdSchema.make("group-a"),
          name: "Regulars",
          basisPoints: 1000,
        },
        {
          id: DotyposDiscountGroupIdSchema.make("group-b"),
          name: "Friends",
          basisPoints: 2500,
        },
      ] as const;
      const view = await renderInLocale(
        <CustomerDiscountGroupForm
          currentGroupId={null}
          customerId={customerId}
          discountGroups={groups}
        />
      );
      const select = elementOf(
        view.getByRole("combobox", {
          name: m.discountsCustomerDiscountGroupTitle({}, { locale }),
        }),
        HTMLSelectElement
      );
      expect(
        within(select).getByRole("option", {
          name: `Friends (${formatDiscountAdjustment({ kind: "percentage", basisPoints: 2500 }, locale)})`,
        })
      ).toBeDefined();

      fireEvent.change(select, { target: { value: "group-b" } });
      fireEvent.click(
        view.getByRole("button", { name: m.discountsSaveGroup({}, { locale }) })
      );
      await waitFor(() => {
        expect(execute).toHaveBeenCalledWith({
          kind: "set-customer-discount-group",
          customerId,
          discountGroupId: "group-b",
        });
      });

      await report(mutateDiscountAdmin, ({ onSuccess }) =>
        onSuccess({ data: { notice: "Group saved." } })
      );
      expect(select.value).toBe("group-b");
      expect(view.getByRole("status").textContent).toBe("Group saved.");
      expect(refresh).toHaveBeenCalledTimes(1);

      // The message describes the saved group, not one picked afterwards.
      fireEvent.change(select, { target: { value: "group-a" } });
      expect(view.queryByRole("status")).toBeNull();
      expect(select.value).toBe("group-a");
    });
  });
});

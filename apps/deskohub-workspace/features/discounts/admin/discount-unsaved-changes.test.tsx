import {
  afterAll,
  afterEach,
  beforeEach,
  describe,
  expect,
  mock,
  test,
} from "bun:test";
import { m } from "@/features/administration/i18n";
import { RouteLocaleProvider } from "@/shared/i18n/route-locale";
import {
  registerWorkspaceComponentTestEnv,
  unregisterWorkspaceComponentTestEnv,
} from "@/shared/testing/workspace-component-test-env";
import {
  discountCodeIdSchema,
  storedDiscountIdSchema,
} from "../persistence-contracts";

registerWorkspaceComponentTestEnv();

const { act, cleanup, fireEvent, render, waitFor, within } = await import(
  "@testing-library/react"
);

const refresh = mock();
const back = mock();
const replace = mock();
const push = mock();

const nextNavigation = await import("next/navigation");
mock.module("next/navigation", () => ({
  ...nextNavigation,
  useParams: () => ({ locale: "en-US" }),
  useRouter: () => ({ back, refresh, replace, push }),
}));

let actionResponse:
  | {
      readonly data?: { readonly notice: string };
      readonly serverError?: string;
    }
  | undefined = { data: { notice: "Saved" } };

mock.module("./actions", () => ({
  mutateDiscountAdmin: mock(async () => actionResponse),
}));

mock.module("@/features/administration/actions", () => ({
  cancelAdministrationReservation: mock(),
  getAdministrationReservation: mock(),
  mutateReservationAccess: mock(),
  searchAdministrationCustomers: mock(),
}));

mock.module("@/shared/utils/use-workspace-action", () => ({
  useWorkspaceAction: <Input,>(
    _action: (...args: never[]) => unknown,
    options?: {
      readonly onSuccess?: (result: {
        readonly data?: { readonly notice: string };
        readonly input: Input;
      }) => void;
    }
  ) => ({
    execute: (input: Input) => {
      if (actionResponse?.data) {
        options?.onSuccess?.({ data: actionResponse.data, input });
      }
    },
    isExecuting: false,
  }),
}));

const { UnsavedChangesProvider } = await import(
  "@/shared/components/unsaved-changes-guard"
);
const {
  DiscountCodeCreationDialog,
  SaleDiscountCreationDialog,
  VoucherCreationDialog,
} = await import("./creation-dialogs");
const { DiscountCodesAdminTable } = await import("./admin-tables");

const discountId = storedDiscountIdSchema.make(
  "019c91dd-c560-7e55-b9d8-c95065efd51d"
);
const codeId = discountCodeIdSchema.make(
  "019c91dd-c560-7e55-b9d8-c95065efd51e"
);

const sampleDiscounts = [
  {
    id: discountId,
    labels: { "cs-CZ": "Letní sleva", "en-US": "Summer discount" },
    adjustment: { kind: "percentage" as const, percentageBasisPoints: 1000 },
    products: [{ kind: "cowork" as const }],
    codeCount: 1,
  },
];

const sampleCodes = [
  {
    id: codeId,
    discountId,
    code: "SUMMER10",
    enabled: true,
    validFrom: null,
    validUntil: null,
    maxUses: null,
    maxUsesPerCustomer: null,
    serviceDateFrom: null,
    serviceDateUntil: null,
    serviceDates: "Any date",
    audienceSize: 0,
    audienceCustomerIds: [],
    reservedUses: 0,
    redeemedUses: 0,
    remainingUses: null,
  },
];

let confirmResult = false;
let confirmCalls = 0;
const originalConfirm = window.confirm;

const dispatchBeforeUnload = () => {
  const event = new Event("beforeunload", { cancelable: true });
  return !globalThis.dispatchEvent(event);
};

beforeEach(() => {
  confirmResult = false;
  confirmCalls = 0;
  actionResponse = { data: { notice: "Saved" } };
  window.confirm = () => {
    confirmCalls += 1;
    return confirmResult;
  };
});

afterEach(() => {
  cleanup();
  window.confirm = originalConfirm;
});

afterAll(async () => {
  await unregisterWorkspaceComponentTestEnv();
});

describe("discount create and edit unsaved-changes guards", () => {
  test("guards SaleDiscountCreationDialog on Escape, Close, and beforeunload when dirty, and clears after save", async () => {
    const view = render(
      <RouteLocaleProvider locale="en-US">
        <UnsavedChangesProvider>
          <SaleDiscountCreationDialog />
        </UnsavedChangesProvider>
      </RouteLocaleProvider>
    );

    // Opening and closing untouched never prompts.
    fireEvent.click(
      view.getByRole("button", {
        name: m.discountsSaleCreateButton({}, { locale: "en-US" }),
      })
    );
    expect(view.getByRole("dialog")).toBeTruthy();
    expect(dispatchBeforeUnload()).toBe(false);
    fireEvent.keyDown(view.getByRole("dialog"), { key: "Escape" });
    expect(confirmCalls).toBe(0);
    expect(view.queryByRole("dialog")).toBeNull();

    // Editing makes the dialog dirty: beforeunload, Escape, and Close prompt.
    fireEvent.click(
      view.getByRole("button", {
        name: m.discountsSaleCreateButton({}, { locale: "en-US" }),
      })
    );
    const dialog = view.getByRole("dialog");
    fireEvent.change(
      within(dialog).getByLabelText(
        m.discountsLabelEnglish({}, { locale: "en-US" })
      ),
      { target: { value: "Spring discount" } }
    );
    fireEvent.change(
      within(dialog).getByLabelText(
        m.discountsLabelCzech({}, { locale: "en-US" })
      ),
      { target: { value: "Jarní sleva" } }
    );
    const firstProductCheckbox = within(dialog).getAllByRole("checkbox")[0];
    if (!firstProductCheckbox) throw new Error("Missing product checkbox");
    fireEvent.click(firstProductCheckbox);

    await waitFor(() => expect(dispatchBeforeUnload()).toBe(true));

    // Escape dismissed keeps dialog open.
    confirmResult = false;
    fireEvent.keyDown(dialog, { key: "Escape" });
    expect(confirmCalls).toBe(1);
    expect(view.queryByRole("dialog")).not.toBeNull();

    // Close button dismissed keeps dialog open.
    fireEvent.click(within(dialog).getByRole("button", { name: "Close" }));
    expect(confirmCalls).toBe(2);
    expect(view.queryByRole("dialog")).not.toBeNull();

    // Saving clears dirty state so closing and leaving never prompt.
    await act(async () => {
      fireEvent.click(
        within(dialog).getByRole("button", {
          name: m.discountsDiscountCreateSubmit({}, { locale: "en-US" }),
        })
      );
    });
    await waitFor(() => expect(dispatchBeforeUnload()).toBe(false));
    confirmCalls = 0;
    fireEvent.keyDown(view.getByRole("dialog"), { key: "Escape" });
    expect(confirmCalls).toBe(0);
    expect(view.queryByRole("dialog")).toBeNull();
  });

  test("guards DiscountCodeCreationDialog and VoucherCreationDialog when dirty and allows closing after confirm", async () => {
    const view = render(
      <RouteLocaleProvider locale="en-US">
        <UnsavedChangesProvider>
          <DiscountCodeCreationDialog discounts={sampleDiscounts} />
          <VoucherCreationDialog />
        </UnsavedChangesProvider>
      </RouteLocaleProvider>
    );

    // Discount code dialog
    fireEvent.click(
      view.getByRole("button", {
        name: m.discountsCodeCreateButton({}, { locale: "en-US" }),
      })
    );
    const codeDialog = view.getByRole("dialog");
    fireEvent.change(
      within(codeDialog).getByLabelText(
        m.discountsCodeLabel({}, { locale: "en-US" })
      ),
      { target: { value: "SYNTHETIC" } }
    );
    await waitFor(() => expect(dispatchBeforeUnload()).toBe(true));

    confirmResult = false;
    fireEvent.keyDown(codeDialog, { key: "Escape" });
    expect(confirmCalls).toBe(1);
    expect(view.queryByRole("dialog")).not.toBeNull();

    confirmResult = true;
    fireEvent.keyDown(codeDialog, { key: "Escape" });
    expect(confirmCalls).toBe(2);
    expect(view.queryByRole("dialog")).toBeNull();
    await waitFor(() => expect(dispatchBeforeUnload()).toBe(false));

    // Voucher dialog
    confirmCalls = 0;
    fireEvent.click(
      view.getByRole("button", {
        name: m.discountsVoucherCreateButton({}, { locale: "en-US" }),
      })
    );
    const voucherDialog = view.getByRole("dialog");
    fireEvent.change(
      within(voucherDialog).getByLabelText(
        m.discountsCodeLabel({}, { locale: "en-US" })
      ),
      { target: { value: "VOUCHER1" } }
    );
    await waitFor(() => expect(dispatchBeforeUnload()).toBe(true));

    confirmResult = false;
    fireEvent.keyDown(voucherDialog, { key: "Escape" });
    expect(confirmCalls).toBe(1);
    expect(view.queryByRole("dialog")).not.toBeNull();

    confirmResult = true;
    fireEvent.click(
      within(voucherDialog).getByRole("button", { name: "Close" })
    );
    expect(confirmCalls).toBe(2);
    expect(view.queryByRole("dialog")).toBeNull();
  });

  test("VoucherCreationDialog natively resets its form on successful create and guards a half-entered date alone", async () => {
    const view = render(
      <RouteLocaleProvider locale="en-US">
        <UnsavedChangesProvider>
          <VoucherCreationDialog />
        </UnsavedChangesProvider>
      </RouteLocaleProvider>
    );

    fireEvent.click(
      view.getByRole("button", {
        name: m.discountsVoucherCreateButton({}, { locale: "en-US" }),
      })
    );
    const dialog = view.getByRole("dialog");
    const form = dialog.querySelector("form");
    if (!form) throw new Error("Expected voucher form");
    let nativeResets = 0;
    form.addEventListener("reset", () => {
      nativeResets += 1;
    });

    // A half-entered date as the only edit guards Escape and clears on discard.
    const validFromDate = within(dialog).getByLabelText(
      m.discountsValidFromLabel({}, { locale: "en-US" })
    );
    fireEvent.change(validFromDate, { target: { value: "06/10/2099" } });
    fireEvent.blur(validFromDate);
    await waitFor(() => expect(dispatchBeforeUnload()).toBe(true));

    confirmResult = false;
    fireEvent.keyDown(dialog, { key: "Escape" });
    expect(confirmCalls).toBe(1);
    expect(view.queryByRole("dialog")).not.toBeNull();

    // Filling the time and creating resets the form natively so no local draft survives.
    const validFromTime = within(dialog).getByLabelText(
      m.discountsValidFromTimeLabel({}, { locale: "en-US" })
    );
    fireEvent.input(validFromTime, { target: { value: "10:00" } });
    fireEvent.change(
      within(dialog).getByLabelText(
        m.discountsVoucherValueLabel({}, { locale: "en-US" })
      ),
      { target: { value: "500" } }
    );
    fireEvent.change(
      within(dialog).getByLabelText(
        m.discountsCodeLabel({}, { locale: "en-US" })
      ),
      { target: { value: "VOUCH99" } }
    );
    await act(async () => {
      fireEvent.click(
        within(dialog).getByRole("button", {
          name: m.discountsVoucherCreateSubmit({}, { locale: "en-US" }),
        })
      );
    });

    await waitFor(() => expect(nativeResets).toBe(1));
    await waitFor(() => expect(dispatchBeforeUnload()).toBe(false));
    if (
      !(validFromDate instanceof HTMLInputElement) ||
      !(validFromTime instanceof HTMLInputElement)
    ) {
      throw new Error("Expected HTMLInputElement controls for validFrom");
    }
    expect(validFromDate.value).toBe("");
    expect(validFromTime.value).toBe("");
  });

  test("guards expanded discount code editor on beforeunload and collapse when dirty, and clears after saving", async () => {
    const view = render(
      <RouteLocaleProvider locale="en-US">
        <UnsavedChangesProvider>
          <DiscountCodesAdminTable
            codes={sampleCodes}
            discounts={sampleDiscounts}
          />
        </UnsavedChangesProvider>
      </RouteLocaleProvider>
    );

    const editButton = view.getByRole("button", {
      name: m.discountsEditItemLabel({ name: "SUMMER10" }, { locale: "en-US" }),
    });
    fireEvent.click(editButton);

    const codeInput = view.getByLabelText(
      m.discountsCodeLabel({}, { locale: "en-US" })
    );
    fireEvent.change(codeInput, { target: { value: "SUMMER20" } });
    await waitFor(() => expect(dispatchBeforeUnload()).toBe(true));

    // Collapsing while dirty asks and stays open when dismissed.
    confirmResult = false;
    fireEvent.click(editButton);
    expect(confirmCalls).toBe(1);
    expect(
      view.queryByLabelText(m.discountsCodeLabel({}, { locale: "en-US" }))
    ).not.toBeNull();

    // Saving resets dirty state so beforeunload and collapse do not prompt.
    await act(async () => {
      fireEvent.click(
        view.getByRole("button", {
          name: m.discountsCodeSave({}, { locale: "en-US" }),
        })
      );
    });
    await waitFor(() => expect(dispatchBeforeUnload()).toBe(false));
    confirmCalls = 0;
    fireEvent.click(editButton);
    expect(confirmCalls).toBe(0);
    expect(
      view.queryByLabelText(m.discountsCodeLabel({}, { locale: "en-US" }))
    ).toBeNull();
  });
});

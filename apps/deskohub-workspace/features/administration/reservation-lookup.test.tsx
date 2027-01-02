import {
  afterAll,
  afterEach,
  beforeEach,
  describe,
  expect,
  mock,
  test,
} from "bun:test";
import { DotyposCustomerIdSchema } from "@deskohub/dotypos/types";
import { testEmailAddress } from "@deskohub/test-email";
import { RouteLocaleProvider } from "@/shared/i18n/route-locale";
import {
  workspaceActionCallbacks,
  workspaceRouterPush,
  workspaceUseAction,
} from "@/shared/testing/workspace-component-module-mocks";
import {
  registerWorkspaceComponentTestEnv,
  unregisterWorkspaceComponentTestEnv,
} from "@/shared/testing/workspace-component-test-env";

registerWorkspaceComponentTestEnv();
const { act, cleanup, fireEvent, render, waitFor, within } = await import(
  "@testing-library/react"
);

const getAdministrationReservation = mock();
const searchAdministrationCustomers = mock();
mock.module("./actions", () => ({
  getAdministrationReservation,
  searchAdministrationCustomers,
}));

const { ReservationLookup } = await import("./reservation-lookup");
const { reservationListQuery } = await import("./reservation-list-query");
const { renderToString } = await import("react-dom/server");

type SearchData = Awaited<
  ReturnType<typeof import("./actions").searchAdministrationCustomers>
>["data"];

const findReservation = mock();
const searchCustomers = mock();
let search: ReturnType<typeof workspaceActionCallbacks<SearchData>> | undefined;

const submit = async (
  text: string,
  props?: Parameters<typeof ReservationLookup>[0]
) => {
  const view = render(
    <RouteLocaleProvider locale="en-US">
      <ReservationLookup {...props} />
    </RouteLocaleProvider>
  );
  fireEvent.change(view.getByRole("searchbox"), { target: { value: text } });
  await act(async () => {
    fireEvent.click(view.getByRole("button"));
  });
  return view;
};

describe("ReservationLookup", () => {
  beforeEach(() => {
    findReservation.mockReset();
    searchCustomers.mockReset();
    workspaceRouterPush.mockReset();
    workspaceUseAction.mockReset();
    workspaceUseAction.mockImplementation((action, options) => {
      if (action === getAdministrationReservation) {
        return { executeAsync: findReservation, isExecuting: false };
      }
      search = workspaceActionCallbacks(options, searchCustomers);
      return { execute: searchCustomers, isExecuting: false };
    });
  });
  afterEach(cleanup);
  afterAll(unregisterWorkspaceComponentTestEnv);

  test("sends nothing before the page runs, and then keeps what was typed", async () => {
    findReservation.mockResolvedValue({ data: { reservationId: null } });
    const page = (
      <RouteLocaleProvider locale="en-US">
        <ReservationLookup />
      </RouteLocaleProvider>
    );
    const container = document.body.appendChild(document.createElement("div"));
    container.innerHTML = renderToString(page);
    const view = within(container);
    const box = view.getByRole<HTMLInputElement>("searchbox");
    const email = testEmailAddress("early");
    box.value = email;

    // A browser submits the named fields, and Enter only works an enabled button.
    const form = container.querySelector("form");
    if (!form) throw new Error("Expected the search form");
    expect([...new FormData(form).values()]).toEqual([]);
    expect(view.getByRole("button").hasAttribute("disabled")).toBe(true);

    await act(async () => {
      render(page, { container, hydrate: true });
    });
    expect(box.value).toBe(email);
    await act(async () => {
      fireEvent.click(view.getByRole("button"));
    });
    expect(findReservation).toHaveBeenCalledWith({ identifier: email });
  });

  test("opens the reservation an ID names without searching customers", async () => {
    findReservation.mockResolvedValue({
      data: { reservationId: "reservation-456" },
    });
    await submit("  payment-123  ");

    expect(findReservation).toHaveBeenCalledWith({ identifier: "payment-123" });
    expect(workspaceRouterPush).toHaveBeenCalledWith(
      "/en-US/admin/reservations/reservation-456"
    );
    expect(searchCustomers).not.toHaveBeenCalled();
  });

  test("lists the reservations of a customer found by name or email, whose address names only the customer's ID", async () => {
    findReservation.mockResolvedValue({ data: { reservationId: null } });
    const email = testEmailAddress("lookup");
    const view = await submit(email, {
      query: reservationListQuery.parse({ status: "cancelled", page: "3" }),
    });
    await waitFor(() =>
      expect(searchCustomers).toHaveBeenCalledWith({ query: email })
    );

    act(() =>
      search?.onSuccess({
        data: {
          kind: "matched",
          customers: [
            {
              id: DotyposCustomerIdSchema.make("customer-7"),
              displayName: "Synthetic Customer",
              hasName: true,
              lifecycle: "active",
              email,
              phone: null,
            },
          ],
        },
      })
    );

    const href = view.getByRole("link").getAttribute("href");
    expect(href).toStartWith("/en-US/admin/reservations?");
    const { searchParams } = new URL(href ?? "", "https://workspace.invalid");
    expect(searchParams.get("customerId")).toBe("customer-7");
    expect(searchParams.get("status")).toBe("cancelled");
    expect(searchParams.has("page")).toBe(false);
    expect([...searchParams.values()].join()).not.toContain("@");
    expect(workspaceRouterPush).not.toHaveBeenCalled();
  });

  test.each([
    ["a refused lookup", () => Promise.resolve({ serverError: "Refused." })],
    ["an interrupted one", () => Promise.reject(new Error("offline"))],
  ])("stops at %s", async (_label, answer) => {
    findReservation.mockImplementation(answer);
    const view = await submit("Synthetic");

    expect(view.getByRole("alert").textContent).not.toBe("");
    expect(searchCustomers).not.toHaveBeenCalled();
    expect(view.getByRole("button").hasAttribute("disabled")).toBe(false);
  });

  test("says nothing matched for text no customer search accepts", async () => {
    findReservation.mockResolvedValue({ data: { reservationId: null } });
    const view = await submit("missing|id");

    expect(searchCustomers).not.toHaveBeenCalled();
    expect(view.queryByRole("alert")).toBeNull();
    expect(view.queryByRole("list")).toBeNull();
  });
});

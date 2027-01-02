import { afterAll, afterEach, expect, mock, test } from "bun:test";
import { testEmailAddress } from "@deskohub/test-email";
import {
  defaultReservationBillingSelection,
  emptyBusinessBillingSelection,
} from "@deskohub/workspace-domain/features/accounting/reservation-billing-selection.i18n";
import { type ComponentProps, createRef, type ReactNode } from "react";
import { elementOf } from "@/shared/testing/dom-element.test-utils";
import { visitEarly } from "@/shared/testing/early-visitor.test-utils";
import {
  registerWorkspaceComponentTestEnv,
  unregisterWorkspaceComponentTestEnv,
} from "@/shared/testing/workspace-component-test-env";

// Its portal can't render on a server that has a DOM, as this one has.
mock.module("@/shared/components/ui/tooltip", () => ({
  Tooltip: ({ trigger }: { readonly trigger: ReactNode }) => trigger,
}));

registerWorkspaceComponentTestEnv();
const { act, cleanup, fireEvent, waitFor } = await import(
  "@testing-library/react"
);
const { PassPurchaseDetails } = await import("./pass-purchase-details");

afterEach(() => {
  cleanup();
  document.body.replaceChildren();
});
afterAll(unregisterWorkspaceComponentTestEnv);

type DetailsProps = ComponentProps<typeof PassPurchaseDetails>;

const savedAddress = {
  line1: "Original Street 1",
  line2: "Floor 1",
  city: "Praha",
  postalCode: "110 00",
  country: "CZ",
} as const;
const editedAddress = {
  line1: "New Street 2",
  line2: "Floor 2",
  city: "Bratislava",
  postalCode: "811 01",
  country: "SK",
};
const savedBusiness = {
  ...emptyBusinessBillingSelection,
  buyer: {
    kind: "business",
    legalName: "Original Company",
    companyId: "12345678",
    address: savedAddress,
  },
} as const;

const addressFields = (path: string, address: Record<string, string>) =>
  Object.fromEntries(
    Object.entries(address).map(([field, value]) => [`${path}.${field}`, value])
  );

/** Fills in the details before the page is ready and then continues. */
const continueAfterEarly = async (
  props: Partial<DetailsProps>,
  entries: Readonly<Record<string, string>>
) => {
  const onSubmit = mock<DetailsProps["onSubmit"]>(async () => {});
  const draftRef =
    createRef<() => NonNullable<DetailsProps["initialValues"]>>();
  const { container, shown } = await visitEarly(
    <PassPurchaseDetails
      buyer={{
        kind: "linked",
        email: testEmailAddress("buyer"),
        name: "Test Buyer",
      }}
      draftRef={draftRef}
      locale="en-US"
      onChangeSelection={() => {}}
      onSubmit={onSubmit}
      product={{ kind: "unlimited" }}
      signInPath="/en-US/sign-in"
      summary={null}
      {...props}
    />,
    entries
  );
  expect(shown()).toEqual(entries);
  await act(async () => {
    fireEvent.submit(
      elementOf(container.querySelector("form"), HTMLFormElement)
    );
  });
  await waitFor(() => expect(onSubmit).toHaveBeenCalledTimes(1));
  expect(shown()).toEqual(entries);
  return {
    draft: draftRef.current?.(),
    submitted: onSubmit.mock.calls[0]?.[0],
  };
};

test("a resumed gift goes to the recipient shown, whose name stays out of drafts", async () => {
  const holderEmail = testEmailAddress("holder");
  const { draft, submitted } = await continueAfterEarly(
    {
      initialValues: {
        billing: defaultReservationBillingSelection,
        holderEmail: testEmailAddress("earlier-holder"),
      },
    },
    { holderEmail, recipientName: "Test Recipient" }
  );

  expect(submitted).toEqual({
    billing: defaultReservationBillingSelection,
    holderEmail,
    recipientName: "Test Recipient",
  });
  expect(draft).toEqual({
    billing: defaultReservationBillingSelection,
    holderEmail,
  });
});

test("a first purchase sends the buyer's name shown", async () => {
  const { submitted } = await continueAfterEarly(
    {
      buyer: { kind: "profile-required", email: testEmailAddress("buyer") },
    },
    { "buyerProfile.firstName": "Grace", "buyerProfile.lastName": "Hopper" }
  );

  expect(submitted).toMatchObject({
    buyerProfile: { firstName: "Grace", lastName: "Hopper" },
  });
});

test("an invoice carries the personal address shown", async () => {
  const { submitted } = await continueAfterEarly(
    {
      initialValues: {
        billing: {
          purpose: "personal",
          invoice: "requested",
          address: savedAddress,
        },
      },
    },
    addressFields("billing.address", editedAddress)
  );

  expect(submitted).toMatchObject({ billing: { address: editedAddress } });
});

test("an invoice carries the company shown, with optional lines filled in", async () => {
  const { submitted } = await continueAfterEarly(
    { initialValues: { billing: savedBusiness } },
    {
      "billing.buyer.legalName": "New Company",
      "billing.buyer.companyId": "87654321",
      "billing.buyer.vatId": "CZ87654321",
      ...addressFields("billing.buyer.address", editedAddress),
    }
  );

  expect(submitted).toMatchObject({
    billing: {
      buyer: {
        legalName: "New Company",
        companyId: "87654321",
        vatId: "CZ87654321",
        address: editedAddress,
      },
    },
  });
});

test("optional invoice lines emptied early don't block the purchase", async () => {
  const { submitted } = await continueAfterEarly(
    { initialValues: { billing: savedBusiness } },
    {
      "billing.buyer.legalName": "New Company",
      "billing.buyer.companyId": "87654321",
      "billing.buyer.vatId": "",
      ...addressFields("billing.buyer.address", {
        ...editedAddress,
        line2: "",
      }),
    }
  );

  expect(submitted?.billing).toMatchObject({
    buyer: { legalName: "New Company", address: { city: "Bratislava" } },
  });
});

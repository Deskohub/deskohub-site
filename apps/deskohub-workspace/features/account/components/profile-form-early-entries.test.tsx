import { afterAll, afterEach, expect, mock, test } from "bun:test";
import { testEmailAddress } from "@deskohub/test-email";
import type { ReactNode } from "react";
import type * as accountActions from "@/features/account/actions";
import { visitEarly } from "@/shared/testing/early-visitor.test-utils";
import {
  registerWorkspaceComponentTestEnv,
  unregisterWorkspaceComponentTestEnv,
} from "@/shared/testing/workspace-component-test-env";
import { getProfileForm } from "./profile-form.test-utils";

const completeCustomerProfile = mock<
  typeof accountActions.completeCustomerProfile
>(() => Promise.resolve({ data: { status: "completed" } }));
const updateCustomerProfile = mock<typeof accountActions.updateCustomerProfile>(
  () => Promise.resolve({ data: { status: "updated" } })
);
mock.module(
  "@/features/account/actions",
  (): Partial<typeof accountActions> => ({
    acknowledgeSignupReferralNotice: () =>
      Promise.resolve({ data: { status: "acknowledged" } }),
    updateLocalePreference: () =>
      Promise.resolve({ data: { status: "saved" } }),
    completeCustomerProfile,
    lookupAresBusiness: () =>
      Promise.resolve({ data: { status: "not-found", message: "" } }),
    readCustomerProfile: () => Promise.resolve({ serverError: "unused" }),
    updateCustomerProfile,
  })
);
mock.module("@/features/account/analytics-customer-link", () => ({
  refreshAnalyticsDotyposCustomerId: () => undefined,
}));

mock.module("@/features/account/avatar-actions", () => ({
  commitCustomerAvatarUpload: () => undefined,
  prepareCustomerAvatarUpload: () => undefined,
  removeCustomerAvatar: () => undefined,
  uploadCustomerAvatar: () => undefined,
}));

// Its portal can't render on a server that has a DOM, as this one has.
mock.module("@/shared/components/ui/tooltip", () => ({
  Tooltip: ({ trigger }: { readonly trigger: ReactNode }) => trigger,
}));
const navigation = await import("next/navigation");
mock.module("next/navigation", () => ({
  ...navigation,
  useRouter: () => ({ refresh: () => undefined }),
}));

registerWorkspaceComponentTestEnv();
const { act, cleanup, fireEvent } = await import("@testing-library/react");
const { ProfileForm } = await import("./profile-form");

afterEach(() => {
  cleanup();
  document.body.replaceChildren();
  completeCustomerProfile.mockClear();
  updateCustomerProfile.mockClear();
});
afterAll(unregisterWorkspaceComponentTestEnv);

const savedAddress = {
  addressLine1: "Original Street 1",
  addressLine2: "Floor 1",
  city: "Praha",
  zip: "110 00",
  country: "CZ",
  companyId: null,
  companyName: null,
  vatId: null,
};
const savedProfile = {
  firstName: "Ada",
  lastName: "Lovelace",
  phone: "+420601111222",
};
const editedPerson = {
  firstName: "Grace",
  lastName: "Hopper",
  phone: "+420602222333",
};
const editedAddressFields = {
  billingAddressLine1: "New Street 2",
  billingAddressLine2: "Floor 2",
  billingCity: "Bratislava",
  billingCountry: "SK",
  billingZip: "811 01",
};
const editedAddress = {
  addressLine1: "New Street 2",
  addressLine2: "Floor 2",
  city: "Bratislava",
  country: "SK",
  zip: "811 01",
};

const save = async (container: HTMLElement) => {
  await act(async () => {
    fireEvent.submit(getProfileForm({ container }));
  });
};

const common = {
  email: testEmailAddress("ada"),
  locale: "en-US",
  section: "billing",
} as const;

test("saves the personal address shown, changed before the page was ready", async () => {
  const entries = {
    ...editedPerson,
    ...editedAddressFields,
    billingKind: "personal",
  };
  const { container, shown } = await visitEarly(
    <ProfileForm
      {...common}
      mode="edit"
      profile={{
        ...savedProfile,
        billing: { kind: "personal", ...savedAddress },
      }}
    />,
    entries
  );
  expect(shown()).toEqual(entries);
  await save(container);

  expect(updateCustomerProfile.mock.calls[0]?.[0]).toEqual({
    ...editedPerson,
    billing: { kind: "personal", ...editedAddress },
  });
});

test("saves the business details shown, changed before the page was ready", async () => {
  const entries = {
    ...editedPerson,
    ...editedAddressFields,
    billingKind: "business",
    billingCompanyId: "87654321",
    billingCompanyName: "New Company",
    billingVatId: "CZ87654321",
  };
  const { container, shown } = await visitEarly(
    <ProfileForm
      {...common}
      mode="edit"
      profile={{
        ...savedProfile,
        billing: {
          kind: "business",
          ...savedAddress,
          companyId: "12345678",
          companyName: "Original Company",
        },
      }}
    />,
    entries
  );
  expect(shown()).toEqual(entries);
  await save(container);

  expect(updateCustomerProfile.mock.calls[0]?.[0]).toEqual({
    ...editedPerson,
    billing: {
      kind: "business",
      ...editedAddress,
      companyId: "87654321",
      companyName: "New Company",
      vatId: "CZ87654321",
    },
  });
});

test("an optional line emptied before the page was ready is saved empty", async () => {
  const { container } = await visitEarly(
    <ProfileForm
      {...common}
      mode="edit"
      profile={{
        ...savedProfile,
        billing: { kind: "personal", ...savedAddress },
      }}
    />,
    {
      ...editedPerson,
      ...editedAddressFields,
      billingAddressLine2: "",
      billingKind: "personal",
    }
  );
  await save(container);

  expect(updateCustomerProfile.mock.calls[0]?.[0]).toEqual({
    ...editedPerson,
    billing: { kind: "personal", ...editedAddress, addressLine2: undefined },
  });
});

test("the first profile completes with the details shown", async () => {
  const { container } = await visitEarly(
    <ProfileForm
      {...common}
      mode="complete"
      referralsEnabled
      section="profile"
    />,
    { ...editedPerson, referralCode: "FRIEND10", billingKind: "hidden" }
  );
  await save(container);

  expect(completeCustomerProfile.mock.calls[0]?.[0]).toMatchObject({
    ...editedPerson,
    referralCode: "FRIEND10",
  });
});

test("an address kind chosen before the page was ready is saved as shown", async () => {
  const { container, shown } = await visitEarly(
    <ProfileForm
      {...common}
      mode="edit"
      profile={{
        ...savedProfile,
        billing: { kind: "personal", ...savedAddress },
      }}
    />,
    { ...editedPerson, ...editedAddressFields, billingKind: "hidden" }
  );
  expect(shown()).toEqual({ ...editedPerson, billingKind: "hidden" });
  await save(container);

  expect(updateCustomerProfile.mock.calls[0]?.[0]).toEqual({
    ...editedPerson,
    billing: undefined,
  });
});

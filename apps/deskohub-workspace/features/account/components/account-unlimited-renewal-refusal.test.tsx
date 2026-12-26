import { afterAll, afterEach, expect, mock, test } from "bun:test";
import { testEmailAddress } from "@deskohub/test-email";
import { Effect, Layer } from "effect";
import { WorkspaceDatabase } from "@/db/database.service";
import type { AccountUnlimitedPass } from "@/features/account/account-unlimited-passes.server";
import { CustomerAccountSections } from "@/features/account/backend/customer-account-sections";
import {
  type CustomerAccountSession,
  CustomerAuthentication,
} from "@/features/account/backend/customer-authentication.service";
import {
  CustomerAccountAccessError,
  customerAccountIdSchema,
} from "@/features/account/customer-account";
import { m } from "@/features/i18n";
import { orderIdSchema } from "@/features/order";
import { reservationCustomerEmailSchema } from "@/features/reservation/reservation-contact";
import { UnsavedChangesProvider } from "@/shared/components/unsaved-changes-guard";
import { mockWorkspaceActionRequest } from "@/shared/testing/workspace-action-request.test-utils";
import {
  registerWorkspaceComponentTestEnv,
  unregisterWorkspaceComponentTestEnv,
} from "@/shared/testing/workspace-component-test-env";

// The card with its real stop and read actions, down to the session: a mocked
// answer can't show that the read tells an ended session from no passes.
await mockWorkspaceActionRequest();
registerWorkspaceComponentTestEnv();
const { act, cleanup, fireEvent, render, waitFor } = await import(
  "@testing-library/react"
);

const locale = "en-US";
const now = Temporal.Instant.from("2026-11-26T00:00:00Z");
const customer = {
  accountId: customerAccountIdSchema.make("fixture-renewal-owner"),
  email: reservationCustomerEmailSchema.make(testEmailAddress("renewal-owner")),
  deletionRequested: false,
  displayName: null,
  accountCreatedAt: now,
  accountUpdatedAt: now,
} satisfies CustomerAccountSession;

let session: CustomerAccountSession | null;
const originals = {
  authentication: CustomerAuthentication.Default,
  sections: CustomerAccountSections.ForProvidedAuthentication,
  database: WorkspaceDatabase.Default,
};
Object.assign(CustomerAuthentication, {
  Default: Layer.succeed(CustomerAuthentication, {
    currentUser: Effect.sync(() => session),
  }),
});
// The section's recheck, which refuses a pending deletion under the lock.
Object.assign(CustomerAccountSections, {
  ForProvidedAuthentication: Layer.mock(CustomerAccountSections, {
    withActiveAccount: () =>
      Effect.fail(
        new CustomerAccountAccessError({
          reason: "link-required",
          linkReason: "deletion-requested",
        })
      ),
  }),
});
Object.assign(WorkspaceDatabase, {
  Default: Layer.mock(WorkspaceDatabase, {}),
});

const refresh = mock(() => undefined);
const navigation = await import("next/navigation");
mock.module("next/navigation", () => ({
  ...navigation,
  useRouter: () => ({ refresh }),
}));

const renewalActions = {
  ...(await import("@/features/account/unlimited-auto-renewal-actions")),
};
let stopIsLost = false;
mock.module("@/features/account/unlimited-auto-renewal-actions", () => ({
  ...renewalActions,
  cancelAccountUnlimitedAutoRenewal: ((input) =>
    stopIsLost
      ? Promise.reject(new Error("synthetic network loss"))
      : renewalActions.cancelAccountUnlimitedAutoRenewal(
          input
        )) satisfies typeof renewalActions.cancelAccountUnlimitedAutoRenewal,
}));
const { AccountUnlimitedPassCard } = await import("./account-unlimited-pass");

const pass: AccountUnlimitedPass = {
  orderId: orderIdSchema.make(crypto.randomUUID()),
  tier: "Open Space",
  boughtForYou: false,
  period: "10. 11. – 9. 12. 2026",
  endsOn: "9. 12. 2026",
  seating: { kind: "shared" },
  status: "active",
  day: 1,
  totalDays: 30,
  daysLeft: 30,
  accessPath: "/access",
  renewalPath: "/renewal",
  autoRenewal: {
    status: "pending",
    nextRenewalOn: "10. 12. 2026",
    amount: "3 500 CZK",
  },
};

afterEach(cleanup);
afterAll(() => {
  Object.assign(CustomerAuthentication, { Default: originals.authentication });
  Object.assign(CustomerAccountSections, {
    ForProvidedAuthentication: originals.sections,
  });
  Object.assign(WorkspaceDatabase, { Default: originals.database });
  unregisterWorkspaceComponentTestEnv();
});

const signedOut = ["signed out", null, m.accountSessionExpired] as const;
const deletionPending = [
  "awaiting deletion",
  { ...customer, deletionRequested: true },
  m.accountDeletionPendingError,
] as const;

test.each([
  [...signedOut, "a refused", false],
  [...signedOut, "a lost", true],
  [...deletionPending, "a refused", false],
  [...deletionPending, "a lost", true],
] as const)(
  "tells a customer who is %s why renewal couldn't be stopped",
  async (_name, currentSession, reason, _answer, lost) => {
    session = currentSession;
    stopIsLost = lost;
    const view = render(
      <UnsavedChangesProvider>
        <AccountUnlimitedPassCard locale={locale} pass={pass} />
      </UnsavedChangesProvider>
    );
    const press = (name: string) =>
      act(async () => {
        fireEvent.click(view.getByRole("button", { name }));
      });
    await press(m.accountUnlimitedAutoRenewalCancel({}, { locale }));
    await press(m.accountUnlimitedAutoRenewalConfirm({}, { locale }));

    const alert = view.getByRole("alert");
    await waitFor(() => expect(alert.textContent).not.toBe(""));
    // The reason shows once, though both the stop and the read give it.
    expect(alert.textContent?.split(reason({}, { locale }))).toHaveLength(2);
    expect(alert.querySelector("a")?.href).toStartWith("mailto:");
    expect(refresh).not.toHaveBeenCalled();
  }
);

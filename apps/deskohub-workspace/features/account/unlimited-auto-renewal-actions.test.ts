import { afterAll, beforeEach, expect, mock, test } from "bun:test";
import { testEmailAddress } from "@deskohub/test-email";
import type {
  AccountUnlimitedPassHolding,
  AccountUnlimitedPassHoldings,
} from "@deskohub/workspace-backend/features/passes/backend/account-pass-holdings";
import { Effect, Layer } from "effect";
import { WorkspaceDatabase } from "@/db/database.service";
import { CustomerAccountSections } from "@/features/account/backend/customer-account-sections";
import {
  type CustomerAccountSession,
  CustomerAuthentication,
} from "@/features/account/backend/customer-authentication.service";
import { requireVerifiedSession } from "@/features/account/backend/verified-customer-session";
import {
  type CustomerAccountId,
  customerAccountIdSchema,
} from "@/features/account/customer-account";
import { m } from "@/features/i18n";
import { type OrderId, orderIdSchema } from "@/features/order";
import { CoworkPassesReleaseGate } from "@/features/passes/backend/cowork-passes-release-gate";
import { CoworkUnlimitedAutoRenewalReleaseGate } from "@/features/passes/backend/cowork-unlimited-auto-renewal-release-gate";
import { reservationCustomerEmailSchema } from "@/features/reservation/reservation-contact";
import { currencyCZK } from "@/shared/money/currencies";
import { mockWorkspaceActionRequest } from "@/shared/testing/workspace-action-request.test-utils";
import { plainDateStringSchema } from "@/shared/utils/temporal";

await mockWorkspaceActionRequest();

let previewEnabled = true;
let passesReleased = true;
mock.module(
  "@/features/passes/backend/cowork-unlimited-auto-renewal-release-gate",
  () => ({
    CoworkUnlimitedAutoRenewalReleaseGate,
    CoworkUnlimitedAutoRenewalReleaseGateForRun:
      CoworkUnlimitedAutoRenewalReleaseGate.fromEvaluation(
        Effect.sync(() => previewEnabled)
      ),
  })
);
mock.module(
  "@/features/passes/backend/cowork-passes-release-gate.server",
  () => ({
    CoworkPassesReleaseGateRequest: CoworkPassesReleaseGate.fromEvaluation(
      Effect.sync(() => passesReleased)
    ),
  })
);

const accountId = customerAccountIdSchema.make("fixture-renewal-owner");
const orderId = orderIdSchema.make(crypto.randomUUID());
const now = Temporal.Instant.from("2026-11-26T00:00:00Z");
const customer = {
  accountId,
  email: reservationCustomerEmailSchema.make(testEmailAddress("renewal-owner")),
  deletionRequested: false,
  displayName: null,
  accountCreatedAt: now,
  accountUpdatedAt: now,
} satisfies CustomerAccountSession;

let session: CustomerAccountSession | null;
const authentication = CustomerAuthentication.Default;
const sections = CustomerAccountSections.ForProvidedAuthentication;
const database = WorkspaceDatabase.Default;
Object.assign(CustomerAuthentication, {
  Default: Layer.succeed(CustomerAuthentication, {
    currentUser: Effect.sync(() => session),
  }),
});
Object.assign(CustomerAccountSections, {
  ForProvidedAuthentication: Layer.mock(CustomerAccountSections, {}),
});
Object.assign(WorkspaceDatabase, {
  Default: Layer.mock(WorkspaceDatabase, {}),
});

const cancel = mock((_accountId: CustomerAccountId, _orderId: OrderId) =>
  Effect.succeed("cancelled" as const)
);
const renewalManagement = await import(
  "@deskohub/workspace-backend/features/passes/backend/unlimited-auto-renewal-management"
);
// The real session read decides who cancels; only the ledger write is stubbed.
mock.module(
  "@deskohub/workspace-backend/features/passes/backend/unlimited-auto-renewal-management",
  () => ({
    ...renewalManagement,
    cancelUnlimitedAutoRenewal: cancel,
    cancelSessionUnlimitedAutoRenewal: (submitted: OrderId) =>
      Effect.flatMap(requireVerifiedSession, (user) =>
        cancel(user.accountId, submitted)
      ),
  })
);

const passHoldings = await import(
  "@deskohub/workspace-backend/features/passes/backend/account-pass-holdings"
);
let holdings: AccountUnlimitedPassHoldings;
mock.module(
  "@deskohub/workspace-backend/features/passes/backend/account-pass-holdings",
  () => ({
    ...passHoldings,
    readAccountUnlimitedPassHoldings: () => Effect.sync(() => holdings),
  })
);

const { cancelAccountUnlimitedAutoRenewal, readAccountUnlimitedAutoRenewal } =
  await import("./unlimited-auto-renewal-actions");

const holding = (
  autoRenewal: AccountUnlimitedPassHolding["autoRenewal"]
): AccountUnlimitedPassHolding => ({
  orderId,
  tier: "open-space",
  boughtForYou: false,
  firstDay: plainDateStringSchema.make("2026-11-20"),
  lastDay: plainDateStringSchema.make("2026-12-19"),
  seating: { kind: "shared" },
  status: "upcoming",
  ...(autoRenewal && { autoRenewal }),
});

beforeEach(() => {
  previewEnabled = true;
  passesReleased = true;
  session = customer;
  cancel.mockClear();
});

afterAll(() => {
  Object.assign(CustomerAuthentication, { Default: authentication });
  Object.assign(CustomerAccountSections, {
    ForProvidedAuthentication: sections,
  });
  Object.assign(WorkspaceDatabase, { Default: database });
});

test("uses the authoritative customer's account ID to cancel the submitted order", async () => {
  expect(await cancelAccountUnlimitedAutoRenewal({ orderId })).toEqual({
    data: { status: "cancelled" },
  });
  expect(cancel).toHaveBeenCalledWith(accountId, orderId);
});

test("refuses cancellation without a verified session", async () => {
  session = null;
  expect(await cancelAccountUnlimitedAutoRenewal({ orderId })).toEqual({
    serverError: m.accountSessionExpired({}, { locale: "en-US" }),
  });
  expect(cancel).not.toHaveBeenCalled();
});

test("allows cancellation after either enrollment gate closes", async () => {
  previewEnabled = false;
  expect(await cancelAccountUnlimitedAutoRenewal({ orderId })).toEqual({
    data: { status: "cancelled" },
  });

  previewEnabled = true;
  passesReleased = false;
  expect(await cancelAccountUnlimitedAutoRenewal({ orderId })).toEqual({
    data: { status: "cancelled" },
  });
  expect(cancel.mock.calls).toEqual([
    [accountId, orderId],
    [accountId, orderId],
  ]);
});

test("rejects an account ID supplied with an otherwise valid order", async () => {
  const input = { orderId, accountId: "fixture-other-account" };
  expect(
    (await cancelAccountUnlimitedAutoRenewal(input)).validationErrors
  ).toBeDefined();
  expect(cancel).not.toHaveBeenCalled();
});

test.each([
  ["without a session", null, m.accountSessionExpired],
  [
    "while the account awaits deletion",
    { ...customer, deletionRequested: true },
    m.accountDeletionPendingError,
  ],
] as const)("refuses to read a renewal %s", async (_name, current, reason) => {
  session = current;
  // What the holdings read lists for either customer.
  holdings = [];
  expect(await readAccountUnlimitedAutoRenewal({ orderId })).toEqual({
    serverError: reason({}, { locale: "en-US" }),
  });
});

test("reads the submitted order's renewal without cancelling it", async () => {
  const read = async (held: AccountUnlimitedPassHoldings) => {
    holdings = held;
    return (await readAccountUnlimitedAutoRenewal({ orderId })).data;
  };

  expect(
    await read([holding({ status: "cancelled", reason: "replaced" })])
  ).toEqual({ status: "cancelled", reason: "replaced" });
  expect(
    await read([
      holding({
        status: "pending",
        nextRenewalOn: plainDateStringSchema.make("2026-12-20"),
        amount: currencyCZK(3500),
      }),
    ])
  ).toEqual({ status: "pending" });
  // What isn't listed isn't known to be stopped.
  const other = {
    ...holding({ status: "cancelled" }),
    orderId: orderIdSchema.make(crypto.randomUUID()),
  };
  expect(await read([holding(undefined), other])).toEqual({
    status: "unavailable",
  });
  expect(await read([])).toEqual({ status: "unavailable" });
  expect(await read("unavailable")).toEqual({ status: "unavailable" });
  expect(cancel).not.toHaveBeenCalled();
});

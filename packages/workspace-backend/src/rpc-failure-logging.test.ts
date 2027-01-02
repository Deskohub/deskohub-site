import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { generateKeyPairSync } from "node:crypto";
import { testEmailAddress } from "@deskohub/test-email";
import { customerAccountIdSchema } from "@deskohub/workspace-domain/features/account/customer-account";
import { orderIdSchema } from "@deskohub/workspace-domain/features/order/order";
import { carryEarlierBookingRelease } from "@deskohub/workspace-domain/features/reservation/earlier-booking-release";
import { workspaceReservationIdSchema } from "@deskohub/workspace-domain/features/reservation/persistence-contracts";
import {
  AccountDataExportRpcs,
  AccountRpcs,
  AvatarRpcs,
  CheckoutRpcs,
  CustomerInvoicesRpcs,
  LegalRpcs,
  layerCallerContextClient,
  PassesCheckoutRpcs,
  PassesRpcs,
  ReferralsRpcs,
  ReservationAccessRpcs,
  ReservationAvailabilityRpcs,
  ReservationInviteeRpcs,
  ReservationInvoiceRpcs,
  ReservationPricingRpcs,
  WithdrawalRpcs,
} from "@deskohub/workspace-rpc";
import { MobileRpcs } from "@deskohub/workspace-rpc/mobile";
import { WebMcpRpcs } from "@deskohub/workspace-rpc/web-mcp";
import { ConfigProvider, Effect, Layer, Option } from "effect";
import { RpcTest } from "effect/rpc";
import { WorkspaceDatabaseAdvisoryLock } from "./db/postgres-advisory-lock";
import { makeRecordingWorkspaceDatabase } from "./db/recording-database.test-utils";
import { AccountDataExportRpcHandlers } from "./features/account/account-data-export-rpc-handlers";
import { AccountRpcHandlers } from "./features/account/account-rpc-handlers";
import { AccountDeletionAuthority } from "./features/account/auth/delete-account-endpoint";
import {
  RequireCustomerLive,
  WorkspaceSessionAuthority,
} from "./features/account/auth/rpc-session";
import { AvatarRpcHandlers } from "./features/account/avatar-rpc-handlers";
import { CustomerInvoicesRpcHandlers } from "./features/account/customer-invoices-rpc-handlers";
import { ReservationInvoiceRpcHandlers } from "./features/accounting/reservation-invoice-rpc-handlers";
import { WebMcpRpcHandlers } from "./features/agent-tools/web-mcp-rpc-handlers";
import { AdvertisedPriceMismatchError } from "./features/checkout/backend/checkout/advertised-price-mismatch";
import { CheckoutRpcHandlers } from "./features/checkout/checkout-rpc-handlers";
import { releasedWhile } from "./features/feature-flags/backend/fixed-release-switches.test-utils";
import { LegalRpcHandlers } from "./features/legal/legal-rpc-handlers";
import { MobileRpcHandlers } from "./features/mobile/mobile-rpc-handlers";
import { PassesCheckoutRpcHandlers } from "./features/passes/passes-checkout-rpc-handlers";
import { PassesRpcHandlers } from "./features/passes/passes-rpc-handlers";
import { ReferralRpcHandlers } from "./features/referrals/referral-rpc-handlers";
import { ReservationAccessRpcHandlers } from "./features/reservation/access-rpc-handlers";
import { ReservationAvailabilityRpcHandlers } from "./features/reservation/availability-rpc-handlers";
import { CheckoutAttemptBookedError } from "./features/reservation/backend/own-bookings";
import {
  getReservationAccessCookieName,
  sealReservationAccessCookie,
} from "./features/reservation/backend/reservation-access-cookie";
import { ReservationBooking } from "./features/reservation/backend/reservation-booking.service";
import { WorkspaceTableUnavailableError } from "./features/reservation/backend/workspace-availability.service";
import { ReservationPricingRpcHandlers } from "./features/reservation/pricing-rpc-handlers";
import { ReservationInviteeRpcHandlers } from "./features/reservation-invitees/invitee-rpc-handlers";
import { ReviewAccounts } from "./features/review-accounts/backend/review-accounts.repository";
import { WithdrawalRpcHandlers } from "./features/withdrawal/withdrawal-rpc-handlers";
import {
  capturedCloudLog,
  databaseFailure,
  databaseFailureCauses,
  expectNothingPersonal,
  personal,
} from "./shared/testing/cloud-log-fixtures";
import { CallerContextLive } from "./workspace-rpc-handlers";

const orderId = orderIdSchema.make("72823c14-d2de-4a19-94ec-8b70ad590242");
const reservationId = workspaceReservationIdSchema.make(orderId);
const accountId = customerAccountIdSchema.make("synthetic-account");
const documentHash = "a".repeat(64);
const documents = {
  termsAndConditions: { path: "/terms", hash: documentHash },
  operatingRules: { path: "/rules", hash: documentHash },
};
const mockPayment = {
  paymentId: "mock-72823c14-d2de-4a19-94ec-8b70ad590242",
  token: "b".repeat(64),
};
const notification = {
  eventId: "synthetic-event",
  securityToken: "synthetic-token",
  operation: {
    orderId: "synthetic-provider-order",
    operationId: "synthetic-operation",
    operationType: "CAPTURE",
    operationResult: "EXECUTED",
    operationAmount: "35000",
    operationCurrency: "CZK",
  },
};

const makeClient = () =>
  RpcTest.makeClient(
    AccountRpcs.merge(
      AccountDataExportRpcs,
      AvatarRpcs,
      CheckoutRpcs,
      CustomerInvoicesRpcs,
      LegalRpcs,
      MobileRpcs,
      PassesCheckoutRpcs,
      PassesRpcs,
      ReferralsRpcs,
      ReservationAccessRpcs,
      ReservationAvailabilityRpcs,
      ReservationInviteeRpcs,
      ReservationInvoiceRpcs,
      ReservationPricingRpcs,
      WebMcpRpcs,
      WithdrawalRpcs
    ),
    { flatten: true }
  );
type Client = Effect.Success<ReturnType<typeof makeClient>>;

const handlers = Layer.mergeAll(
  AccountRpcHandlers,
  AccountDataExportRpcHandlers,
  AvatarRpcHandlers,
  CheckoutRpcHandlers,
  CustomerInvoicesRpcHandlers,
  LegalRpcHandlers,
  MobileRpcHandlers,
  PassesCheckoutRpcHandlers,
  PassesRpcHandlers,
  ReferralRpcHandlers,
  ReservationAccessRpcHandlers,
  ReservationAvailabilityRpcHandlers,
  ReservationInviteeRpcHandlers,
  ReservationInvoiceRpcHandlers,
  ReservationPricingRpcHandlers,
  WebMcpRpcHandlers,
  WithdrawalRpcHandlers
);

const { privateKey: calendarKey } = generateKeyPairSync("rsa", {
  modulusLength: 2048,
  privateKeyEncoding: { type: "pkcs8", format: "pem" },
  publicKeyEncoding: { type: "spki", format: "pem" },
});

// Complete, so that a call fails on the database and not on a setting.
const settings = {
  ACCOUNTING_DOCUMENT_SNAPSHOT_ACTIVE_KEY_ID: "test",
  ACCOUNTING_DOCUMENT_SNAPSHOT_KEY_test: "k".repeat(64),
  CHECKOUT_PAY_STATE_KEYS: `test:${Buffer.alloc(32, 1).toString("base64url")}`,
  CLOUDINARY_API_KEY: "synthetic-key",
  CLOUDINARY_API_SECRET: "synthetic-secret",
  DOTYPOS_API_TIMEOUT: "1000",
  DOTYPOS_API_URL: "https://dotypos.invalid",
  DOTYPOS_BRANCH_ID: "1",
  DOTYPOS_CLIENT_ID: "synthetic-client",
  DOTYPOS_CLIENT_SECRET: "synthetic-secret",
  DOTYPOS_CLOUD_ID: "1",
  DOTYPOS_EMPLOYEE_ID: "1",
  DOTYPOS_REFRESH_TOKEN: "synthetic-refresh",
  EMAIL_API_KEY: "synthetic-key",
  FIO_RECEIVING_ACCOUNTS: JSON.stringify([
    {
      accountNumber: "2303459272",
      bankCode: "2010",
      readToken: "synthetic-token",
    },
  ]),
  GOOGLE_CALENDAR_PRIVATE_KEY: calendarKey,
  GOOGLE_CALENDAR_SALES_ID: "sales",
  GOOGLE_CALENDAR_SERVICE_ACCOUNT_EMAIL: testEmailAddress("calendar"),
  GOOGLE_CALENDAR_WORKSPACE_LIMITATIONS_ID: "limitations",
  IGLOOHOME_ALGOPIN_TARGET_DEVICE_ID: "synthetic-device",
  IGLOOHOME_API_TIMEOUT: "1000",
  IGLOOHOME_API_URL: "https://igloohome.invalid",
  IGLOOHOME_AUTH_URL: "https://igloohome.invalid",
  IGLOOHOME_CLIENT_ID: "synthetic-client",
  IGLOOHOME_CLIENT_SECRET: "synthetic-secret",
  NEXI_API_KEY: "synthetic-key",
  NEXI_API_ORIGIN: "https://nexi.invalid",
  NEXT_PUBLIC_CLOUDINARY_CLOUD_NAME: "synthetic",
  RESERVATION_ACCESS_TOKEN_SECRET: "s".repeat(64),
  WORKSPACE_DEPLOYMENT_STAGE: "preview",
  WORKSPACE_PUBLIC_ORIGIN: "https://workspace.invalid",
  WORKSPACE_WEBHOOKS_ORIGIN: "https://webhooks.invalid",
  WORKSPACE_RESERVATION_HOLD_CLEANUP_TASKS_QUEUE_ID: "synthetic",
  WORKSPACE_TASKS_AUDIENCE: "https://tasks.invalid",
  WORKSPACE_TASKS_INVOKER_EMAIL: testEmailAddress("invoker"),
  WORKSPACE_TASKS_LOCATION: "synthetic",
  WORKSPACE_TASKS_PROJECT_ID: "synthetic",
};
const configuredWith = (overrides: Partial<typeof settings> = {}) =>
  ConfigProvider.layer(
    ConfigProvider.fromEnvRecord({ ...settings, ...overrides })
  );

const accessCookie = Effect.gen(function* () {
  const issuedAt = Date.now();
  return yield* sealReservationAccessCookie({
    orderId: reservationId,
    capability: {
      orderId: reservationId,
      locale: "cs-CZ",
      issuedAtEpochMilliseconds: issuedAt,
      expiresAtEpochMilliseconds: issuedAt + 60_000,
    },
  });
}).pipe(Effect.provide(configuredWith()));

/**
 * Calls the real handlers for a signed-in customer. The first
 * `answeredQueries` queries find no row, and every later one fails.
 */
type Call = (
  client: Client
) => Effect.Effect<unknown, { readonly _tag: string }>;

const run = async (
  use: Call,
  answeredQueries = 0,
  configuration = configuredWith()
) => {
  const { lines, layer: log } = capturedCloudLog();
  let queries = 0;
  const failLaterQueries = () =>
    database.failNextQueriesWith(databaseFailure(), Number.POSITIVE_INFINITY);
  const database = await makeRecordingWorkspaceDatabase(() => {
    queries += 1;
    if (queries === answeredQueries) failLaterQueries();
    return [];
  });
  if (answeredQueries === 0) failLaterQueries();
  const orderAccess = await Effect.runPromise(accessCookie);
  const result = await makeClient().pipe(
    Effect.flatMap(use),
    Effect.scoped,
    Effect.provide(
      Layer.mergeAll(
        handlers,
        CallerContextLive,
        RequireCustomerLive,
        layerCallerContextClient({
          correlationId: crypto.randomUUID(),
          locale: "cs-CZ",
          clientAddress: Option.none(),
          userAgent: Option.none(),
          cookie: `__Secure-better-auth.session_token=synthetic-session; ${getReservationAccessCookieName(orderId)}=${orderAccess}`,
        })
      ).pipe(
        Layer.provide(
          Layer.mergeAll(
            database.layer,
            Layer.succeed(
              WorkspaceDatabaseAdvisoryLock,
              WorkspaceDatabaseAdvisoryLock.make({
                client: database.db.$client,
                maxConnections: 2,
              })
            ),
            Layer.mock(ReviewAccounts)({
              isReviewAccount: () => Effect.succeed(false),
            }),
            Layer.succeed(WorkspaceSessionAuthority, {
              getSession: async () => ({
                user: {
                  id: accountId,
                  email: testEmailAddress("failure-logging"),
                  emailVerified: true,
                  name: "Synthetic customer",
                  createdAt: new Date(0),
                  updatedAt: new Date(0),
                  deletionRequestedAt: null,
                },
              }),
            }),
            Layer.succeed(AccountDeletionAuthority, {
              deleteUser: async () => {
                throw databaseFailure();
              },
            }),
            releasedWhile(() => true)
          )
        ),
        Layer.provideMerge(Layer.merge(log, configuration))
      )
    ),
    Effect.result,
    Effect.runPromise
  );
  return { result, lines, orderAccess };
};

// Nothing outside the process answers: a call must fail on the database.
const realFetch = globalThis.fetch;
beforeAll(() => {
  globalThis.fetch = Object.assign(
    async () => {
      throw new TypeError("The test must not reach a provider");
    },
    { preconnect: realFetch.preconnect }
  );
});
afterAll(() => {
  globalThis.fetch = realFetch;
});

/**
 * One line has the original error, below the errors that wrap it. A page that
 * degrades logs its own line for the review marker, another failed query.
 */
const expectDatabaseFailureLogged = (rpc: string, lines: readonly string[]) => {
  const failures = lines.filter(
    (line) =>
      line.includes('"23505"') &&
      !line.includes("account_review_marker_unavailable")
  );
  expect(failures).toHaveLength(1);
  expect(failures[0]).toContain(`"rpcMethod":"${rpc}"`);
  expect(failures[0]).toContain('"EffectDrizzleQueryError"');
  expect(lines.filter((line) => line.includes('"ERROR"')).length).toBeLessThan(
    2
  );
  expectNothingPersonal(lines);
};

const profile = { firstName: "Alex", lastName: "Example" };
const release = {
  orderId,
  documents,
  method: "card",
  provider: "nexi",
} as const;

const passTerms = (["cs-CZ", "en-US"] as const).map((locale) => ({
  locale,
  ...documents,
}));
const passOrder = {
  orderId,
  terms: passTerms,
  locale: "cs-CZ",
  buyerEmail: testEmailAddress("failure-logging"),
} as const;
const unpaidPass = {
  orderId,
  terms: passTerms,
  productKind: "entry-pack",
  displayedPriceFingerprint: documentHash,
} as const;

const refused: readonly (readonly [string, string, Call])[] = [
  [
    "Account.updateProfile",
    "AccountAccessRefused",
    (client) => client("Account.updateProfile", { phoneRegion: "CZ", profile }),
  ],
  [
    "Account.completeProfile",
    "AccountAccessRefused",
    (client) =>
      client("Account.completeProfile", {
        phoneRegion: "CZ",
        profile: { ...profile, phone: "+420777777777" },
      }),
  ],
  [
    "Account.updateLocalePreference",
    "AccountAccessRefused",
    (client) => client("Account.updateLocalePreference", { locale: "en-US" }),
  ],
  [
    "Account.customerLink",
    "AccountAccessRefused",
    (client) => client("Account.customerLink", undefined),
  ],
  [
    "AccountDataExport.availability",
    "AccountDataExportLoadFailed",
    (client) => client("AccountDataExport.availability", undefined),
  ],
  [
    "AccountDataExport.snapshot",
    "AccountDataExportLoadFailed",
    (client) => client("AccountDataExport.snapshot", undefined),
  ],
  [
    "Avatar.prepareUpload",
    "AccountAccessRefused",
    (client) => client("Avatar.prepareUpload", {}),
  ],
  [
    "Avatar.remove",
    "AccountAccessRefused",
    (client) => client("Avatar.remove", {}),
  ],
  [
    "Checkout.authorizeMockPayment",
    "MockPaymentUnavailable",
    (client) => client("Checkout.authorizeMockPayment", mockPayment),
  ],
  [
    "Checkout.decideMockPayment",
    "MockPaymentUnavailable",
    (client) =>
      client("Checkout.decideMockPayment", {
        ...mockPayment,
        decision: "approved",
      }),
  ],
  [
    "Checkout.preparePaymentRetry",
    "PayStateRejected",
    (client) => client("Checkout.preparePaymentRetry", { orderId }),
  ],
  [
    "Checkout.processNexiWebhook",
    "NexiWebhookRefused",
    (client) => client("Checkout.processNexiWebhook", { notification }),
  ],
  [
    "Checkout.reopenPaymentPage",
    "PayStateRejected",
    (client) => client("Checkout.reopenPaymentPage", { orderId }),
  ],
  [
    "CustomerInvoices.list",
    "CustomerInvoicesLoadFailed",
    (client) => client("CustomerInvoices.list", undefined),
  ],
  [
    "CustomerInvoices.invoice",
    "CustomerInvoicesLoadFailed",
    (client) => client("CustomerInvoices.invoice", { invoiceId: "synthetic" }),
  ],
  [
    "CustomerInvoices.correctiveDocument",
    "CustomerInvoicesLoadFailed",
    (client) =>
      client("CustomerInvoices.correctiveDocument", { invoiceId: "synthetic" }),
  ],
  [
    "Legal.saveMarketingPreferences",
    "LegalUnavailable",
    (client) =>
      client("Legal.saveMarketingPreferences", {
        management: {},
        source: "account",
        context: "synthetic",
        granted: true,
        locale: "cs-CZ",
        documentHash,
      }),
  ],
  [
    "Legal.analyticsPreference",
    "LegalUnavailable",
    (client) => client("Legal.analyticsPreference", {}),
  ],
  [
    "Legal.saveAnalyticsPreference",
    "LegalUnavailable",
    (client) =>
      client("Legal.saveAnalyticsPreference", {
        granted: true,
        locale: "cs-CZ",
        documentHash,
      }),
  ],
  [
    "Legal.resolveSilentAnalyticsGrant",
    "LegalUnavailable",
    (client) =>
      client("Legal.resolveSilentAnalyticsGrant", {
        deviceHoldsConsentCookie: false,
        privacyNoticeVersions: { "cs-CZ": documentHash },
      }),
  ],
  [
    "Mobile.manifest",
    "MobileUpdateRejected",
    (client) =>
      client("Mobile.manifest", {
        headers: { accept: "multipart/mixed", "expo-protocol-version": "1" },
        platform: "android",
        runtimeVersion: "1.0.0",
      }),
  ],
  [
    "Passes.accountUnlimitedPasses",
    "PassesUnavailable",
    (client) => client("Passes.accountUnlimitedPasses", {}),
  ],
  [
    "Passes.cancelUnlimitedAutoRenewal",
    "AccountAccessRefused",
    (client) => client("Passes.cancelUnlimitedAutoRenewal", { orderId }),
  ],
  [
    "PassesCheckout.pay",
    "PassCheckoutRefused",
    (client) =>
      client("PassesCheckout.pay", {
        ...unpaidPass,
        provider: "nexi",
        accepted: true,
        acceptedDocuments: [],
      }),
  ],
  [
    "PassesCheckout.refreshPurchaseStatus",
    "PassCheckoutRefused",
    (client) =>
      client("PassesCheckout.refreshPurchaseStatus", {
        orderId,
        viewer: "buyer",
        provider: "nexi",
      }),
  ],
  [
    "Referrals.accountSummary",
    "ReferralsUnavailable",
    (client) =>
      client("Referrals.accountSummary", { accountId, dotyposCustomerId: "1" }),
  ],
  [
    "Referrals.acknowledgeSignupNotice",
    "ReferralNoticeAccessRefused",
    (client) => client("Referrals.acknowledgeSignupNotice", {}),
  ],
  [
    "ReservationAccess.state",
    "ReservationAccessUnavailable",
    (client) => client("ReservationAccess.state", { orderId }),
  ],
  [
    "ReservationAccess.unlimitedState",
    "ReservationAccessUnavailable",
    (client) => client("ReservationAccess.unlimitedState", { orderId }),
  ],
  [
    "ReservationInvoice.state",
    "ReservationInvoiceUnavailable",
    (client) => client("ReservationInvoice.state", { orderId }),
  ],
  [
    "ReservationInvoice.manage",
    "ReservationInvoiceUnavailable",
    (client) =>
      client("ReservationInvoice.manage", { operation: "resend", orderId }),
  ],
  [
    "Withdrawals.quote",
    "AccountAccessRefused",
    (client) =>
      client("Withdrawals.quote", {
        contract: { kind: "reservation", id: orderId },
      }),
  ],
];

describe("a call refused because every query fails", () => {
  for (const [rpc, answer, use] of refused) {
    test(rpc, async () => {
      const { result, lines } = await run(use);
      expect(result).toMatchObject({
        _tag: "Failure",
        failure: { _tag: answer },
      });
      expectDatabaseFailureLogged(rpc, lines);
    });
  }
});

const answered: readonly (readonly [string, unknown, Call])[] = [
  [
    "Account.deleteAccount",
    { result: { deletion: { status: "failed" } } },
    (client) => client("Account.deleteAccount", undefined),
  ],
  [
    "Checkout.continueReservationPayment",
    { result: { checkout: { status: "unavailable" } } },
    (client) =>
      client("Checkout.continueReservationPayment", {
        ...release,
        method: "qr",
      }),
  ],
  [
    "Checkout.paymentReturnDestination",
    {},
    (client) => client("Checkout.paymentReturnDestination", { orderId }),
  ],
  [
    "Legal.marketingPreferences",
    { result: { status: "unavailable" } },
    (client) => client("Legal.marketingPreferences", { management: {} }),
  ],
  [
    "Passes.accountEntryPacks",
    { result: "unavailable" },
    (client) => client("Passes.accountEntryPacks", {}),
  ],
  [
    "Passes.resendEntryPackInvitation",
    "unavailable",
    (client) => client("Passes.resendEntryPackInvitation", { orderId }),
  ],
  [
    "PassesCheckout.beginEntryPack",
    { result: { checkout: { status: "signed_out" } } },
    (client) =>
      client("PassesCheckout.beginEntryPack", {
        ...passOrder,
        product: { kind: "entry-pack", tier: "open-space", size: 5 },
      }),
  ],
  [
    "PassesCheckout.beginUnlimited",
    { result: { checkout: { status: "signed_out" } } },
    (client) =>
      client("PassesCheckout.beginUnlimited", {
        ...passOrder,
        selection: {
          startDate: "2099-07-01",
          tier: "open-space",
          coffee: false,
        },
      }),
  ],
  [
    "PassesCheckout.reprice",
    { result: { checkout: { status: "signed_out" } } },
    (client) => client("PassesCheckout.reprice", unpaidPass),
  ],
  [
    "WebMcp.prepareQuote",
    { _tag: "Refused", error: { code: "service_unavailable" } },
    (client) => client("WebMcp.prepareQuote", { input: {} }),
  ],
];

describe("a call that answers an ordinary value although every query fails", () => {
  for (const [rpc, answer, use] of answered) {
    test(rpc, async () => {
      const { result, lines } = await run(use);
      expect(result).toMatchObject({ _tag: "Success", success: answer });
      expectDatabaseFailureLogged(rpc, lines);
    });
  }
});

test("the door code page logs a read that fails after the call's first one", async () => {
  const { result, lines, orderAccess } = await run(
    (client) => client("ReservationAccess.state", { orderId }),
    1
  );
  expect(result).toMatchObject({
    _tag: "Success",
    success: { state: "unavailable", reason: "lookup-failed" },
  });
  expectDatabaseFailureLogged("ReservationAccess.state", lines);
  expect(lines.join("\n")).not.toContain(orderAccess);
});

test("the status page logs the failure it answers beside its steps' own lines", async () => {
  const { result, lines } = await run((client) =>
    client("Checkout.refreshReservationStatus", {
      orderId,
      returnOutcome: "unknown",
      provider: "nexi",
    })
  );
  expect(result).toMatchObject({
    _tag: "Failure",
    failure: { _tag: "CheckoutStatusUnavailable" },
  });
  expectDatabaseFailureLogged(
    "Checkout.refreshReservationStatus",
    lines.filter((line) => line.includes("CheckoutStatusUnavailable"))
  );
  expectNothingPersonal(lines);
});

describe("a call that reads a sealed token without its signing setting", () => {
  // Every query answers, so that only the setting can fail.
  const withoutKeys = (use: Call) =>
    run(
      use,
      Number.POSITIVE_INFINITY,
      configuredWith({ CHECKOUT_PAY_STATE_KEYS: "unreadable" })
    );
  const keyFailures = (lines: readonly string[]) =>
    lines.filter((line) => line.includes('"invalid-secret"'));

  test("availability logs that it couldn't leave out the booking being replaced", async () => {
    const { lines } = await withoutKeys((client) =>
      client("ReservationAvailability.query", {
        query: { kind: "cowork", from: "2099-07-01", to: "2099-07-02" },
        coworkPasses: false,
        teamTable: false,
        replacementToken: "synthetic-replacement-token",
      })
    );
    expect(keyFailures(lines)).toHaveLength(1);
    expect(keyFailures(lines)[0]).toContain('"replacement-ignored"');
    expect(lines.join("\n")).not.toContain("synthetic-replacement-token");
  });

  test("pass checkout logs why it couldn't open its handoff", async () => {
    const { result, lines } = await withoutKeys((client) =>
      client("PassesCheckout.beginEntryPack", {
        ...passOrder,
        product: { kind: "entry-pack", tier: "open-space", size: 5 },
        handoffToken: "synthetic-handoff-token",
      })
    );
    expect(result).toMatchObject({
      _tag: "Failure",
      failure: { _tag: "PassCheckoutRefused" },
    });
    expect(keyFailures(lines)).toHaveLength(1);
    expect(lines.join("\n")).not.toContain("synthetic-handoff-token");
  });
});

describe("a booking that failed after the earlier one was released", () => {
  const taken = new WorkspaceTableUnavailableError({
    date: "2099-06-10",
    reservation: { kind: "cowork", entryTier: "open-space" },
  });
  const repriced = AdvertisedPriceMismatchError.inputMismatch();
  const released = { earlierBookingReleased: true } as const;

  const prepare = async (
    failure: typeof taken | typeof repriced | CheckoutAttemptBookedError,
    release: Partial<typeof released>
  ) => {
    const booking = ReservationBooking.FromCapabilities;
    ReservationBooking.FromCapabilities = Layer.succeed(ReservationBooking, {
      book: () => Effect.fail(carryEarlierBookingRelease(release)(failure)),
    });
    try {
      return await run(
        (client) =>
          client("Checkout.preparePayState", {
            submission: {
              locale: "cs-CZ",
              checkoutSessionId: "synthetic-session",
              checkoutAttemptId: "synthetic-attempt",
              advertisedPriceToken: "synthetic-token",
              reservation: {
                kind: "cowork",
                entryTier: "open-space",
                date: "2099-06-10",
                coffee: false,
                name: personal.name,
                email: personal.email,
                phone: "+420777777777",
                billing: { purpose: "personal", invoice: "none" },
              },
            },
          }),
        Number.POSITIVE_INFINITY
      );
    } finally {
      ReservationBooking.FromCapabilities = booking;
    }
  };

  test.each([
    ["a taken selection", taken, released, "unavailable"],
    ["any other failure", repriced, released, "not_booked"],
    ["any other failure without a release", repriced, {}, "unavailable"],
  ] as const)("answers %s", async (_case, failure, release, reason) => {
    const { result } = await prepare(failure, release);

    expect(result).toMatchObject({
      _tag: "Success",
      success: { result: { status: "rejected", reason, ...release } },
    });
  });

  test("names the booking the same submission already made", async () => {
    const reservationId = workspaceReservationIdSchema.make(
      "72823c14-d2de-4a19-94ec-8b70ad590242"
    );

    const { result } = await prepare(
      new CheckoutAttemptBookedError({
        accountId,
        orderId: reservationId,
        payment: "pending",
        noOtherPlace: true,
      }),
      {}
    );

    expect(result).toMatchObject({
      _tag: "Success",
      success: {
        result: {
          status: "existing_booking",
          accountId,
          orderId: reservationId,
          payment: "pending",
          noOtherPlace: true,
        },
      },
    });
  });

  test("still logs what failed, and nothing private", async () => {
    const failure = new AdvertisedPriceMismatchError({
      reason: "invalid_token",
      message: `No price for ${personal.email}`,
      cause: databaseFailure(),
    });

    const { lines } = await prepare(failure, released);

    const logged = lines.filter((line) =>
      line.includes('"AdvertisedPriceMismatchError"')
    );
    expect(logged).toHaveLength(1);
    expect(logged[0]).toContain('"invalid_token"');
    for (const cause of databaseFailureCauses) {
      expect(logged[0]).toContain(`"${cause}"`);
    }
    expectNothingPersonal(lines);
  });
});

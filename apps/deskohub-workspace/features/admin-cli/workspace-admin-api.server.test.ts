import "@/shared/testing/workspace-test-env";

import { describe, expect, test } from "bun:test";
import {
  DotyposCustomerIdSchema,
  DotyposCustomerSchema,
  DotyposRejected,
  DotyposReservationIdSchema,
  DotyposReservationSchema,
  DotyposService,
  DotyposTableSchema,
} from "@deskohub/dotypos";
import { testEmailAddress } from "@deskohub/test-email";
import {
  AdministrationActorEmail,
  AdministrationAssistantConnectionId,
  AdministrationAuthentication,
  type AdministrationChannel,
  AdministrationDiscountCodeUpdateInput,
  AdministrationDotyposCustomerId,
  type AdministrationHeldPassChangesType,
  AdministrationInstant,
  AdministrationInvoiceId,
  AdministrationPassId,
  type AdministrationPassWithdrawalType,
  AdministrationProviderCredentialId,
  AdministrationStandaloneAccessCodeAttemptId,
  type AdministrationStandaloneAccessCodeAttemptIdType,
  type AdministrationStandaloneAccessCodeCleanupTargetType,
  AdministrationStandaloneAccessCodeCreateInput,
  type AdministrationStandaloneAccessCodeCreationOutcomeType,
  AdministrationStandaloneAccessCodeName,
  AdministrationStandaloneAccessCodePin,
  AdministrationStoredDiscountId,
  AdministrationWorkspaceReservationId,
  AdministrationWorkspaceSiteLocalWholeHourDateTime,
  CliAuthenticationChallenge,
  CliAuthenticationCode,
  CliBearerAuthentication,
  CliClientCompatibility,
  CliMutationInProgress,
  CliMutationRejected,
  CliMutationRequestId,
  CliMutationUncertain,
  CliResourceNotFound,
  CliServiceUnavailable,
  CliSessionId,
  CliSessionUnauthorized,
  CliStandaloneAccessCodeCleanupRequired,
  CliStandaloneAccessCodeReconciled,
  CurrentAdministrationCaller,
  CurrentCliSession,
  dhwVersionHeader,
  reservationsMinimumDhwVersion,
  teamTableMinimumDhwVersion,
  toAdministrationActorName,
  WorkspaceAdminApi,
} from "@deskohub/workspace-admin-api";
import { PassChangeAdministration } from "@deskohub/workspace-backend/features/passes/admin/pass-change-administration.service";
import { PassWithdrawalAdministration } from "@deskohub/workspace-backend/features/passes/admin/pass-withdrawal-administration.service";
import { PassWithdrawalNotFoundError } from "@deskohub/workspace-backend/features/passes/admin/pass-withdrawals";
import { WorkspaceReservationRepository } from "@deskohub/workspace-backend/features/reservation/backend/workspace-reservation.repository";
import { NodeHttpServer } from "@effect/platform-node";
import { EffectDrizzleQueryError } from "drizzle-orm/effect-core";
import {
  Effect,
  Layer,
  Logger,
  Option,
  Redacted,
  Result,
  Schema,
} from "effect";
import { HttpRouter } from "effect/http";
import { HttpApiTest } from "effect/http-api";
import { WorkspaceDatabaseAdvisoryLock } from "@/db/postgres-advisory-lock";
import {
  StandaloneAccessCodeAdministration,
  StandaloneAccessCodeCreationError,
} from "@/features/access-codes";
import { customerAccountIdSchema } from "@/features/account/customer-account";
import {
  InvoiceAdministrationInProgressError,
  InvoiceAdministrationService,
  InvoiceEmailAlreadyAcceptedError,
} from "@/features/accounting/admin/invoice-administration.service";
import { InvoiceAdministrationNotFoundError } from "@/features/accounting/admin/invoice-administration-identifier";
import { invoiceAdministrationDetail } from "@/features/accounting/admin/invoice-detail.test-utils";
import { AccountingDocumentSnapshots } from "@/features/accounting/backend/accounting-document-snapshots";
import { InvoiceCancellationService } from "@/features/accounting/backend/invoice-cancellation.service";
import { ReservationInvoiceService } from "@/features/accounting/backend/reservation-invoice.service";
import { InvoiceArchiveError } from "@/features/accounting/invoice-archive";
import { InvoiceCancellationError } from "@/features/accounting/invoice-cancellation";
import { InvoicePaymentError } from "@/features/accounting/invoice-payment";
import {
  invoiceIdSchema,
  ManualInvoiceValidationError,
} from "@/features/accounting/manual-invoice";
import {
  type AdministrationOverview,
  type AdministrationOverviewSource,
  AdministrationService,
} from "@/features/administration/administration.service";
import { administrationHref } from "@/features/administration/administration-href";
import { AdministrationCustomerDirectory } from "@/features/administration/customer-directory.service";
import { UnusedAdministrationCustomerDirectory } from "@/features/administration/customer-directory.test-utils";
import { loadFixtureReservation } from "@/features/administration/fixtures";
import {
  ReservationAccessAdministration,
  ReservationAccessAdministrationError,
} from "@/features/administration/reservation-access-administration.service";
import {
  ReservationAdministrationError,
  ReservationAdministrationService,
} from "@/features/administration/reservation-administration.service";
import { getAdministrationOverviewDateRanges } from "@/features/administration/reservation-date-range";
import { AdministratorRoster } from "@/features/administrators";
import type { AdministratorAccountActor } from "@/features/administrators/account-role";
import { PaidFulfillmentQueueService } from "@/features/checkout/backend/fulfillment/paid-fulfillment-queue.service";
import { WorkspaceReservationEmailService } from "@/features/checkout/backend/fulfillment/workspace-reservation-email.service";
import { PaymentRefundService } from "@/features/checkout/backend/payment/payment-refund.service";
import { WorkspaceTableAssignmentService } from "@/features/checkout/backend/reservation/workspace-table-assignment.service";
import {
  adminCodeClaim,
  adminCustomerCode,
  adminCustomerProfile,
  adminCustomerVoucher,
  adminVoucherClaim,
} from "@/features/discounts/admin/customer-admin-fixtures.test-utils";
import {
  DiscountAdminConflictError,
  DiscountAdministration,
  DiscountAdminServiceDatesError,
} from "@/features/discounts/admin/discount-administration.service";
import { DiscountMutationSettlement } from "@/features/discounts/admin/discount-operations.service";
import { CampaignOperations } from "@/features/email-campaigns/backend/campaign-operations.service";
import { featureFlagsByCohort } from "@/features/feature-flags/backend/release-cohorts.test-utils";
import { workspaceReservationFixture } from "@/features/reservation/backend/workspace-reservation.test-utils";
import { workspaceReservationIdSchema } from "@/features/reservation/persistence-contracts";
import { ReservationAccessService } from "@/features/reservation-access";
import { reservationAccessGrantIdSchema } from "@/features/reservation-access/reservation-access";
import { toWorkspaceWebHandler } from "@/shared/backend/workspace-effect";
import { makeMeetingPoint } from "@/shared/testing/overlapping-requests.test-utils";
import { makeRecordingWorkspaceDatabase } from "@/shared/testing/workspace-recording-database.test-utils";
import { plainDateStringSchema } from "@/shared/utils/temporal";
import {
  discountMutationRecovery,
  reservationAccessRecovery,
  standaloneAccessCodeRecovery,
  standaloneAccessCodeStoredResult,
} from "./administration-mutation-recovery";
import { AdministrationRequestLedger } from "./administration-request-ledger.service";
import {
  ClaimEveryCliMutation,
  DiscardedAdministrationActionLog,
  GrantedAdministrator,
  recordingRequestLedger,
  UnrecordedAdministrationActions,
  UnusedCliSessionAuthentication,
  UnusedWithdrawalService,
} from "./cli-api.test-utils";
import { CliAuthentication } from "./cli-authentication.service";
import { CliAuthenticationAdmission } from "./cli-authentication-admission.service";
import { CliClientCompatibilityLive } from "./cli-client-version";
import {
  AdminCliAdministrationApiHandlers,
  AdminCliApiHandlers,
  CliBearerAuthenticationLive,
  CliSessionAdministrationAuthenticationLive,
  handleWorkspaceAdminApiRequest,
  makeWorkspaceAdminApiLayer,
} from "./workspace-admin-api.server";

const cliAdministrator: AdministratorAccountActor = {
  accountId: customerAccountIdSchema.make("cli-administrator-account"),
  email: testEmailAddress("cli-administrator"),
};
// Every session in these tests acts as `cliAdministrator`.
const SessionAdministratorAuthentication = Layer.mock(CliAuthentication, {
  sessionAdministrator: () => Effect.succeed(cliAdministrator),
});
// The bearer authenticates, but its session has no approving administrator.
const UnresolvableSessionAuthentication = Layer.mock(CliAuthentication, {
  authenticateSession: () =>
    Effect.succeed({ ...session, id: CliSessionId.make(session.id) }),
  sessionAdministrator: () =>
    Effect.fail(
      new CliSessionUnauthorized({ message: "No approving administrator." })
    ),
});
const UnusedAdministrationService = Layer.mock(AdministrationService, {});
const UnusedReservationAdministration = Layer.mock(
  ReservationAdministrationService,
  {}
);
const UnusedReservationAccessAdministration = Layer.mock(
  ReservationAccessAdministration,
  {}
);
const UnusedDiscountAdministration = Layer.mock(DiscountAdministration, {});
const UnusedInvoiceAdministration = Layer.mock(
  InvoiceAdministrationService,
  {}
);
const UnusedStandaloneAccessCodeAdministration = Layer.succeed(
  StandaloneAccessCodeAdministration,
  {
    create: () => Effect.die("not expected"),
  } satisfies StandaloneAccessCodeAdministration["Service"]
);
const session = {
  id: "01980000-0000-7000-8000-000000000000",
  approvedBy: null,
  approvedByEmail: null,
  clientName: "test client",
  cliVersion: "1.0.0",
  buildTarget: "development",
  createdAt: "2026-08-10T10:00:00.000Z",
  lastUsedAt: "2026-08-10T10:00:00.000Z",
  expiresAt: null,
} as const;
const cliAdministratorEmail = AdministrationActorEmail.make(
  cliAdministrator.email
);
const cliAdministratorApprover = {
  approvedBy: toAdministrationActorName(cliAdministratorEmail),
  approvedByEmail: cliAdministratorEmail,
};
const sessionChannel: AdministrationChannel = {
  _tag: "CliSession",
  sessionId: CliSessionId.make(session.id),
};
// Every request acts as `cliAdministrator`, by default on the session's channel.
const callerAuthentication = (channel: AdministrationChannel) =>
  Layer.succeed(AdministrationAuthentication, {
    bearer: (httpEffect) =>
      Effect.provideService(httpEffect, CurrentAdministrationCaller, {
        actor: cliAdministrator,
        channel,
      }),
  });
const CliCallerAuthentication = callerAuthentication(sessionChannel);
const AuthorizedCliRequest = Layer.mergeAll(
  CliCallerAuthentication,
  Layer.succeed(CliBearerAuthentication, {
    bearer: (httpEffect) =>
      Effect.provideService(httpEffect, CurrentCliSession, session),
  })
);
const actorAuthorizedCliRequest = (channel = sessionChannel) =>
  Layer.mergeAll(
    callerAuthentication(channel),
    Layer.succeed(CliBearerAuthentication, {
      bearer: (httpEffect) =>
        Effect.provideService(httpEffect, CurrentCliSession, {
          ...session,
          ...cliAdministratorApprover,
        }),
    })
  );
const ActorAuthorizedCliRequest = actorAuthorizedCliRequest();
const assistantChannel: AdministrationChannel = {
  _tag: "AssistantConnection",
  connectionId: AdministrationAssistantConnectionId.make(
    "01980000-0000-7000-8000-0000000000d2"
  ),
  oauthClientId: "https://assistant.example/client.json",
};
/**
 * Lets every operation through: the in-memory client can't send the `dhw`
 * version, and `cli-client-version.server.test.ts` covers the version check.
 */
const UncheckedCliClientVersion = Layer.succeed(
  CliClientCompatibility,
  (httpEffect) => httpEffect
);

const administrationClient = HttpApiTest.groups(WorkspaceAdminApi, [
  "administration",
]).pipe(Effect.map((client) => client.administration));
type AdministrationClient = Effect.Success<typeof administrationClient>;

type AdministrationApiServiceLayers = {
  /** The `dhw` version the client sends, for endpoints with a minimum. */
  readonly administration?: Layer.Layer<AdministrationService>;
  readonly customers?: Layer.Layer<AdministrationCustomerDirectory>;
  readonly discounts?: Layer.Layer<DiscountAdministration>;
  readonly invoices?: Layer.Layer<InvoiceAdministrationService>;
  readonly passChanges?: Layer.Layer<PassChangeAdministration>;
  readonly passWithdrawals?: Layer.Layer<PassWithdrawalAdministration>;
  readonly reservations?: Layer.Layer<ReservationAdministrationService>;
  /** The caller's channel; a CLI session unless given. */
  readonly channel?: AdministrationChannel;
};

const callAdministrationApi = <A, E>(
  call: (client: AdministrationClient) => Effect.Effect<A, E>,
  services: AdministrationApiServiceLayers = {}
) =>
  administrationClient.pipe(
    Effect.flatMap(call),
    Effect.provide(AdminCliAdministrationApiHandlers),
    Effect.provide(DiscountMutationSettlement.Live),
    Effect.provide(
      services.passChanges ?? Layer.mock(PassChangeAdministration)({})
    ),
    Effect.provide(
      services.passWithdrawals ?? Layer.mock(PassWithdrawalAdministration)({})
    ),
    Effect.provide(UnusedWithdrawalService),
    Effect.provide(GrantedAdministrator),
    Effect.provide(actorAuthorizedCliRequest(services.channel)),
    Effect.provide(UnusedStandaloneAccessCodeAdministration),
    Effect.provide(ClaimEveryCliMutation),
    Effect.provide(services.invoices ?? UnusedInvoiceAdministration),
    Effect.provide(services.reservations ?? UnusedReservationAdministration),
    Effect.provide(services.discounts ?? UnusedDiscountAdministration),
    Effect.provide(services.customers ?? UnusedAdministrationCustomerDirectory),
    Effect.provide(SessionAdministratorAuthentication),
    Effect.provide(services.administration ?? UnusedAdministrationService),
    Effect.provide(UnusedReservationAccessAdministration),
    Effect.provide(UncheckedCliClientVersion),
    Effect.provide(UnrecordedAdministrationActions),
    Effect.provide(NodeHttpServer.layerHttpServices),
    Effect.scoped,
    Effect.runPromise
  );

const invoicePreviewPayload = {
  invoiceId: "01980000-0000-7000-8000-000000000009",
  customer: {
    kind: "new" as const,
    details: {
      kind: "person" as const,
      email: testEmailAddress("invoice-preview"),
      firstName: "Synthetic",
      lastName: "Customer",
      address: {
        line1: "Test street 1",
        city: "Prague",
        postalCode: "100 00",
        country: "CZ",
      },
    },
  },
  locale: "cs-CZ" as const,
  serviceDate: "2026-08-10",
  payment: { status: "due" as const, date: "2026-08-24" },
  currency: "CZK",
  lines: [{ description: "Space rental", price: "1000" }],
};

describe("Workspace Admin API", () => {
  test("disables caching for API responses", async () => {
    const response = await handleWorkspaceAdminApiRequest(
      new Request("https://workspace.deskohub.test/api/v1/cli/info")
    );

    expect(response.status).toBe(200);
    expect(response.headers.get("cache-control")).toBe("private, no-store");
  });

  test("requires authentication to read a reservation audit trail", async () => {
    const response = await handleWorkspaceAdminApiRequest(
      new Request(
        "https://workspace.deskohub.test/api/v1/cli/reservations/01980000-0000-7000-8000-000000000001/audit"
      )
    );
    expect(response.status).toBe(401);
  });

  test("reads audit events only for an explicit subject and the authenticated caller", async () => {
    const reservationId = AdministrationWorkspaceReservationId.make(
      "01980000-0000-7000-8000-000000000001"
    );
    const before = crypto.randomUUID();
    const requests: unknown[] = [];
    const reservations = Layer.mock(ReservationAdministrationService, {
      readAudit: (input) =>
        Effect.sync(() => {
          requests.push(input);
          return { reservationId, events: [], nextBefore: null };
        }),
    });
    for (const channel of [sessionChannel, assistantChannel]) {
      expect(
        await callAdministrationApi(
          (client) =>
            client.getReservationAudit({
              params: { reservationId },
              query: { before },
            }),
          { reservations, channel }
        )
      ).toEqual({ reservationId, events: [], nextBefore: null });
    }
    expect(requests).toEqual([
      {
        reservationId,
        before,
        actor: { source: "dhw-cli", administrator: cliAdministrator },
      },
      {
        reservationId,
        before,
        actor: { source: "assistant", administrator: cliAdministrator },
      },
    ]);
  });

  test("returns refund attention and customer metrics in the overview", async () => {
    const currentDate = Temporal.PlainDate.from("2026-06-15");
    const ranges = getAdministrationOverviewDateRanges(currentDate);
    const source: AdministrationOverviewSource = {
      currentDate,
      ranges,
      reservations: { kind: "unavailable" },
      rows: [],
    };
    const sourceInputs: unknown[] = [];
    const customerId = DotyposCustomerIdSchema.make("1001");
    const overview: AdministrationOverview = {
      ranges,
      today: { completed: 1, unavailable: false, value: 2 },
      upcoming: { completed: 0, unavailable: false, value: 3 },
      lastSevenDays: { completed: 4, unavailable: false, value: 5 },
      uniqueCustomers: {
        customers: [{ customerId, customer: null }],
        unavailable: false,
        value: 1,
      },
      newCustomers: {
        customers: [
          {
            customerId,
            customer: {
              id: customerId,
              displayName: "Synthetic Customer",
              hasName: true,
              lifecycle: "active",
              email: testEmailAddress("overview-customer"),
              phone: null,
            },
          },
        ],
        unavailable: false,
        value: 1,
      },
    };
    const administration = Layer.mock(AdministrationService, {
      loadOverviewSource: () => Effect.succeed(source),
      loadOverview: (input) => {
        sourceInputs.push(input);
        return Effect.succeed(overview);
      },
      countReservationsNeedingAttention: () => Effect.succeed(6),
      countReservationsNeedingRefund: () => Effect.succeed(4),
    });

    const result = await callAdministrationApi(
      (client) => client.getOverview({}),
      {
        administration,
        passWithdrawals: Layer.mock(PassWithdrawalAdministration)({
          countHeld: () => Effect.succeed(2),
        }),
        passChanges: Layer.mock(PassChangeAdministration)({
          countHeld: () => Effect.succeed(3),
          countUnreleased: () => Effect.succeed(5),
        }),
      }
    );

    const { ranges: _ranges, ...expectedOverview } = overview;
    expect(sourceInputs).toEqual([source]);
    expect(result).toMatchObject({
      ...expectedOverview,
      newCustomers: {
        ...overview.newCustomers,
        customers: [
          {
            customerId,
            customer: {
              id: customerId,
              displayName: "Synthetic Customer",
              email: testEmailAddress("overview-customer"),
              phone: null,
            },
          },
        ],
      },
      attention: { unavailable: false, value: 6 },
      refundAttention: { unavailable: false, value: 4 },
      passWithdrawalAttention: { unavailable: false, value: 2 },
      passChangeAttention: { unavailable: false, value: 3 },
      passBookingAttention: { unavailable: false, value: 5 },
    });
  });

  test("lists held-up pass changes", async () => {
    const held: AdministrationHeldPassChangesType = {
      total: 4,
      changes: [
        {
          passId: AdministrationPassId.make(
            "01980000-0000-7000-8000-0000000000a1"
          ),
          product: "unlimited",
          change: "validity",
          requestedAt: "2026-12-01T08:00:00Z",
          lastAttemptAt: "2026-12-01T10:00:00Z",
          isBeingUndone: true,
          days: ["2026-12-10"],
          undecidedBookings: [
            { reservationId: "synthetic-reservation", day: "2026-12-10" },
          ],
        },
      ],
      unreleased: {
        total: 1,
        passes: [
          {
            passId: AdministrationPassId.make(
              "01980000-0000-7000-8000-0000000000a2"
            ),
            validFrom: "2026-12-05",
            days: [
              {
                date: "2026-12-11",
                reason: "two-bookings",
                bookedOn: ["2026-12-11", "2026-12-14"],
              },
            ],
          },
        ],
      },
    };
    expect(
      await callAdministrationApi((client) => client.listHeldPassChanges({}), {
        passChanges: Layer.mock(PassChangeAdministration)({
          listHeld: () => Effect.succeed(held),
        }),
      })
    ).toEqual(held);
  });

  test("lists held-up pass withdrawals and retries only the asked one", async () => {
    const passId = AdministrationPassId.make(
      "01980000-0000-7000-8000-0000000000a1"
    );
    const withdrawal: AdministrationPassWithdrawalType = {
      passId,
      product: "unlimited",
      submittedAt: "2026-12-01T08:00:00Z",
      refundAmount: { value: 450_000, exponent: 2, currency: "CZK" },
      settlement: "needs_attention",
      steps: [],
      isHeldUp: true,
      blocker: null,
      days: [{ date: "2026-12-10", reason: "two-bookings", bookedOn: [] }],
      givenAwayDays: [{ date: "2026-12-12", bookedOn: ["2026-12-20"] }],
    };
    const retried: string[] = [];
    const passWithdrawals = Layer.mock(PassWithdrawalAdministration)({
      listHeld: () => Effect.succeed({ total: 3, withdrawals: [withdrawal] }),
      retry: (id) =>
        Effect.suspend(() => {
          retried.push(id);
          return id === passId
            ? Effect.succeed({ outcome: "failed", withdrawal } as const)
            : Effect.fail(new PassWithdrawalNotFoundError());
        }),
    });

    expect(
      await callAdministrationApi(
        (client) => client.listHeldPassWithdrawals({}),
        { passWithdrawals }
      )
    ).toEqual({ total: 3, withdrawals: [withdrawal] });
    expect(
      await callAdministrationApi(
        (client) => client.retryPassWithdrawal({ params: { passId } }),
        { passWithdrawals }
      )
    ).toEqual({ outcome: "failed", withdrawal });
    const missing = AdministrationPassId.make(
      "01980000-0000-7000-8000-0000000000a2"
    );
    expect(
      await callAdministrationApi(
        (client) =>
          Effect.flip(
            client.retryPassWithdrawal({ params: { passId: missing } })
          ),
        { passWithdrawals }
      )
    ).toMatchObject({ _tag: "CliResourceNotFound" });
    expect(retried).toEqual([passId, missing]);
  });

  test("passes the customer id and returns reservation activity with dates or unavailable dates", async () => {
    const requests: unknown[] = [];
    const withDates = {
      from: "2025-10-23",
      to: "2026-10-22",
      dates: [{ date: "2026-10-20", count: 2, category: "meeting-room" }],
    };
    const unavailable = {
      from: "2025-10-23",
      to: "2026-10-22",
      dates: null,
    };
    const administration = Layer.mock(AdministrationService, {
      loadCustomerReservationActivity: (customerId) => {
        requests.push(customerId);
        return Effect.succeed(requests.length === 1 ? withDates : unavailable);
      },
    });
    const customerId = AdministrationDotyposCustomerId.make("1001");
    const unavailableCustomerId = AdministrationDotyposCustomerId.make("1002");

    const result = await callAdministrationApi(
      (client) =>
        Effect.gen(function* () {
          const withActivity = yield* client.getCustomerReservationActivity({
            params: { customerId },
          });
          const withoutActivity = yield* client.getCustomerReservationActivity({
            params: { customerId: unavailableCustomerId },
          });
          return { withActivity, withoutActivity };
        }),
      { administration }
    );

    expect(requests).toEqual([customerId, unavailableCustomerId]);
    expect(result).toEqual({
      withActivity: withDates,
      withoutActivity: unavailable,
    });
  });

  test("returns reservation activity with dates or unavailable dates", async () => {
    const withDates = {
      from: "2025-10-23",
      to: "2026-10-22",
      dates: [{ date: "2026-10-20", count: 2 }],
    };
    const unavailable = {
      from: "2025-10-23",
      to: "2026-10-22",
      dates: null,
    };
    let calls = 0;
    const administration = Layer.mock(AdministrationService, {
      loadReservationActivity: () => {
        calls += 1;
        return Effect.succeed(calls === 1 ? withDates : unavailable);
      },
    });

    const result = await callAdministrationApi(
      (client) =>
        Effect.gen(function* () {
          const withActivity = yield* client.getReservationActivity({});
          const withoutActivity = yield* client.getReservationActivity({});
          return { withActivity, withoutActivity };
        }),
      { administration }
    );

    expect(calls).toBe(2);
    expect(result).toEqual({
      withActivity: withDates,
      withoutActivity: unavailable,
    });
  });

  test("searches customers with the discount group and without deleted customers", async () => {
    const queries: string[] = [];
    const customers = AdministrationCustomerDirectory.Default.pipe(
      Layer.provide(
        Layer.mock(DotyposService, {
          searchCustomers: (query) => {
            queries.push(query);
            return Effect.succeed([
              Schema.decodeUnknownSync(DotyposCustomerSchema)({
                id: "deleted-customer",
                _cloudId: "cloud",
                firstName: "Synthetic",
                points: null,
                flags: "0",
                display: true,
                deleted: true,
              }),
              Schema.decodeUnknownSync(DotyposCustomerSchema)({
                id: "company-customer",
                _cloudId: "cloud",
                companyName: " Synthetic Company ",
                firstName: "Synthetic",
                email: ` ${testEmailAddress("customer-search")} `,
                phone: " +420 000 000 000 ",
                _discountGroupId: "discount-group",
                points: null,
                flags: "0",
                display: true,
                deleted: false,
              }),
            ]);
          },
        })
      )
    );

    const result = await callAdministrationApi(
      (client) => client.searchCustomers({ query: { query: "synthetic" } }),
      { customers }
    );

    expect(queries).toEqual(["synthetic"]);
    expect(result).toEqual({
      kind: "matched",
      customers: [
        {
          id: "company-customer",
          displayName: "Synthetic",
          email: testEmailAddress("customer-search"),
          phone: "+420 000 000 000",
          discountGroupId: "discount-group",
        },
      ],
    });
  });

  test("serves each instance's own caller when instances share a memo map", async () => {
    const instances = ["first", "second"] as const;
    type Instance = (typeof instances)[number];
    const callerOf = (instance: Instance) => ({
      actor: {
        accountId: customerAccountIdSchema.make(`account-${instance}`),
        email: testEmailAddress(instance),
      },
      channel: {
        _tag: "CliSession" as const,
        sessionId: CliSessionId.make(
          instance === "first"
            ? "01980000-0000-7000-8000-0000000000a1"
            : "01980000-0000-7000-8000-0000000000a2"
        ),
      },
    });
    // Each instance accepts only the bearer named after it.
    const authenticationOf = (instance: Instance) =>
      Layer.succeed(AdministrationAuthentication, {
        bearer: (httpEffect, { credential }) =>
          Redacted.value(credential) === instance
            ? Effect.provideService(
                httpEffect,
                CurrentAdministrationCaller,
                callerOf(instance)
              )
            : Effect.fail(
                new CliSessionUnauthorized({ message: "Not this instance." })
              ),
      });
    const sessionOwners: Array<string> = [];
    const ledger = recordingRequestLedger(
      new CliMutationInProgress({
        message: "Mutation is already running.",
        requestId: Schema.decodeUnknownSync(CliMutationRequestId)(
          "01980000-0000-7000-8000-0000000000b1"
        ),
      })
    );
    const services = Layer.mergeAll(
      Layer.mock(CliAuthentication, {
        listSessions: (owner) =>
          Effect.sync(() => {
            sessionOwners.push(owner);
            return [];
          }),
      }),
      ledger.layer,
      Layer.mock(CliAuthenticationAdmission, {}),
      DiscountMutationSettlement.Live,
      Layer.mock(AdministrationService, {}),
      Layer.mock(AdministratorRoster, {}),
      Layer.mock(CampaignOperations, {}),
      UnusedReservationAdministration,
      UnusedWithdrawalService,
      UnusedReservationAccessAdministration,
      UnusedDiscountAdministration,
      GrantedAdministrator,
      UnusedAdministrationCustomerDirectory,
      UnusedInvoiceAdministration,
      UnusedStandaloneAccessCodeAdministration,
      DiscardedAdministrationActionLog,
      NodeHttpServer.layerHttpServices
    );
    const request = (
      handler: (request: Request) => Promise<Response>,
      bearer: Instance,
      init: RequestInit & { readonly path: string }
    ) =>
      handler(
        new Request(`https://workspace.deskohub.test/api/v1/cli${init.path}`, {
          ...init,
          headers: {
            authorization: `Bearer ${bearer}`,
            "content-type": "application/json",
            [dhwVersionHeader]: teamTableMinimumDhwVersion,
          },
        })
      );
    const listSessions = { path: "/sessions" };
    const deleteCode = {
      path: "/discounts/mutations",
      method: "POST",
      body: JSON.stringify({
        requestId: "01980000-0000-7000-8000-0000000000b1",
        mutation: {
          kind: "delete-code",
          id: "01980000-0000-7000-8000-0000000000c1",
        },
      }),
    };

    for (const order of [instances, [...instances].reverse()]) {
      sessionOwners.length = 0;
      ledger.requests.length = 0;
      const memoMap = Layer.makeMemoMapUnsafe();
      const makeHandler = (instance: Instance) =>
        HttpRouter.toWebHandler(
          makeWorkspaceAdminApiLayer({
            authentication: authenticationOf(instance),
            sessionAuthentication: CliBearerAuthenticationLive,
            clientCompatibility: CliClientCompatibilityLive,
          }).pipe(Layer.provide(services)),
          { disableLogger: true, memoMap }
        );
      const handlers = {
        first: makeHandler("first"),
        second: makeHandler("second"),
      };

      const statuses: Array<[string, number, string | null]> = [];
      for (const instance of [...order, order[0]]) {
        const other = instance === "first" ? "second" : "first";
        const { handler } = handlers[instance];
        for (const [name, response] of [
          ["own sessions", await request(handler, instance, listSessions)],
          ["other's sessions", await request(handler, other, listSessions)],
          ["own mutation", await request(handler, instance, deleteCode)],
        ] as const) {
          statuses.push([
            `${instance} ${name}`,
            response.status,
            response.headers.get("cache-control"),
          ]);
        }
      }
      await Promise.all(
        Object.values(handlers).map((handler) => handler.dispose())
      );

      expect(statuses).toEqual(
        [...order, order[0]].flatMap((instance) => [
          [`${instance} own sessions`, 200, "private, no-store"],
          [`${instance} other's sessions`, 401, "private, no-store"],
          [`${instance} own mutation`, 409, "private, no-store"],
        ])
      );
      expect(sessionOwners).toEqual(
        [...order, order[0]].map(
          (instance) => callerOf(instance).actor.accountId
        )
      );
      expect(ledger.requests.map((request) => request.channel)).toEqual(
        [...order, order[0]].map((instance) => callerOf(instance).channel)
      );
    }
  });

  test("shows every channel the discount targets of reservations only", async () => {
    const id = AdministrationStoredDiscountId.make(
      "01980000-0000-7000-8000-000000000001"
    );
    const createdAt = Temporal.Instant.from("2026-08-01T08:00:00Z");
    const discounts = Layer.mock(DiscountAdministration, {
      loadDashboard: () =>
        Effect.succeed({
          discounts: [
            {
              id,
              labels: { "cs-CZ": "Sleva", "en-US": "Discount" },
              adjustment: { kind: "percentage", basisPoints: 1000 },
              products: [
                { kind: "entry-pack", tier: "reserved-desk", size: 10 },
                { kind: "cowork", tier: "reserved-desk" },
                { kind: "table" },
                { kind: "unlimited" },
              ],
              codeCount: 0,
              createdAt,
              updatedAt: createdAt,
            },
          ],
          codes: [],
          vouchers: [],
          calendar: {
            events: [],
            unavailable: false,
            calendarUrl: "https://calendar.example/sales",
            from: "2026-08-01",
            to: "2026-08-31",
          },
        }),
    });

    for (const channel of [sessionChannel, assistantChannel]) {
      const dashboard = await callAdministrationApi(
        (client) => client.getDiscountDashboard({}),
        { discounts, channel }
      );

      expect(dashboard.discounts).toMatchObject([
        {
          id,
          products: [
            { kind: "cowork", tier: "reserved-desk" },
            { kind: "table" },
          ],
        },
      ]);
    }
  });

  test("lists discount groups and maps a failed service to unavailable", async () => {
    const calls: string[] = [];
    const discounts = Layer.mock(DiscountAdministration, {
      listDiscountGroups: () => {
        calls.push("list");
        return calls.length === 1
          ? Effect.succeed([
              { id: "10", name: "  Group Ten  " },
              { id: "11", name: null },
            ])
          : Effect.fail(
              new DotyposRejected({
                operation: "getDiscountGroups",
                reason: "invalid-response",
                message: "Synthetic provider failure",
              })
            );
      },
    });

    const result = await callAdministrationApi(
      (client) =>
        Effect.gen(function* () {
          const groups = yield* client.listDiscountGroups({});
          const unavailable = yield* client
            .listDiscountGroups({})
            .pipe(Effect.flip);
          return { groups, unavailable };
        }),
      { discounts }
    );

    expect(result.groups).toEqual({
      discountGroups: [
        { id: "10", name: "  Group Ten  " },
        { id: "11", name: null },
      ],
    });
    expect(result.unavailable).toBeInstanceOf(CliServiceUnavailable);
    expect(calls).toEqual(["list", "list"]);
  });

  test("logs the original failure before reporting the service as unavailable", async () => {
    const logRecords: { readonly level: string; readonly text: string }[] = [];
    const capturingLogger = Logger.make<unknown, void>(
      ({ logLevel, message }) => {
        logRecords.push({ level: logLevel, text: JSON.stringify(message) });
      }
    );
    const failingAdministration = Layer.mock(AdministrationService, {
      listReservations: () =>
        Effect.fail(
          new EffectDrizzleQueryError({
            query: "select from workspace reservations",
            params: [],
            cause: new Error("database unavailable"),
          })
        ),
    });

    const error = await Effect.gen(function* () {
      const client = yield* HttpApiTest.groups(WorkspaceAdminApi, [
        "administration",
      ]);
      return yield* client.administration
        .listReservations({ query: {} })
        .pipe(Effect.flip);
    }).pipe(
      Effect.provide(AdminCliAdministrationApiHandlers),
      Effect.provide(DiscountMutationSettlement.Live),
      Effect.provide(UnusedWithdrawalService),
      Effect.provide(GrantedAdministrator),
      Effect.provide(ActorAuthorizedCliRequest),
      Effect.provide(UnusedStandaloneAccessCodeAdministration),
      Effect.provide(ClaimEveryCliMutation),
      Effect.provide(UnusedInvoiceAdministration),
      Effect.provide(UnusedReservationAdministration),
      Effect.provide(UnusedDiscountAdministration),
      Effect.provide(UnusedAdministrationCustomerDirectory),
      Effect.provide(SessionAdministratorAuthentication),
      Effect.provide(failingAdministration),
      Effect.provide(UnusedReservationAccessAdministration),
      Effect.provide(UncheckedCliClientVersion),
      Effect.provide(UnrecordedAdministrationActions),
      Effect.provide(NodeHttpServer.layerHttpServices),
      Effect.scoped,
      Effect.withLogger(capturingLogger),
      Effect.runPromise
    );

    expect(error).toBeInstanceOf(CliServiceUnavailable);
    expect(
      logRecords.some(
        ({ level, text }) =>
          level === "Error" &&
          text.includes("select from workspace reservations")
      )
    ).toBe(true);
  });

  test("lists and opens Team Table reservations for a CLI session", async () => {
    const fixture = loadFixtureReservation("0198-admin-fixture-attention");
    if (!fixture) throw new Error("Missing reservation fixture");
    const listInputs: unknown[] = [];
    const page = {
      items: [],
      page: 1,
      pageCount: 1,
      total: 0,
      dateFilterUnavailable: false,
      dateSortUnavailable: false,
    };
    const administration = Layer.mock(AdministrationService, {
      listReservations: (input) =>
        Effect.sync(() => {
          listInputs.push(input);
          return page;
        }),
      loadCustomerReservations: (input) =>
        Effect.sync(() => {
          listInputs.push(input);
          return page;
        }),
      loadReservation: () =>
        Effect.succeed({
          ...fixture,
          reservation: {
            ...fixture.reservation,
            type: "table",
            typeLabel: "Team Table",
            product: { kind: "table" },
          },
        }),
    });
    const customerId = AdministrationDotyposCustomerId.make("customer-1");

    const [detail] = await callAdministrationApi(
      (client) =>
        Effect.all([
          client.getReservation({
            params: { reservationId: fixture.reservation.id },
          }),
          client.listReservations({ query: { page: 2 } }),
          client.listCustomerReservations({
            params: { customerId },
            query: { page: 3 },
          }),
        ]),
      { administration }
    );

    expect(detail.reservation.type).toBe("table");
    expect(listInputs).toEqual([{ page: 2 }, { customerId, page: 3 }]);
  });

  test("names a pass invoice's product beside the source released dhw versions decode", async () => {
    const detail = invoiceAdministrationDetail({
      source: "pass-purchase",
      passProduct: "unlimited",
      cancellationPlan: {
        customerNotice: "not_owed",
        reservation: "none",
        passStaysActive: "unlimited",
      },
    });
    const invoices = Layer.mock(InvoiceAdministrationService, {
      get: () => Effect.succeed(detail),
      list: () =>
        Effect.succeed({
          items: [detail],
          total: 1,
          page: 1,
          pageSize: 24,
          pageCount: 1,
        }),
    });

    const [read, page] = await Promise.all([
      callAdministrationApi(
        (client) => client.getInvoice({ params: { invoiceId: detail.id } }),
        { invoices }
      ),
      callAdministrationApi((client) => client.listInvoices({ query: {} }), {
        invoices,
      }),
    ]);

    for (const invoice of [read, page.items[0]])
      expect(invoice).toMatchObject({
        source: "legacy",
        passProduct: "unlimited",
      });
    expect(read.cancellationPlan?.passStaysActive).toBe("unlimited");
  });

  test("returns invoice creation defaults", async () => {
    const defaults = {
      currencies: [{ code: "CZK", exponent: 2, name: "Czech koruna" }],
      defaultCurrency: "CZK",
      defaultServiceDate: "2026-10-22",
      defaultDueDate: "2026-11-05",
      suggestedVariableSymbol: "26000001",
    } satisfies Effect.Success<
      ReturnType<InvoiceAdministrationService["Service"]["getCreationDefaults"]>
    >;
    const invoices = Layer.mock(InvoiceAdministrationService, {
      getCreationDefaults: () => Effect.succeed(defaults),
    });

    const result = await callAdministrationApi(
      (client) => client.getInvoiceCreationDefaults({}),
      { invoices }
    );

    expect(result).toEqual(defaults);
  });

  test("previews an invoice with CLI administrator provenance", async () => {
    const pdf = new Uint8Array([37, 80, 68, 70]);
    const previews: unknown[] = [];
    const invoices = Layer.mock(InvoiceAdministrationService, {
      preview: (input, provenance) => {
        previews.push({ input, provenance });
        return Effect.succeed(pdf);
      },
    });

    const result = await callAdministrationApi(
      (client) => client.previewInvoice({ payload: invoicePreviewPayload }),
      { invoices }
    );

    expect(result).toEqual(pdf);
    expect(previews).toEqual([
      {
        input: invoicePreviewPayload,
        provenance: { source: "dhw-cli", administrator: cliAdministrator },
      },
    ]);
  });

  test("previews an invoice from an assistant with the assistant's provenance", async () => {
    const provenances: unknown[] = [];
    const invoices = Layer.mock(InvoiceAdministrationService, {
      preview: (_, provenance) => {
        provenances.push(provenance);
        return Effect.succeed(new Uint8Array([37, 80, 68, 70]));
      },
    });

    await callAdministrationApi(
      (client) => client.previewInvoice({ payload: invoicePreviewPayload }),
      { invoices, channel: assistantChannel }
    );

    expect(provenances).toEqual([
      { source: "assistant", administrator: cliAdministrator },
    ]);
  });

  test.each([
    ["a CLI session", sessionChannel, "dhw-cli"],
    ["an assistant connection", assistantChannel, "assistant"],
  ] as const)(
    "records invoice creation from %s with its channel's provenance",
    async (_, channel, source) => {
      const creations: unknown[] = [];
      const invoices = Layer.mock(InvoiceAdministrationService, {
        create: (input, provenance) => {
          creations.push(provenance);
          return Effect.succeed({
            invoiceId: input.invoiceId,
            invoiceNumber: "WS-FV-2026-000001",
            changed: true,
            needsAttention: false,
          });
        },
      });

      await callAdministrationApi(
        (client) => client.createInvoice({ payload: invoicePreviewPayload }),
        { invoices, channel }
      );

      expect(creations).toEqual([{ source, administrator: cliAdministrator }]);
    }
  );

  test("maps invoice preview validation failures to a rejected mutation", async () => {
    const invoices = Layer.mock(InvoiceAdministrationService, {
      preview: () =>
        Effect.fail(
          new ManualInvoiceValidationError({
            message: "Synthetic invoice validation failure.",
          })
        ),
    });

    const error = await callAdministrationApi(
      (client) =>
        client
          .previewInvoice({ payload: invoicePreviewPayload })
          .pipe(Effect.flip),
      { invoices }
    );

    expect(error).toBeInstanceOf(CliMutationRejected);
  });

  test("maps an in-progress invoice claim for retry without changing provenance", async () => {
    const creations: unknown[] = [];
    const invoiceAdministration = Layer.mock(InvoiceAdministrationService, {
      create: (input, provenance) => {
        creations.push({ input, provenance });
        return creations.length === 1
          ? Effect.fail(
              new InvoiceAdministrationInProgressError({
                invoiceId: input.invoiceId,
                message: "The invoice is still being created.",
              })
            )
          : Effect.succeed({
              invoiceId: input.invoiceId,
              invoiceNumber: "WS-FV-2026-000001",
              changed: true,
              needsAttention: false,
            });
      },
    });
    const payload = {
      invoiceId: "01980000-0000-7000-8000-000000000009",
      customer: {
        kind: "new" as const,
        details: {
          kind: "person" as const,
          email: testEmailAddress("synthetic"),
          firstName: "Synthetic",
          lastName: "Customer",
          address: {
            line1: "Test street 1",
            city: "Prague",
            postalCode: "100 00",
            country: "CZ",
          },
        },
      },
      locale: "cs-CZ" as const,
      serviceDate: "2026-08-10",
      payment: { status: "due" as const, date: "2026-08-24" },
      currency: "CZK",
      lines: [{ description: "Space rental", price: "1000" }],
    };

    const result = await Effect.gen(function* () {
      const client = yield* HttpApiTest.groups(WorkspaceAdminApi, [
        "administration",
      ]);
      const pending = yield* client.administration
        .createInvoice({ payload })
        .pipe(Effect.flip);
      const created = yield* client.administration.createInvoice({ payload });
      return { created, pending };
    }).pipe(
      Effect.provide(AdminCliAdministrationApiHandlers),
      Effect.provide(DiscountMutationSettlement.Live),
      Effect.provide(UnusedWithdrawalService),
      Effect.provide(GrantedAdministrator),
      Effect.provide(ActorAuthorizedCliRequest),
      Effect.provide(invoiceAdministration),
      Effect.provide(ClaimEveryCliMutation),
      Effect.provide(UnusedAdministrationService),
      Effect.provide(UnusedReservationAdministration),
      Effect.provide(UnusedReservationAccessAdministration),
      Effect.provide(UnusedDiscountAdministration),
      Effect.provide(UnusedAdministrationCustomerDirectory),
      Effect.provide(UnusedStandaloneAccessCodeAdministration),
      Effect.provide(SessionAdministratorAuthentication),
      Effect.provide(CliClientCompatibilityLive),
      Effect.provide(UnrecordedAdministrationActions),
      Effect.provide(NodeHttpServer.layerHttpServices),
      Effect.scoped,
      Effect.runPromise
    );

    expect(result.pending).toBeInstanceOf(CliMutationInProgress);
    expect(result.pending.requestId).toBe(payload.invoiceId);
    expect(result.created.invoiceId).toBe(payload.invoiceId);
    expect(creations).toEqual([
      {
        input: payload,
        provenance: { source: "dhw-cli", administrator: cliAdministrator },
      },
      {
        input: payload,
        provenance: { source: "dhw-cli", administrator: cliAdministrator },
      },
    ]);
  });

  test("bounds unauthenticated authentication starts before database writes", async () => {
    const challenge = Schema.decodeUnknownSync(CliAuthenticationChallenge)(
      "h".repeat(43)
    );
    const code = Schema.decodeUnknownSync(CliAuthenticationCode)(
      "c".repeat(43)
    );
    let starts = 0;
    let admissionChecks = 0;
    const authentication = Layer.mock(CliAuthentication, {
      start: () =>
        Effect.sync(() => {
          starts += 1;
          return {
            code,
            approvalPath: `/admin/cli/authenticate?code=${code}`,
            expiresAt: "2026-08-10T10:00:00.000Z",
          };
        }),
    });
    const admission = Layer.succeed(CliAuthenticationAdmission, {
      isStartAllowed: Effect.sync(() => {
        admissionChecks += 1;
        return admissionChecks <= 10;
      }),
    });

    const results = await Effect.gen(function* () {
      const client = yield* HttpApiTest.groups(WorkspaceAdminApi, ["cli"]);
      return yield* Effect.forEach(
        Array.from({ length: 11 }),
        () =>
          client.cli
            .startAuthentication({
              payload: {
                challenge,
                clientName: "rate limit test",
                cliVersion: "1.0.0",
                buildTarget: "development",
              },
            })
            .pipe(Effect.result),
        { concurrency: 1 }
      );
    }).pipe(
      Effect.provide(AdminCliApiHandlers),
      Effect.provide(AuthorizedCliRequest),
      Effect.provide(admission),
      Effect.provide(authentication),
      Effect.provide(CliClientCompatibilityLive),
      Effect.provide(UnrecordedAdministrationActions),
      Effect.provide(NodeHttpServer.layerHttpServices),
      Effect.scoped,
      Effect.runPromise
    );

    expect(results.filter(Result.isFailure)).toHaveLength(1);
    expect(starts).toBe(10);
  });

  test("returns safe access metadata and maps invalid recovery", async () => {
    const instant = Temporal.Instant.from("2026-08-10T10:00:00Z");
    const requestId = Schema.decodeUnknownSync(CliMutationRequestId)(
      "01980000-0000-7000-8000-000000000020"
    );
    const rejectedRequestId = Schema.decodeUnknownSync(CliMutationRequestId)(
      "01980000-0000-7000-8000-000000000021"
    );
    const grant = {
      id: reservationAccessGrantIdSchema.make("access-1"),
      reservationId: "reservation-1",
      provider: "igloohome",
      credentialType: "algopin-hourly",
      deviceId: "EK1X16f8898a",
      state: "issued" as const,
      providerCredentialId: "pin-1",
      accessName: "Deskohub reservation-1",
      accessStartsAt: instant,
      accessEndsAt: instant,
      provisioningStartedAt: instant,
      issuedAt: instant,
      failedAt: null,
      failureCode: null,
      createdAt: instant,
      updatedAt: instant,
    } satisfies ReservationAccessGrant;
    const domainInputs: Array<
      Parameters<ReservationAccessAdministration["Service"]["mutate"]>[0]
    > = [];
    const reservationAccess = Layer.succeed(ReservationAccessAdministration, {
      mutate: (input) => {
        domainInputs.push(input);
        return input.kind === "retry-failed"
          ? Effect.succeed(grant)
          : Effect.fail(
              new ReservationAccessAdministrationError({
                reason: "invalid_state",
                message: "Only uncertain access can be reconciled.",
              })
            );
      },
      resumeInterruptedMutation: () => Effect.succeed(grant),
    });
    const ledger = recordingRequestLedger();
    const result = await Effect.gen(function* () {
      const client = yield* HttpApiTest.groups(WorkspaceAdminApi, [
        "administration",
      ]);
      const recovered = yield* client.administration.mutateReservationAccess({
        params: { reservationId: grant.reservationId },
        payload: { requestId, mutation: { kind: "retry-failed" } },
      });
      const rejected = yield* client.administration
        .mutateReservationAccess({
          params: { reservationId: grant.reservationId },
          payload: {
            requestId: rejectedRequestId,
            mutation: {
              kind: "confirm-provider-credential-removed",
              providerCredentialRemoved: true,
            },
          },
        })
        .pipe(Effect.flip);
      return { recovered, rejected };
    }).pipe(
      Effect.provide(AdminCliAdministrationApiHandlers),
      Effect.provide(DiscountMutationSettlement.Live),
      Effect.provide(UnusedWithdrawalService),
      Effect.provide(GrantedAdministrator),
      Effect.provide(AuthorizedCliRequest),
      Effect.provide(ledger.layer),
      Effect.provide(UnusedInvoiceAdministration),
      Effect.provide(UnusedStandaloneAccessCodeAdministration),
      Effect.provide(UnusedReservationAdministration),
      Effect.provide(UnusedDiscountAdministration),
      Effect.provide(UnusedAdministrationCustomerDirectory),
      Effect.provide(SessionAdministratorAuthentication),
      Effect.provide(Layer.mock(AdministrationService, {})),
      Effect.provide(reservationAccess),
      Effect.provide(CliClientCompatibilityLive),
      Effect.provide(UnrecordedAdministrationActions),
      Effect.provide(NodeHttpServer.layerHttpServices),
      Effect.scoped,
      Effect.runPromise
    );

    expect(result.recovered.state).toBe("issued");
    expect(result.recovered.accessName).toBe("Deskohub reservation-1");
    expect("accessCode" in result.recovered).toBe(false);
    expect(result.rejected).toBeInstanceOf(CliMutationRejected);
    expect(domainInputs).toEqual([
      { reservationId: grant.reservationId, kind: "retry-failed" },
      {
        reservationId: grant.reservationId,
        kind: "confirm-provider-credential-removed",
        providerCredentialRemoved: true,
      },
    ]);
    expect(ledger.requests).toHaveLength(2);
    expect(ledger.requests[0]).toMatchObject({
      requestId,
      mutation: {
        kind: "reservation-access",
        reservationId: grant.reservationId,
        mutation: { kind: "retry-failed" },
      },
      inProgressMessage:
        "This reservation access mutation is still being applied. Retrying with the same request identifier is safe.",
    });
    expect(ledger.requests[0]?.recovery).toBe(reservationAccessRecovery);
    expect(ledger.requests[0]?.resume).toBeDefined();
    expect(ledger.requests[1]?.recovery).toBe(reservationAccessRecovery);
    expect(ledger.requests[1]?.resume).toBeDefined();
  });

  test("scopes every session control operation to the authenticated session owner", async () => {
    const ownedSessionId = Schema.decodeUnknownSync(CliSessionId)(
      "01980000-0000-7000-8000-000000000001"
    );
    const foreignSessionId = Schema.decodeUnknownSync(CliSessionId)(
      "01980000-0000-7000-8000-000000000002"
    );
    const unknownSessionId = Schema.decodeUnknownSync(CliSessionId)(
      "01980000-0000-7000-8000-000000000003"
    );
    const calls: Array<readonly [string, unknown]> = [];
    const record = <A>(name: string, input: A) =>
      Effect.sync(() => {
        calls.push([name, input]);
      });
    const authentication = Layer.mock(CliAuthentication, {
      sessionAdministrator: () => Effect.succeed(cliAdministrator),
      listSessions: (owner) =>
        record("listSessions", owner).pipe(
          Effect.as([
            {
              ...session,
              ...cliAdministratorApprover,
              id: CliSessionId.make(session.id),
              revokedAt: null,
              status: "active" as const,
            },
          ])
        ),
      renameSession: (input) =>
        record("renameSession", input).pipe(
          Effect.as(input.sessionId === ownedSessionId)
        ),
      revoke: (input) =>
        record("revokeSession", input).pipe(
          Effect.as(input.sessionId === ownedSessionId)
        ),
    });

    const result = await Effect.gen(function* () {
      const client = yield* HttpApiTest.groups(WorkspaceAdminApi, [
        "administration",
      ]);
      const sessions = yield* client.administration.listSessions({});
      const renamed = yield* client.administration.renameSession({
        params: { sessionId: ownedSessionId },
        payload: { clientName: "Alice laptop" },
      });
      const foreignRename = yield* client.administration
        .renameSession({
          params: { sessionId: foreignSessionId },
          payload: { clientName: "Stolen label" },
        })
        .pipe(Effect.flip);
      const unknownRename = yield* client.administration
        .renameSession({
          params: { sessionId: unknownSessionId },
          payload: { clientName: "Nobody" },
        })
        .pipe(Effect.flip);
      const revoked = yield* client.administration.revokeSession({
        params: { sessionId: ownedSessionId },
      });
      const foreignRevoke = yield* client.administration.revokeSession({
        params: { sessionId: foreignSessionId },
      });
      const unknownRevoke = yield* client.administration.revokeSession({
        params: { sessionId: unknownSessionId },
      });
      return {
        foreignRename,
        foreignRevoke,
        renamed,
        revoked,
        sessions,
        unknownRename,
        unknownRevoke,
      };
    }).pipe(
      Effect.provide(AdminCliAdministrationApiHandlers),
      Effect.provide(DiscountMutationSettlement.Live),
      Effect.provide(UnusedWithdrawalService),
      Effect.provide(GrantedAdministrator),
      Effect.provide(ActorAuthorizedCliRequest),
      Effect.provide(authentication),
      Effect.provide(Layer.mock(AdministrationService, {})),
      Effect.provide(UnusedReservationAdministration),
      Effect.provide(UnusedReservationAccessAdministration),
      Effect.provide(UnusedDiscountAdministration),
      Effect.provide(UnusedAdministrationCustomerDirectory),
      Effect.provide(UnusedInvoiceAdministration),
      Effect.provide(UnusedStandaloneAccessCodeAdministration),
      Effect.provide(ClaimEveryCliMutation),
      Effect.provide(CliClientCompatibilityLive),
      Effect.provide(UnrecordedAdministrationActions),
      Effect.provide(NodeHttpServer.layerHttpServices),
      Effect.scoped,
      Effect.runPromise
    );

    expect(result.sessions).toEqual([
      { ...session, ...cliAdministratorApprover, revokedAt: null },
    ]);
    expect(result.renamed).toEqual({ changed: true });
    expect(result.revoked).toEqual({ changed: true });
    expect(result.foreignRename).toBeInstanceOf(CliResourceNotFound);
    expect(result.unknownRename).toBeInstanceOf(CliResourceNotFound);
    expect(result.foreignRevoke).toEqual({ changed: false });
    expect(result.unknownRevoke).toEqual({ changed: false });
    expect(calls).toEqual([
      ["listSessions", cliAdministrator.accountId],
      [
        "renameSession",
        {
          owner: cliAdministrator.accountId,
          sessionId: ownedSessionId,
          clientName: "Alice laptop",
        },
      ],
      [
        "renameSession",
        {
          owner: cliAdministrator.accountId,
          sessionId: foreignSessionId,
          clientName: "Stolen label",
        },
      ],
      [
        "renameSession",
        {
          owner: cliAdministrator.accountId,
          sessionId: unknownSessionId,
          clientName: "Nobody",
        },
      ],
      [
        "revokeSession",
        { owner: cliAdministrator.accountId, sessionId: ownedSessionId },
      ],
      [
        "revokeSession",
        { owner: cliAdministrator.accountId, sessionId: foreignSessionId },
      ],
      [
        "revokeSession",
        { owner: cliAdministrator.accountId, sessionId: unknownSessionId },
      ],
    ]);
  });

  test("fails session control closed without touching the service when the session's administrator can't be resolved", async () => {
    let serviceCalls = 0;
    const authentication = Layer.mock(CliAuthentication, {
      authenticateSession: () =>
        Effect.succeed({ ...session, id: CliSessionId.make(session.id) }),
      sessionAdministrator: () =>
        Effect.fail(
          new CliSessionUnauthorized({ message: "No approving administrator." })
        ),
      listSessions: () =>
        Effect.sync(() => {
          serviceCalls += 1;
          return [];
        }),
      renameSession: () =>
        Effect.sync(() => {
          serviceCalls += 1;
          return true;
        }),
      revoke: () =>
        Effect.sync(() => {
          serviceCalls += 1;
          return true;
        }),
    });
    const sessionId = Schema.decodeUnknownSync(CliSessionId)(
      "01980000-0000-7000-8000-000000000004"
    );

    const result = await Effect.gen(function* () {
      const client = yield* HttpApiTest.groups(WorkspaceAdminApi, [
        "administration",
      ]);
      const sessions = yield* client.administration
        .listSessions({})
        .pipe(Effect.flip);
      const renamed = yield* client.administration
        .renameSession({
          params: { sessionId },
          payload: { clientName: "Legacy" },
        })
        .pipe(Effect.flip);
      const revoked = yield* client.administration
        .revokeSession({ params: { sessionId } })
        .pipe(Effect.flip);
      return { renamed, revoked, sessions };
    }).pipe(
      Effect.provide(AdminCliAdministrationApiHandlers),
      Effect.provide(DiscountMutationSettlement.Live),
      Effect.provide(UnusedWithdrawalService),
      Effect.provide(GrantedAdministrator),
      Effect.provide(
        Layer.mergeAll(
          CliSessionAdministrationAuthenticationLive,
          UnusedCliSessionAuthentication
        )
      ),
      Effect.provide(authentication),
      Effect.provide(Layer.mock(AdministrationService, {})),
      Effect.provide(UnusedReservationAdministration),
      Effect.provide(UnusedReservationAccessAdministration),
      Effect.provide(UnusedDiscountAdministration),
      Effect.provide(UnusedAdministrationCustomerDirectory),
      Effect.provide(UnusedInvoiceAdministration),
      Effect.provide(UnusedStandaloneAccessCodeAdministration),
      Effect.provide(ClaimEveryCliMutation),
      Effect.provide(CliClientCompatibilityLive),
      Effect.provide(UnrecordedAdministrationActions),
      Effect.provide(NodeHttpServer.layerHttpServices),
      Effect.scoped,
      Effect.runPromise
    );

    expect(result.sessions).toBeInstanceOf(CliSessionUnauthorized);
    expect(result.renamed).toBeInstanceOf(CliSessionUnauthorized);
    expect(result.revoked).toBeInstanceOf(CliSessionUnauthorized);
    expect(serviceCalls).toBe(0);
  });

  test("records the discount mutation request and maps domain conflicts", async () => {
    const discountId = Schema.decodeUnknownSync(AdministrationStoredDiscountId)(
      "01980000-0000-7000-8000-000000000001"
    );
    const requestId = Schema.decodeUnknownSync(CliMutationRequestId)(
      "01980000-0000-7000-8000-000000000010"
    );
    const mutation = { kind: "delete-discount" as const, id: discountId };
    const ledger = recordingRequestLedger();
    const domainInputs: Array<{ readonly id: AdministrationStoredDiscountId }> =
      [];
    const discounts = Layer.mock(DiscountAdministration, {
      deleteDiscount: (input) =>
        Effect.sync(() => domainInputs.push(input)).pipe(
          Effect.andThen(
            new DiscountAdminConflictError({
              reason: "discount-referenced",
              message: "This discount is still referenced.",
            })
          )
        ),
    });

    const error = await Effect.gen(function* () {
      const client = yield* HttpApiTest.groups(WorkspaceAdminApi, [
        "administration",
      ]);
      return yield* client.administration
        .mutateDiscounts({ payload: { requestId, mutation } })
        .pipe(Effect.flip);
    }).pipe(
      Effect.provide(AdminCliAdministrationApiHandlers),
      Effect.provide(DiscountMutationSettlement.Live),
      Effect.provide(UnusedWithdrawalService),
      Effect.provide(GrantedAdministrator),
      Effect.provide(AuthorizedCliRequest),
      Effect.provide(ledger.layer),
      Effect.provide(UnusedInvoiceAdministration),
      Effect.provide(UnusedStandaloneAccessCodeAdministration),
      Effect.provide(UnusedReservationAdministration),
      Effect.provide(discounts),
      Effect.provide(UnusedAdministrationCustomerDirectory),
      Effect.provide(SessionAdministratorAuthentication),
      Effect.provide(Layer.mock(AdministrationService, {})),
      Effect.provide(UnusedReservationAccessAdministration),
      Effect.provide(UncheckedCliClientVersion),
      Effect.provide(UnrecordedAdministrationActions),
      Effect.provide(NodeHttpServer.layerHttpServices),
      Effect.scoped,
      Effect.runPromise
    );

    expect(error).toBeInstanceOf(CliMutationRejected);
    expect(domainInputs).toEqual([{ id: discountId }]);
    expect(ledger.requests).toHaveLength(1);
    expect(ledger.requests[0]).toMatchObject({
      requestId,
      mutation,
      recovery: discountMutationRecovery,
    });
  });

  test("replaces only the reservation targets of a discount for every channel", async () => {
    const scopes: unknown[] = [];
    const discounts = Layer.mock(DiscountAdministration, {
      updateDiscount: (_input, scope) =>
        Effect.sync(() => {
          scopes.push(scope);
        }),
    });
    const payload = {
      requestId: CliMutationRequestId.make(
        "01980000-0000-7000-8000-000000000012"
      ),
      mutation: {
        kind: "update-discount",
        discount: {
          id: AdministrationStoredDiscountId.make(
            "01980000-0000-7000-8000-000000000001"
          ),
          labels: { "cs-CZ": "Léto", "en-US": "Summer" },
          adjustment: { kind: "percentage", basisPoints: 1000 },
          products: [{ kind: "cowork" }],
        },
      },
    } as const;

    for (const channel of [sessionChannel, assistantChannel]) {
      await callAdministrationApi(
        (client) => client.mutateDiscounts({ payload }),
        { discounts, channel }
      );
    }

    expect(scopes).toEqual(["reservations", "reservations"]);
  });

  test("passes a code update's service dates through and rejects ones the service refuses", async () => {
    const requestId = Schema.decodeUnknownSync(CliMutationRequestId)(
      "01980000-0000-7000-8000-000000000011"
    );
    const updates: unknown[] = [];
    const discounts = Layer.mock(DiscountAdministration, {
      updateCode: (input) =>
        Effect.sync(() => updates.push(input)).pipe(
          Effect.andThen(
            new DiscountAdminServiceDatesError({
              message: "serviceDateUntil must not be before serviceDateFrom",
            })
          )
        ),
    });
    const serviceDates = {
      serviceDateFrom: "2026-07-01",
      serviceDateUntil: "2026-07-31",
    };

    const error = await callAdministrationApi(
      (client) =>
        client
          .mutateDiscounts({
            payload: {
              requestId,
              mutation: {
                kind: "update-code",
                code: Schema.decodeUnknownSync(
                  AdministrationDiscountCodeUpdateInput
                )({
                  id: "01980000-0000-7000-8000-000000000002",
                  discountId: "01980000-0000-7000-8000-000000000001",
                  code: "SUMMER10",
                  enabled: true,
                  validFrom: null,
                  validUntil: null,
                  maxUses: null,
                  ...serviceDates,
                }),
              },
            },
          })
          .pipe(Effect.flip),
      { discounts }
    );

    expect(error).toBeInstanceOf(CliMutationRejected);
    expect(updates).toEqual([expect.objectContaining(serviceDates)]);
  });
});

// Reservation cancellations complete in a transaction; no statement reaches
// Postgres.
const recordingDatabase = await makeRecordingWorkspaceDatabase();

describe("invoice cancellation and archive endpoints", () => {
  const invoiceId = AdministrationInvoiceId.make(
    "01980000-0000-7000-8000-0000000000a1"
  );
  const notices = {
    customer: "failed",
    internal: "accepted",
    needsAttention: true,
  } as const;
  const cancellation = {
    cancelledAt: "2026-11-15T10:00:00Z",
    cause: "invoice_cancellation",
    source: "dhw-cli",
    actor: cliAdministrator.email,
    correctiveDocumentNumber: "WS-OD-2026-000001",
    correctiveDocumentIssuedAt: "2026-11-15T10:00:00Z",
    correctiveDocumentPdfUrl: administrationHref(
      "/[locale]/admin/invoices/[invoiceId]/corrective-document",
      { invoiceId }
    ),
    notices,
  } as const;
  const dhwActor = { source: "dhw-cli", administrator: cliAdministrator };
  const invoicesWith = (
    service: Partial<InvoiceAdministrationService["Service"]>
  ) =>
    Layer.mock(InvoiceAdministrationService, {
      ...service,
    });

  test("decodes the include-archived flag from the list query", async () => {
    const queries: unknown[] = [];
    const invoices = invoicesWith({
      list: (query) => {
        queries.push(query);
        return Effect.succeed({
          items: [],
          total: 0,
          page: 1,
          pageSize: 50,
          pageCount: 1,
        });
      },
    });

    await callAdministrationApi(
      (client) =>
        Effect.all([
          client.listInvoices({ query: { includeArchived: true } }),
          client.listInvoices({ query: { includeArchived: false } }),
          client.listInvoices({ query: {} }),
        ]),
      { invoices }
    );

    expect(queries).toEqual([
      { includeArchived: true },
      { includeArchived: false },
      {},
    ]);
  });

  test("encodes pass invoices for clients of the existing v1 invoice schema", async () => {
    const invoices = invoicesWith({
      list: () =>
        Effect.succeed({
          items: [
            {
              id: invoiceId,
              invoiceNumber: "WS-2026-000001",
              issuedAt: "2026-11-15T10:00:00Z",
              customerId:
                AdministrationDotyposCustomerId.make("synthetic-buyer"),
              customerName: "Synthetic buyer",
              reservationId: null,
              total: "1150",
              currency: "CZK",
              paymentStatus: "paid",
              source: "pass-purchase",
              actor: null,
              delivery: { customer: "accepted", internal: "accepted" },
              needsAttention: false,
              cancellation: null,
              archivedAt: null,
              replacesInvoiceId: null,
              replacedByInvoiceId: null,
            },
          ],
          total: 1,
          page: 1,
          pageSize: 50,
          pageCount: 1,
        }),
    });

    const result = await callAdministrationApi(
      (client) => client.listInvoices({ query: {} }),
      { invoices }
    );

    expect(result.items.map(({ source }) => source)).toEqual(["legacy"]);
  });

  test("cancels an invoice as the caller with the confirmations sent", async () => {
    const cancellations: unknown[] = [];
    const result = {
      invoiceId,
      outcome: "cancelled",
      cancellation,
      reservation: {
        reservationId: AdministrationWorkspaceReservationId.make(
          "01980000-0000-7000-8000-0000000000a2"
        ),
        outcome: "cancelled",
        email: "sent",
      },
    } as const;
    const invoices = invoicesWith({
      cancel: (input) => {
        cancellations.push(input);
        return Effect.succeed(result);
      },
    });
    const reservation = {
      sendCancellationEmail: false,
    };

    const responses = await callAdministrationApi(
      (client) =>
        Effect.all([
          client.cancelInvoice({
            params: { invoiceId },
            payload: {
              confirmedCustomerNotice: true,
              eventDate: "2026-12-31",
              reservation,
            },
          }),
          client.cancelInvoice({
            params: { invoiceId },
            payload: { confirmedCustomerNotice: false },
          }),
        ]),
      { invoices }
    );

    expect(responses).toEqual([result, result]);
    expect(cancellations).toEqual([
      {
        invoiceId,
        actor: dhwActor,
        confirmedCustomerNotice: true,
        eventDate: "2026-12-31",
        reservation,
      },
      { invoiceId, actor: dhwActor, confirmedCustomerNotice: false },
    ]);
  });

  test("maps each invoice cancellation failure to a typed error with its code", async () => {
    const failures = [
      new InvoiceAdministrationNotFoundError({ invoiceId }),
      ...(
        [
          "not_found",
          "reservation_confirmation_required",
          "confirmation_stale",
          "reservation_cancellation_in_progress",
          "event_date_in_future",
          "event_date_before_invoice",
          "document_unavailable",
          "persistence_failed",
        ] as const
      ).map(
        (code) =>
          new InvoiceCancellationError({
            code,
            invoiceId: null,
            message: `Synthetic ${code} failure`,
          })
      ),
      new ReservationAdministrationError({
        code: "not_cancellable",
        reason: "confirmation_stale",
        message: "Synthetic stale reservation confirmation",
      }),
      new ReservationAdministrationError({
        code: "not_cancellable",
        reason: "late_payment_recovery_in_progress",
        message: "Synthetic running late-payment recovery",
      }),
      new ReservationAdministrationError({
        code: "cancellation_failed",
        reason: "dotypos_failed",
        message: "Synthetic provider failure",
      }),
    ];
    let attempt = 0;
    const invoices = invoicesWith({
      cancel: () => {
        const failure = failures[attempt++];
        if (!failure) throw new Error("Unexpected invoice cancel attempt");
        return Effect.fail(failure);
      },
    });

    const errors = await callAdministrationApi(
      (client) =>
        Effect.forEach(failures, () =>
          client
            .cancelInvoice({
              params: { invoiceId },
              payload: { confirmedCustomerNotice: true },
            })
            .pipe(Effect.flip)
        ),
      { invoices }
    );

    expect(
      errors.map((error) => [
        error._tag,
        "code" in error ? (error.code ?? null) : null,
      ])
    ).toEqual([
      ["CliResourceNotFound", null],
      ["CliResourceNotFound", null],
      ["CliMutationRejected", "reservation_confirmation_required"],
      ["CliMutationRejected", "confirmation_stale"],
      ["CliMutationRejected", "reservation_cancellation_in_progress"],
      ["CliMutationRejected", "event_date_in_future"],
      ["CliMutationRejected", "event_date_before_invoice"],
      ["CliServiceUnavailable", "document_unavailable"],
      ["CliServiceUnavailable", null],
      ["CliMutationRejected", "confirmation_stale"],
      ["CliMutationRejected", "late_payment_recovery_in_progress"],
      ["CliServiceUnavailable", null],
    ]);
    expect(errors[2]).toMatchObject({
      message: "Synthetic reservation_confirmation_required failure",
    });
    expect(errors[9]).toMatchObject({
      message: "Synthetic stale reservation confirmation",
    });
  });

  test("credits an invoice with an optional eventDate and maps event-date rejections", async () => {
    const credits: unknown[] = [];
    const partialCredit = {
      id: "01980000-0000-7000-8000-0000000000c1",
      documentNumber: "WS-OD-2026-000009",
      issuedAt: "2027-01-04T09:00:00Z",
      creditedAmount: "200.00",
      currency: "CZK",
      cause: "partial_credit",
      source: "dhw-cli",
      actor: cancellation.actor,
      pdfUrl: administrationHref(
        "/[locale]/admin/invoices/[invoiceId]/partial-credits/[creditNoteId]",
        { invoiceId, creditNoteId: "01980000-0000-7000-8000-0000000000c1" }
      ),
      notices: {
        customer: "accepted",
        internal: "accepted",
        needsAttention: false,
      },
    } as const;
    const invoices = invoicesWith({
      credit: (input) => {
        credits.push(input);
        if (input.eventDate === "2027-01-05") {
          return Effect.fail(
            new InvoiceCancellationError({
              code: "event_date_in_future",
              invoiceId: null,
              message: "Future event date",
            })
          );
        }
        if (input.eventDate === "2026-11-30") {
          return Effect.fail(
            new InvoiceCancellationError({
              code: "event_date_before_invoice",
              invoiceId: null,
              message: "Before invoice issue date",
            })
          );
        }
        return Effect.succeed({
          invoiceId,
          outcome: "credited",
          partialCredit,
        });
      },
    });

    const requestId1 = "01980000-0000-7000-8000-0000000000e1";
    const requestId2 = "01980000-0000-7000-8000-0000000000e2";
    const requestId3 = "01980000-0000-7000-8000-0000000000e3";

    const ok = await callAdministrationApi(
      (client) =>
        client.creditInvoice({
          params: { invoiceId },
          payload: {
            amount: "200.00",
            confirmedCustomerNotice: true,
            eventDate: "2026-12-31",
            requestId: requestId1,
          },
        }),
      { invoices }
    );
    expect(ok.outcome).toBe("credited");
    expect(credits[0]).toMatchObject({
      invoiceId,
      amount: "200.00",
      confirmedCustomerNotice: true,
      eventDate: "2026-12-31",
      requestId: requestId1,
    });

    const rejected = await callAdministrationApi(
      (client) =>
        Effect.all([
          client
            .creditInvoice({
              params: { invoiceId },
              payload: {
                amount: "200.00",
                confirmedCustomerNotice: false,
                eventDate: "2027-01-05",
                requestId: requestId2,
              },
            })
            .pipe(Effect.flip),
          client
            .creditInvoice({
              params: { invoiceId },
              payload: {
                amount: "200.00",
                confirmedCustomerNotice: false,
                eventDate: "2026-11-30",
                requestId: requestId3,
              },
            })
            .pipe(Effect.flip),
        ]),
      { invoices }
    );
    expect(
      rejected.map((error) => [error._tag, "code" in error ? error.code : null])
    ).toEqual([
      ["CliMutationRejected", "event_date_in_future"],
      ["CliMutationRejected", "event_date_before_invoice"],
    ]);
  });

  test("archives an invoice as the caller and refuses an uncancelled one", async () => {
    const archives: unknown[] = [];
    const outcomes = [
      Effect.succeed({
        invoiceId,
        archivedAt: "2026-11-15T11:00:00Z",
        changed: true,
      }),
      Effect.fail(
        new InvoiceArchiveError({
          code: "not_cancelled",
          invoiceId: invoiceIdSchema.make(invoiceId),
          message: "Only a cancelled invoice can be archived.",
        })
      ),
      Effect.fail(new InvoiceAdministrationNotFoundError({ invoiceId })),
    ];
    const invoices = invoicesWith({
      archive: (input) => {
        archives.push(input);
        const outcome = outcomes[archives.length - 1];
        if (!outcome) throw new Error("Unexpected invoice archive attempt");
        return outcome;
      },
    });

    const [archived, ...errors] = await callAdministrationApi(
      (client) =>
        Effect.all([
          client.archiveInvoice({ params: { invoiceId } }),
          client.archiveInvoice({ params: { invoiceId } }).pipe(Effect.flip),
          client.archiveInvoice({ params: { invoiceId } }).pipe(Effect.flip),
        ]),
      { invoices }
    );

    expect(archived).toEqual({
      invoiceId,
      archivedAt: "2026-11-15T11:00:00Z",
      changed: true,
    });
    expect(archives).toEqual([
      { invoiceId, actor: dhwActor },
      { invoiceId, actor: dhwActor },
      { invoiceId, actor: dhwActor },
    ]);
    expect(errors[0]).toBeInstanceOf(CliMutationRejected);
    expect(errors[0]).toMatchObject({
      code: "not_cancelled",
      message: "Only a cancelled invoice can be archived.",
    });
    expect(errors[1]).toBeInstanceOf(CliResourceNotFound);
  });

  test("marks an invoice as paid as the caller and answers refusals with their code", async () => {
    const payments: unknown[] = [];
    const paidOn = plainDateStringSchema.make("2026-11-15");
    const outcomes = [
      Effect.succeed({ invoiceId, paidOn, changed: true }),
      Effect.fail(
        new InvoicePaymentError({
          code: "already_paid",
          invoiceId: invoiceIdSchema.make(invoiceId),
          message: "The invoice is already paid.",
        })
      ),
      Effect.fail(new InvoiceAdministrationNotFoundError({ invoiceId })),
    ];
    const invoices = invoicesWith({
      markPaid: (input) => {
        payments.push(input);
        const outcome = outcomes[payments.length - 1];
        if (!outcome) throw new Error("Unexpected invoice payment");
        return outcome;
      },
    });
    const request = { params: { invoiceId }, payload: { paidOn } };

    const [paid, refused, missing] = await callAdministrationApi(
      (client) =>
        Effect.all([
          client.markInvoicePaid(request),
          client.markInvoicePaid(request).pipe(Effect.flip),
          client.markInvoicePaid(request).pipe(Effect.flip),
        ]),
      { invoices }
    );

    expect(paid).toEqual({ invoiceId, paidOn, changed: true });
    expect(payments[0]).toEqual({ invoiceId, paidOn, actor: dhwActor });
    expect(refused).toBeInstanceOf(CliMutationRejected);
    expect(refused).toMatchObject({ code: "already_paid" });
    expect(missing).toBeInstanceOf(CliResourceNotFound);
  });

  test("downloads the corrective document of an archived invoice", async () => {
    const pdf = new Uint8Array([37, 80, 68, 70]);
    const reads: unknown[] = [];
    const outcomes = [
      Effect.succeed({ bytes: pdf, fileName: "WS-OD-2026-000001.pdf" }),
      Effect.fail(new InvoiceAdministrationNotFoundError({ invoiceId })),
      Effect.fail(
        new InvoiceCancellationError({
          code: "document_unavailable",
          invoiceId: null,
          message: "Synthetic decryption failure",
        })
      ),
    ];
    const invoices = invoicesWith({
      getCorrectiveDocumentPdf: (id, scope) => {
        reads.push({ id, scope });
        const outcome = outcomes[reads.length - 1];
        if (!outcome) throw new Error("Unexpected corrective document read");
        return outcome;
      },
    });
    const download = (client: AdministrationClient) =>
      client.getInvoiceCorrectiveDocumentPdf({ params: { invoiceId } });

    const [bytes, ...errors] = await callAdministrationApi(
      (client) =>
        Effect.all([
          download(client),
          download(client).pipe(Effect.flip),
          download(client).pipe(Effect.flip),
        ]),
      { invoices }
    );

    expect(bytes).toEqual(pdf);
    expect(reads).toEqual(
      Array.from({ length: 3 }, () => ({
        id: invoiceId,
        scope: { includeArchived: true },
      }))
    );
    expect(errors[0]).toBeInstanceOf(CliResourceNotFound);
    expect(errors[1]).toBeInstanceOf(CliServiceUnavailable);
    expect(errors[1]).toMatchObject({ code: "document_unavailable" });
  });

  test("tells a client that the provider already accepted the invoice email", async () => {
    const refusal = new InvoiceEmailAlreadyAcceptedError({
      invoiceId,
      message: "Synthetic explanation",
    });

    const error = await callAdministrationApi(
      (client) =>
        client.resendInvoice({ params: { invoiceId } }).pipe(Effect.flip),
      { invoices: invoicesWith({ retry: () => Effect.fail(refusal) }) }
    );

    expect(error).toBeInstanceOf(CliMutationRejected);
    expect(error).toMatchObject({
      code: "email_already_accepted",
      message: refusal.message,
    });
  });

  test("answers a cancelled invoice's resend with the notices it retried, without the Admin UI's reservation", async () => {
    const invoices = invoicesWith({
      retry: () =>
        Effect.succeed({
          invoiceId,
          changed: true,
          needsAttention: true,
          notices,
          reservationId: AdministrationWorkspaceReservationId.make(
            "01980000-0000-7000-8000-00000000abcd"
          ),
        }),
    });

    const result = await callAdministrationApi(
      (client) => client.resendInvoice({ params: { invoiceId } }),
      { invoices }
    );

    expect(result).toEqual({
      invoiceId,
      changed: true,
      needsAttention: true,
      notices,
    });
  });
});

describe("customer and reservation administration endpoints", () => {
  const instant = (value: string) => Temporal.Instant.from(value);

  test("returns the customer's reservation claims with API timestamps", async () => {
    const customerId = AdministrationDotyposCustomerId.make("dotypos-customer");
    const activity = {
      reservations: [],
      reservationHistoryTruncated: false,
      transactions: [],
      transactionHistoryTruncated: false,
      stats: {
        reservationCount: 0,
        favoriteProduct: null,
        favoriteReservationProduct: null,
        revenue: [],
        discountSavings: [],
      },
      marketingConsent: null,
    };
    const profileRequests: unknown[] = [];
    const profile = adminCustomerProfile({
      codes: [
        adminCustomerCode(),
        adminCustomerCode({
          validFrom: null,
          validUntil: null,
          serviceDateFrom: plainDateStringSchema.make("2026-08-03"),
          serviceDateUntil: plainDateStringSchema.make("2026-08-28"),
        }),
      ],
      claims: [
        adminCodeClaim(),
        adminCodeClaim({ workspaceReservationId: null }),
        adminCodeClaim({
          state: "released",
          redeemedAt: instant("2026-08-10T08:10:00Z"),
          releasedAt: instant("2026-08-10T08:20:00Z"),
        }),
      ],
      vouchers: [
        adminCustomerVoucher(),
        adminCustomerVoucher({
          validFrom: instant("2026-08-01T08:00:00Z"),
          validUntil: instant("2026-09-01T08:00:00Z"),
        }),
      ],
      voucherClaims: [
        adminVoucherClaim(),
        adminVoucherClaim({ workspaceReservationId: null }),
        adminVoucherClaim({
          state: "released",
          redeemedAt: instant("2026-08-10T08:10:00Z"),
          releasedAt: instant("2026-08-10T08:20:00Z"),
        }),
      ],
    });
    const administration = Layer.mock(AdministrationService, {
      loadCustomerActivity: () => Effect.succeed(activity),
    });
    const discounts = Layer.mock(DiscountAdministration, {
      loadCustomerProfile: (input) => {
        profileRequests.push(input);
        return Effect.succeed(profile);
      },
    });

    const result = await callAdministrationApi(
      (client) => client.getCustomer({ params: { customerId } }),
      { administration, discounts }
    );

    const { favoriteReservationProduct: _favorite, ...expectedStats } =
      activity.stats;
    expect(profileRequests).toEqual([{ customerId }]);
    expect(result.activity).toEqual({
      ...activity,
      stats: expectedStats,
    });
    const datedRange = {
      validFrom: "2026-08-01T08:00:00Z",
      validUntil: "2026-09-01T08:00:00Z",
    };
    const openRange = { validFrom: null, validUntil: null };
    const audit = {
      createdAt: "2026-07-01T08:00:00Z",
      updatedAt: "2026-07-02T08:00:00Z",
    };
    const reservedClaim = {
      reservationExpiresAt: "2026-08-10T09:00:00Z",
      reservedAt: "2026-08-10T08:00:00Z",
      redeemedAt: null,
      releasedAt: null,
    };
    const settledClaim = {
      ...reservedClaim,
      redeemedAt: "2026-08-10T08:10:00Z",
      releasedAt: "2026-08-10T08:20:00Z",
    };
    expect(result.profile).toMatchObject({
      codes: [
        {
          code: "SUMMER10",
          ...datedRange,
          ...audit,
          serviceDateFrom: null,
          serviceDateUntil: null,
        },
        {
          code: "SUMMER10",
          ...openRange,
          ...audit,
          serviceDateFrom: "2026-08-03",
          serviceDateUntil: "2026-08-28",
        },
      ],
      claims: [reservedClaim, settledClaim],
      vouchers: [
        { code: "GIFT100", ...openRange, ...audit },
        { code: "GIFT100", ...datedRange, ...audit },
      ],
      voucherClaims: [reservedClaim, settledClaim],
    });
  });

  test("maps each reservation cancellation failure to its API error", async () => {
    const reservationId = AdministrationWorkspaceReservationId.make(
      "01980000-0000-7000-8000-000000000001"
    );
    const failures = [
      { code: "not_found", reason: "not_found" },
      { code: "not_cancellable", reason: "invalid_state" },
      { code: "cancellation_failed", reason: "reservation_unavailable" },
    ] as const;
    const cancellations: unknown[] = [];
    const reservations = Layer.mock(ReservationAdministrationService, {
      cancel: (input) => {
        const failure = failures[cancellations.length];
        cancellations.push(input);
        return Effect.fail(
          new ReservationAdministrationError({
            code: failure?.code ?? "cancellation_failed",
            reason: failure?.reason ?? "reservation_unavailable",
            message: `Synthetic ${failure?.code} failure`,
          })
        );
      },
    });

    const errors = await callAdministrationApi(
      (client) =>
        Effect.forEach(failures, () =>
          client
            .cancelReservation({
              params: { reservationId },
              payload: {
                dotyposCancellation: {
                  bookingUpdatedAt: "2026-12-20T10:00:00.123456Z",
                  cancelledInTime: true,
                },
                sendCancellationEmail: true,
              },
            })
            .pipe(Effect.flip)
        ),
      { reservations }
    );

    expect(cancellations).toHaveLength(3);
    expect(cancellations[0]).toEqual({
      actor: {
        source: "dhw-cli",
        administrator: cliAdministrator,
      },
      dotyposCancellation: {
        bookingUpdatedAt: "2026-12-20T10:00:00.123456Z",
        cancelledInTime: true,
      },
      force: false,
      reservationId,
      sendCancellationEmail: true,
    });
    expect(errors[0]).toBeInstanceOf(CliResourceNotFound);
    expect(errors[0]).toMatchObject({ message: "Synthetic not_found failure" });
    expect(errors[1]).toBeInstanceOf(CliMutationRejected);
    expect(errors[1]).toMatchObject({
      message: "Synthetic not_cancellable failure",
    });
    expect(errors[2]).toBeInstanceOf(CliServiceUnavailable);
  });

  test("serves a reservation restore through the shared service", async () => {
    const reservationId = AdministrationWorkspaceReservationId.make(
      "01980000-0000-7000-8000-000000000001"
    );
    const restorations: unknown[] = [];
    const replacement = {
      outcome: "issued",
      invoiceId: invoiceIdSchema.make("0b6f3c7e-2f4a-4c1e-9d55-6a1f2e3b4c5d"),
      invoiceNumber: "WS-2026-000002",
    } as const;
    const reservations = Layer.mock(ReservationAdministrationService, {
      restore: (input) =>
        Effect.sync(() => {
          restorations.push(input);
          return {
            outcome: "restored",
            email: "sent",
            access: "failed",
            invoice: replacement,
          } as const;
        }),
    });

    const result = await callAdministrationApi(
      (client) =>
        client.restoreReservation({
          params: { reservationId },
          payload: {
            acknowledgeRefundedPayment: true,
            sendRestorationEmail: true,
          },
        }),
      { reservations }
    );

    expect(restorations).toEqual([
      {
        actor: {
          source: "dhw-cli",
          administrator: expect.objectContaining({
            accountId: expect.any(String),
          }),
        },
        acknowledgeRefundedPayment: true,
        reservationId,
        sendRestorationEmail: true,
      },
    ]);
    expect(result).toEqual({
      outcome: "restored",
      email: "sent",
      access: "failed",
      invoice: replacement,
    });
  });

  test("maps each reservation restoration failure to its API error", async () => {
    const reservationId = AdministrationWorkspaceReservationId.make(
      "01980000-0000-7000-8000-000000000001"
    );
    const failures = [
      new ReservationAdministrationError({
        code: "not_found",
        reason: "not_found",
        message: "Synthetic not_found failure",
      }),
      new ReservationAdministrationError({
        code: "not_restorable",
        reason: "table_unavailable",
        message: "Synthetic table_unavailable failure",
      }),
      new ReservationAdministrationError({
        code: "not_restorable",
        reason: "refund_acknowledgement_required",
        refundedPayment: {
          amount: { value: 25000, exponent: 2, currency: "CZK" },
          coverage: "partial",
        },
        message: "Synthetic refund_acknowledgement_required failure",
      }),
      new ReservationAdministrationError({
        code: "restoration_failed",
        reason: "dotypos_failed",
        message: "Synthetic dotypos_failed failure",
      }),
    ];
    const restorations: unknown[] = [];
    const reservations = Layer.mock(ReservationAdministrationService, {
      restore: (input) => {
        const failure = failures[restorations.length];
        restorations.push(input);
        return failure
          ? Effect.fail(failure)
          : Effect.die("unexpected restore");
      },
    });

    const errors = await callAdministrationApi(
      (client) =>
        Effect.forEach(failures, () =>
          client
            .restoreReservation({
              params: { reservationId },
              payload: {
                acknowledgeRefundedPayment: false,
                sendRestorationEmail: false,
              },
            })
            .pipe(Effect.flip)
        ),
      { reservations }
    );

    expect(restorations).toHaveLength(failures.length);
    expect(errors[0]).toBeInstanceOf(CliResourceNotFound);
    expect(errors[0]).toMatchObject({ message: "Synthetic not_found failure" });
    expect(errors[1]).toBeInstanceOf(CliMutationRejected);
    expect(errors[1]).toMatchObject({
      message: "Synthetic table_unavailable failure",
    });
    // The refund refusal reaches the caller with the service's message,
    // which names the refunded amount.
    expect(errors[2]).toBeInstanceOf(CliMutationRejected);
    expect(errors[2]).toMatchObject({
      message: "Synthetic refund_acknowledgement_required failure",
    });
    expect(errors[3]).toBeInstanceOf(CliServiceUnavailable);
    expect(errors[3]).not.toMatchObject({
      message: "Synthetic dotypos_failed failure",
    });
  });

  /**
   * One administration API handler whose cancellations run through
   * `ReservationAdministrationService.perOperationOver`, as `Live`'s do, over
   * fakes of what it shares that count their builds. Each bearer acts as its
   * cohort's administrator, every flag is on for the open cohort's, and the
   * stored reservation sits on a table the seating map shows.
   */
  const cancellationHandler = (overlapping: number) => {
    const builds = { dotypos: 0, emails: 0, featureFlags: 0, reservations: 0 };
    const counted = <I>(name: keyof typeof builds, layer: Layer.Layer<I>) =>
      Layer.unwrap(
        Effect.sync(() => {
          builds[name] += 1;
          return layer;
        })
      );
    const administratorOf = (cohort: string) =>
      customerAccountIdSchema.make(`administrator-${cohort}`);
    const authentication = Layer.succeed(AdministrationAuthentication, {
      bearer: (httpEffect, { credential }) => {
        const cohort = Redacted.value(credential);
        return Effect.provideService(httpEffect, CurrentAdministrationCaller, {
          actor: {
            accountId: administratorOf(cohort),
            email: testEmailAddress(`administrator-${cohort}`),
          },
          channel: {
            _tag: "CliSession",
            sessionId: CliSessionId.make(session.id),
          },
        });
      },
    });
    const meetingPoint = makeMeetingPoint(overlapping);
    const featureFlags = featureFlagsByCohort(
      meetingPoint,
      Effect.map(Effect.serviceOption(CurrentAdministrationCaller), (caller) =>
        Option.isSome(caller) &&
        caller.value.actor.accountId === administratorOf("open")
          ? "open"
          : "closed"
      )
    );
    const emails: Array<{ readonly id: string; readonly tableMap: boolean }> =
      [];
    const stored = (id: string) =>
      workspaceReservationFixture({
        id: workspaceReservationIdSchema.make(id),
        activePaymentAttemptId: null,
        dotyposCustomerId: DotyposCustomerIdSchema.make("customer-id"),
        dotyposReservationId: DotyposReservationIdSchema.make(`dotypos-${id}`),
        failureCode: null,
        fulfillmentState: "fulfilled",
        locale: "cs-CZ",
        paymentState: "paid",
        reservationDetails: {
          kind: "cowork",
          entryTier: "open-space",
          coffee: false,
        },
        reservationState: "confirmed",
        updatedAt: Temporal.Now.instant(),
      });
    const shared = Layer.mergeAll(
      recordingDatabase.layer,
      Layer.mock(InvoiceCancellationService, {
        planForReservation: () => Effect.succeed(null),
        recordForReservation: () => Effect.succeed(null),
      }),
      counted(
        "dotypos",
        Layer.mock(DotyposService, {
          // Its check of the booking has its own suite.
          setReservationStatusIf: () => Effect.succeed({ status: "CANCELLED" }),
          getReservation: (id) =>
            Effect.succeed(
              Option.some({
                reservation: Schema.decodeUnknownSync(DotyposReservationSchema)(
                  {
                    id,
                    _branchId: "branch",
                    _cloudId: "cloud",
                    _customerId: "customer-id",
                    _tableId: "table-id",
                    startDate: "2026-06-15T22:00:00.000Z",
                    endDate: "2026-06-16T22:00:00.000Z",
                    seats: "1",
                    status: "CONFIRMED",
                  }
                ),
                customer: Schema.decodeUnknownSync(DotyposCustomerSchema)({
                  id: "customer-id",
                  _cloudId: "cloud",
                  email: testEmailAddress("customer"),
                  firstName: "Synthetic",
                  lastName: "Customer",
                  points: null,
                  flags: "0",
                  display: true,
                  deleted: false,
                }),
              })
            ),
          getTables: () =>
            Effect.succeed([
              Schema.decodeUnknownSync(DotyposTableSchema)({
                _cloudId: "cloud",
                id: "table-id",
                name: "12",
                display: true,
                enabled: true,
                locationName: "Main room",
                seats: "1",
                tags: ["tier:profi"],
              }),
            ]),
        })
      ),
      counted(
        "emails",
        Layer.mock(WorkspaceReservationEmailService, {
          sendCancellationEmail: ({ reservation }) =>
            Effect.sync(() => {
              emails.push({
                id: reservation.id,
                tableMap: reservation.placement.tableMap !== undefined,
              });
            }),
        })
      ),
      counted("featureFlags", featureFlags),
      counted(
        "reservations",
        Layer.mock(WorkspaceReservationRepository, {
          findById: (id) => Effect.succeed(stored(id)),
          claimRequestedCancellation: ({ id }) =>
            Effect.succeed({
              ...stored(id),
              stateBeforeClaim: stored(id).reservationState,
            }),
          completeRequestedCancellation: () => Effect.void,
          markRequestedCancellationFailed: () => Effect.void,
          recordCancellationEmailSent: () => Effect.succeed(true),
        })
      ),
      // What only a reservation restore uses.
      Layer.mock(AccountingDocumentSnapshots, {}),
      Layer.mock(WorkspaceDatabaseAdvisoryLock, {}),
      Layer.mock(PaidFulfillmentQueueService, {}),
      Layer.mock(ReservationInvoiceService, {}),
      Layer.mock(PaymentRefundService, {}),
      Layer.mock(ReservationAccessService, {}),
      Layer.mock(WorkspaceTableAssignmentService, {})
    );
    const handle = toWorkspaceWebHandler(
      makeWorkspaceAdminApiLayer({
        authentication,
        sessionAuthentication: UnusedCliSessionAuthentication,
        clientCompatibility: CliClientCompatibilityLive,
      }).pipe(
        Layer.provide(
          Layer.mergeAll(
            ReservationAdministrationService.perOperationOver(shared),
            ClaimEveryCliMutation,
            DiscardedAdministrationActionLog,
            Layer.mock(CliAuthentication, {}),
            Layer.mock(CliAuthenticationAdmission, {}),
            DiscountMutationSettlement.Live,
            UnusedAdministrationService,
            Layer.mock(AdministratorRoster, {}),
            Layer.mock(CampaignOperations, {}),
            UnusedWithdrawalService,
            UnusedReservationAccessAdministration,
            UnusedDiscountAdministration,
            GrantedAdministrator,
            UnusedAdministrationCustomerDirectory,
            UnusedInvoiceAdministration,
            UnusedStandaloneAccessCodeAdministration
          )
        )
      )
    );
    /** Cancels `reservationId` as the administrator of `cohort`. */
    const cancel = (cohort: string, reservationId: string) =>
      handle(
        new Request(
          `https://workspace.deskohub.test/api/v1/cli/reservations/${reservationId}/cancellation`,
          {
            method: "POST",
            headers: {
              authorization: `Bearer ${cohort}`,
              "content-type": "application/json",
              [dhwVersionHeader]: reservationsMinimumDhwVersion,
            },
            body: JSON.stringify({
              sendCancellationEmail: true,
            }),
          }
        )
      ).then(({ status }) => status);
    const sentEmails = () =>
      emails.toSorted((a, b) => a.id.localeCompare(b.id));
    return { builds, cancel, meetingPoint, sentEmails };
  };
  const cancelledReservationId = (suffix: string) =>
    AdministrationWorkspaceReservationId.make(
      `01980000-0000-7000-8000-0000000000${suffix}`
    );

  test("cancels overlapping requests' reservations under each request's own seating-map release", async () => {
    const cohorts = ["open", "closed"];
    const reservationIds = [
      cancelledReservationId("d1"),
      cancelledReservationId("d2"),
    ];
    const { cancel, meetingPoint, sentEmails } = cancellationHandler(
      cohorts.length
    );

    const statuses = await Promise.all(
      cohorts.map((cohort, index) =>
        cancel(cohort, reservationIds[index] ?? "")
      )
    );

    expect(statuses).toEqual([200, 200]);
    expect(sentEmails()).toEqual([
      { id: reservationIds[0], tableMap: true },
      { id: reservationIds[1], tableMap: false },
    ]);
    expect(Object.values(meetingPoint.arrivals())).toEqual([cohorts.length]);
  });

  test("builds what cancellations share once for overlapping and later requests", async () => {
    const overlapping = [
      { cohort: "open", reservationId: cancelledReservationId("e1") },
      { cohort: "closed", reservationId: cancelledReservationId("e2") },
    ];
    const later = [
      { cohort: "closed", reservationId: cancelledReservationId("e3") },
      { cohort: "open", reservationId: cancelledReservationId("e4") },
    ];
    const { builds, cancel, meetingPoint, sentEmails } = cancellationHandler(
      overlapping.length
    );

    const statuses = await Promise.all(
      overlapping.map(({ cohort, reservationId }) =>
        cancel(cohort, reservationId)
      )
    );
    for (const { cohort, reservationId } of later) {
      statuses.push(await cancel(cohort, reservationId));
    }

    expect(statuses).toEqual([200, 200, 200, 200]);
    expect(builds).toEqual({
      dotypos: 1,
      emails: 1,
      featureFlags: 1,
      reservations: 1,
    });
    expect(sentEmails()).toEqual(
      [...overlapping, ...later].map(({ cohort, reservationId }) => ({
        id: reservationId,
        tableMap: cohort === "open",
      }))
    );
    expect(Object.values(meetingPoint.arrivals())).toEqual([
      overlapping.length + later.length,
    ]);
  });
});

describe("standalone access-code CLI endpoint", () => {
  const attemptId = Schema.decodeUnknownSync(
    AdministrationStandaloneAccessCodeAttemptId
  )("01980000-0000-7000-8000-000000000042");
  const priorAttemptId = Schema.decodeUnknownSync(
    AdministrationStandaloneAccessCodeAttemptId
  )("01980000-0000-7000-8000-000000000041");
  const priorCleanupTarget = {
    attemptId: priorAttemptId,
    name: Schema.decodeUnknownSync(AdministrationStandaloneAccessCodeName)(
      "Old Booth"
    ),
  } satisfies AdministrationStandaloneAccessCodeCleanupTargetType;
  const payload = {
    attemptId,
    input: Schema.decodeUnknownSync(
      AdministrationStandaloneAccessCodeCreateInput
    )({
      name: "Booth A",
      startsAt: "2026-09-10T10:00",
      endsAt: "2026-09-10T12:00",
    }),
  };
  const createdOutcome = {
    outcome: "created",
    attemptId,
    providerCredentialId: Schema.decodeUnknownSync(
      AdministrationProviderCredentialId
    )("pin-1"),
    name: Schema.decodeUnknownSync(AdministrationStandaloneAccessCodeName)(
      "Booth A"
    ),
    startsAt: Schema.decodeUnknownSync(
      AdministrationWorkspaceSiteLocalWholeHourDateTime
    )("2026-09-10T10:00"),
    endsAt: Schema.decodeUnknownSync(
      AdministrationWorkspaceSiteLocalWholeHourDateTime
    )("2026-09-10T12:00"),
    issuedAt: Schema.decodeUnknownSync(AdministrationInstant)(
      "2026-09-10T08:00:00Z"
    ),
    pin: Schema.decodeUnknownSync(AdministrationStandaloneAccessCodePin)(
      "7654321"
    ),
  } satisfies AdministrationStandaloneAccessCodeCreationOutcomeType;
  const creationFailure = (
    outcome: StandaloneAccessCodeCreationError["outcome"],
    message: string,
    details: {
      readonly cleanupTarget?: AdministrationStandaloneAccessCodeCleanupTargetType;
    } = {}
  ) =>
    new StandaloneAccessCodeCreationError({
      attemptId,
      outcome,
      message,
      ...details,
    });

  const runAdministration = <A, E, R>(
    bearer: Layer.Layer<AdministrationAuthentication, never, CliAuthentication>,
    standalone: Layer.Layer<StandaloneAccessCodeAdministration>,
    idempotency: Layer.Layer<AdministrationRequestLedger>,
    operation: Effect.Effect<A, E, R>,
    authentication: Layer.Layer<CliAuthentication> = SessionAdministratorAuthentication
  ) =>
    operation.pipe(
      Effect.provide(AdminCliAdministrationApiHandlers),
      Effect.provide(DiscountMutationSettlement.Live),
      Effect.provide(UnusedWithdrawalService),
      Effect.provide(GrantedAdministrator),
      Effect.provide(bearer),
      Effect.provide(UnusedCliSessionAuthentication),
      Effect.provide(standalone),
      Effect.provide(idempotency),
      Effect.provide(UnusedInvoiceAdministration),
      Effect.provide(UnusedReservationAdministration),
      Effect.provide(UnusedDiscountAdministration),
      Effect.provide(UnusedAdministrationCustomerDirectory),
      Effect.provide(authentication),
      Effect.provide(Layer.mock(AdministrationService, {})),
      Effect.provide(UnusedReservationAccessAdministration),
      Effect.provide(CliClientCompatibilityLive),
      Effect.provide(UnrecordedAdministrationActions),
      Effect.provide(NodeHttpServer.layerHttpServices),
      Effect.scoped
    );

  const createAccessCode = (
    requestPayload: typeof payload & {
      readonly providerCredentialRemovedAttemptId?: AdministrationStandaloneAccessCodeAttemptIdType;
    } = payload
  ) =>
    Effect.gen(function* () {
      const client = yield* HttpApiTest.groups(WorkspaceAdminApi, [
        "administration",
      ]);
      return yield* client.administration.createStandaloneAccessCode({
        payload: requestPayload,
      });
    });
  const createAccessCodeError = (
    requestPayload?: Parameters<typeof createAccessCode>[0]
  ) => createAccessCode(requestPayload).pipe(Effect.flip);

  test("returns the PIN once and wires the standalone mutation", async () => {
    const creations: unknown[] = [];
    const standalone = Layer.succeed(StandaloneAccessCodeAdministration, {
      create: (input) =>
        Effect.sync(() => creations.push(input)).pipe(
          Effect.as(createdOutcome)
        ),
    });
    const ledger = recordingRequestLedger();
    const created = await runAdministration(
      ActorAuthorizedCliRequest,
      standalone,
      ledger.layer,
      createAccessCode()
    ).pipe(Effect.runPromise);

    expect(created).toMatchObject({ outcome: "created", pin: "7654321" });
    expect(creations).toHaveLength(1);
    expect(creations[0]).toMatchObject({
      attemptId,
      source: "dhw-cli",
      actor: cliAdministrator,
      request: payload.input,
    });
    expect(ledger.requests).toHaveLength(1);
    expect(ledger.requests[0]).toMatchObject({
      requestId: attemptId,
      mutation: { kind: "standalone-access-code", request: payload.input },
      inProgressMessage:
        "This standalone access-code creation is still being applied. Retrying with the same attempt identifier is safe.",
    });
    expect(ledger.requests[0]?.stored).toBe(standaloneAccessCodeStoredResult);
    expect(ledger.requests[0]?.recovery).toBe(standaloneAccessCodeRecovery);
  });

  test("creates a code from an assistant with the assistant's provenance", async () => {
    const creations: unknown[] = [];
    const standalone = Layer.succeed(StandaloneAccessCodeAdministration, {
      create: (input) =>
        Effect.sync(() => creations.push(input)).pipe(
          Effect.as(createdOutcome)
        ),
    });
    const created = await runAdministration(
      actorAuthorizedCliRequest(assistantChannel),
      standalone,
      recordingRequestLedger().layer,
      createAccessCode()
    ).pipe(Effect.runPromise);

    expect(created).toMatchObject({ outcome: "created" });
    expect(creations).toHaveLength(1);
    expect(creations[0]).toMatchObject({
      source: "assistant",
      actor: cliAdministrator,
    });
  });

  test("replays stored metadata without a PIN or another provider call", async () => {
    let providerCalls = 0;
    const storedResult = standaloneAccessCodeStoredResult.from(createdOutcome);
    const standalone = Layer.succeed(StandaloneAccessCodeAdministration, {
      create: () =>
        Effect.sync(() => {
          providerCalls += 1;
          return createdOutcome;
        }),
    });
    const idempotency = Layer.mock(AdministrationRequestLedger, {
      applyOnceWithEffects: ({ stored }) =>
        Effect.succeed(
          stored.replay(Schema.decodeUnknownSync(stored.schema)(storedResult))
        ),
    });

    const replayed = await runAdministration(
      ActorAuthorizedCliRequest,
      standalone,
      idempotency,
      createAccessCode()
    ).pipe(Effect.runPromise);

    expect(replayed.outcome).toBe("already-created");
    expect("pin" in replayed).toBe(false);
    expect(providerCalls).toBe(0);
  });

  test("maps provider rejection and unavailability", async () => {
    const runFailure = (
      outcome: StandaloneAccessCodeCreationError["outcome"],
      message: string
    ) => {
      const standalone = Layer.succeed(StandaloneAccessCodeAdministration, {
        create: () => Effect.fail(creationFailure(outcome, message)),
      });
      return runAdministration(
        ActorAuthorizedCliRequest,
        standalone,
        recordingRequestLedger().layer,
        createAccessCodeError()
      ).pipe(Effect.runPromise);
    };

    const rejected = await runFailure(
      "rejected",
      "The standalone access-code request was rejected."
    );
    const unavailable = await runFailure(
      "unavailable",
      "Standalone access-code creation is temporarily unavailable."
    );

    expect(rejected).toBeInstanceOf(CliMutationRejected);
    expect(rejected.message).toContain("rejected");
    expect(unavailable).toBeInstanceOf(CliServiceUnavailable);
  });

  test("maps ambiguity to reconciliation instructions without disclosing a PIN", async () => {
    const standalone = Layer.succeed(StandaloneAccessCodeAdministration, {
      create: () =>
        Effect.fail(
          creationFailure(
            "ambiguous",
            "The standalone access-code creation outcome is ambiguous.",
            { cleanupTarget: { attemptId, name: payload.input.name } }
          )
        ),
    });
    const error = await runAdministration(
      ActorAuthorizedCliRequest,
      standalone,
      recordingRequestLedger().layer,
      createAccessCodeError()
    ).pipe(Effect.runPromise);

    expect(error).toBeInstanceOf(CliMutationUncertain);
    if (error instanceof CliMutationUncertain) {
      expect(error.message).toContain("Booth A");
      expect(error.message).toContain(attemptId);
      expect(error.message).toContain(
        `--provider-credential-removed ${attemptId}`
      );
    }
    expect(JSON.stringify(error)).not.toContain("7654321");
  });

  test("requires cleanup of the stored prior target", async () => {
    const standalone = Layer.succeed(StandaloneAccessCodeAdministration, {
      create: () =>
        Effect.fail(
          creationFailure("cleanup-required", "Cleanup is required.", {
            cleanupTarget: priorCleanupTarget,
          })
        ),
    });
    const error = await runAdministration(
      ActorAuthorizedCliRequest,
      standalone,
      recordingRequestLedger().layer,
      createAccessCodeError()
    ).pipe(Effect.runPromise);

    expect(error).toBeInstanceOf(CliStandaloneAccessCodeCleanupRequired);
    if (error instanceof CliStandaloneAccessCodeCleanupRequired) {
      expect(error.cleanupTarget).toEqual(priorCleanupTarget);
      expect(error.message).toContain("Old Booth");
      expect(error.message).toContain(priorAttemptId);
      expect(error.message).toContain(
        `--provider-credential-removed ${priorAttemptId}`
      );
      expect(error.message).toContain("Igloohome");
      expect(error.message).not.toContain("Booth A");
      expect(error.message).not.toContain(attemptId);
    }
    expect(JSON.stringify(error)).not.toContain("7654321");
  });

  test("maps cleanup and reconciliation outcomes without targets", async () => {
    const runFailure = (
      outcome: StandaloneAccessCodeCreationError["outcome"]
    ) => {
      const standalone = Layer.succeed(StandaloneAccessCodeAdministration, {
        create: () => Effect.fail(creationFailure(outcome, "Cleanup needed.")),
      });
      return runAdministration(
        ActorAuthorizedCliRequest,
        standalone,
        recordingRequestLedger().layer,
        createAccessCodeError()
      ).pipe(Effect.runPromise);
    };

    const ambiguous = await runFailure("ambiguous");
    const cleanupRequired = await runFailure("cleanup-required");
    const reconciled = await runFailure("reconciled");

    expect(ambiguous).toBeInstanceOf(CliServiceUnavailable);
    expect(cleanupRequired).toBeInstanceOf(CliServiceUnavailable);
    expect(JSON.stringify(cleanupRequired)).not.toContain("Booth A");
    expect(reconciled).toBeInstanceOf(CliStandaloneAccessCodeReconciled);
    expect(reconciled.message).toContain("Run the same command again");
  });

  test("does not call the provider when the ledger refuses and records explicit cleanup confirmation", async () => {
    const requestId = Schema.decodeUnknownSync(CliMutationRequestId)(attemptId);
    const ledger = recordingRequestLedger(
      new CliMutationInProgress({
        message:
          "This standalone access-code creation is still being applied. Retrying with the same attempt identifier is safe.",
        requestId,
      })
    );
    let creations = 0;
    const standalone = Layer.succeed(StandaloneAccessCodeAdministration, {
      create: () =>
        Effect.sync(() => {
          creations += 1;
          return createdOutcome;
        }),
    });
    const confirmedPayload = {
      ...payload,
      providerCredentialRemovedAttemptId: priorAttemptId,
    };
    const error = await runAdministration(
      ActorAuthorizedCliRequest,
      standalone,
      ledger.layer,
      createAccessCodeError(confirmedPayload)
    ).pipe(Effect.runPromise);

    expect(error).toBeInstanceOf(CliMutationInProgress);
    expect(creations).toBe(0);
    expect(ledger.requests[0]?.mutation).toEqual({
      kind: "standalone-access-code",
      request: payload.input,
      providerCredentialRemovedAttemptId: priorAttemptId,
    });
  });

  test("fails closed before the ledger when the session's administrator can't be resolved", async () => {
    let calls = 0;
    const idempotency = Layer.succeed(AdministrationRequestLedger, {
      applyOnce: () => Effect.die("Unused database-only mutation ledger"),
      applyOnceWithEffects: () =>
        Effect.sync(() => {
          calls += 1;
        }).pipe(Effect.andThen(Effect.die("Ledger should not be reached"))),
    });

    const error = await runAdministration(
      CliSessionAdministrationAuthenticationLive,
      UnusedStandaloneAccessCodeAdministration,
      idempotency,
      createAccessCodeError(),
      UnresolvableSessionAuthentication
    ).pipe(Effect.runPromise);

    expect(error).toBeInstanceOf(CliSessionUnauthorized);
    expect(calls).toBe(0);
  });
});

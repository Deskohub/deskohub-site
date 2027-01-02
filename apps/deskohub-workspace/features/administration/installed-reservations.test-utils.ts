import "@/shared/polyfills/temporal";
import type {
  DotyposCustomerIdSchema,
  DotyposReservationIdSchema,
  DotyposTableIdSchema,
} from "@deskohub/dotypos";
import type { NexiOrderIdSchema } from "@deskohub/nexi";
import { testEmailAddress } from "@deskohub/test-email";
import type { adminReservationsRpcHandlersOver } from "@deskohub/workspace-backend/features/administration/admin-reservations-rpc-handlers";
import type { AdministrationBookingPage } from "@deskohub/workspace-backend/features/administration/administration-booking-reads";
import type { AdministrationReservationReads } from "@deskohub/workspace-backend/features/administration/administration-reservation-reads.service";
import type {
  ReservationAccessAdministration,
  ReservationAccessAdministrationError,
} from "@deskohub/workspace-backend/features/administration/reservation-access-administration.service";
import type {
  ReservationAdministrationError,
  ReservationAdministrationService,
} from "@deskohub/workspace-backend/features/administration/reservation-administration.service";
import type { StandaloneHostFeatureFlagSources } from "@deskohub/workspace-backend/features/feature-flags/backend/standalone-feature-flag-sources";
import type { WithdrawalService } from "@deskohub/workspace-backend/features/withdrawal/backend/withdrawal.service";
import type { WithdrawalUnavailableError } from "@deskohub/workspace-backend/features/withdrawal/backend/withdrawal-recording";
import type { CacheInvalidation } from "@deskohub/workspace-backend/shared/cache-invalidation";
import type {
  AdministratorSessionOptions,
  recordAdministratorAccess,
} from "@deskohub/workspace-backend/shared/testing/administration-rpc.test-utils";
import type { PreviewProofTarget } from "@deskohub/workspace-cloud-run/preview-proof-target";
import {
  AdminReservationsRpcs,
  AdminReservationsUnavailable,
  Caller,
  CallerContext,
  RequireAdministrator,
  WorkspaceRpcSerialization,
  workspaceCacheTag,
  workspaceCacheTags,
} from "@deskohub/workspace-rpc";
import { Effect, Layer, Logger, Option, Schema } from "effect";
import { Rpc, RpcGroup, RpcServer } from "effect/rpc";
import { customerAccountIdSchema } from "@/features/account/customer-account";
import { invoiceIdSchema } from "@/features/accounting/manual-invoice";
import { paymentAttemptIdSchema } from "@/features/checkout/checkout-identifiers";
import { workspaceReservationIdSchema } from "@/features/reservation/persistence-contracts";
import {
  type ReservationAccessGrant,
  reservationAccessGrantIdSchema,
} from "@/features/reservation-access/reservation-access";
import type { ContractWithdrawal } from "@/features/withdrawal/backend/withdrawal.repository";
import { withdrawalIdSchema } from "@/features/withdrawal/withdrawal-identifiers";
import { pageOutcome as readPage } from "@/shared/testing/page-outcome.test-utils";
import type {
  AdministrationBookingDetail,
  AdministrationReservationDetail,
} from "./administration.service";
import { serveAdministrationApi } from "./installed-administration.test-utils";

const sessionCookie =
  "__Secure-better-auth.session_token=synthetic-installed-reservations-session";
const otherSessionCookie =
  "__Secure-better-auth.session_token=synthetic-installed-reservations-other";
const noisyCookies = `${sessionCookie}; NEXT_LOCALE=en-US; untrusted=drop-me`;

export interface ReservationsApiOptions
  extends Partial<AdministratorSessionOptions> {
  readonly label?: string;
  readonly tableName?: string | null;
  readonly product?:
    | { readonly kind: "cowork"; readonly tier: "basic" }
    | { readonly kind: "meeting-room" };
  readonly unavailable?: () => boolean;
  readonly cancelFailure?: () => "pending_payment" | undefined;
  readonly restoreFailure?: () => "refund_acknowledgement_required" | undefined;
  readonly withdrawalMode?: () => "settled" | "missing" | "unavailable";
  readonly accessFailure?: () => "invalid_state" | undefined;
}

interface RecordedReservationCall {
  readonly operation: string;
  readonly input: string | object;
  readonly locale: string | undefined;
}

interface ReservationBackend {
  readonly adminReservationsRpcHandlersOver: typeof adminReservationsRpcHandlersOver;
  readonly AdministrationReservationReads: typeof AdministrationReservationReads;
  readonly ReservationAccessAdministration: typeof ReservationAccessAdministration;
  readonly ReservationAccessAdministrationError: typeof ReservationAccessAdministrationError;
  readonly ReservationAdministrationError: typeof ReservationAdministrationError;
  readonly ReservationAdministrationService: typeof ReservationAdministrationService;
  readonly StandaloneHostFeatureFlagSources: typeof StandaloneHostFeatureFlagSources;
  readonly WithdrawalService: typeof WithdrawalService;
  readonly WithdrawalUnavailableError: typeof WithdrawalUnavailableError;
  readonly CacheInvalidation: typeof CacheInvalidation;
  readonly recordAdministratorAccess: typeof recordAdministratorAccess;
  readonly DotyposCustomerIdSchema: typeof DotyposCustomerIdSchema;
  readonly DotyposReservationIdSchema: typeof DotyposReservationIdSchema;
  readonly DotyposTableIdSchema: typeof DotyposTableIdSchema;
  readonly NexiOrderIdSchema: typeof NexiOrderIdSchema;
}

export const installedReservations = ({
  DotyposCustomerIdSchema,
  DotyposReservationIdSchema,
  DotyposTableIdSchema,
  NexiOrderIdSchema,
  adminReservationsRpcHandlersOver,
  AdministrationReservationReads,
  ReservationAccessAdministration,
  ReservationAccessAdministrationError,
  ReservationAdministrationError,
  ReservationAdministrationService,
  StandaloneHostFeatureFlagSources,
  WithdrawalService,
  WithdrawalUnavailableError,
  CacheInvalidation,
  recordAdministratorAccess,
}: ReservationBackend) => {
  const operator = {
    id: customerAccountIdSchema.make(
      "synthetic-installed-reservations-operator"
    ),
    email: testEmailAddress("installed-reservations-operator"),
    emailVerified: true,
    name: "Synthetic Installed Operator",
    createdAt: new Date(0),
    updatedAt: new Date(0),
    deletionRequestedAt: null,
  };

  const secondOperator = {
    id: customerAccountIdSchema.make("synthetic-installed-reservations-second"),
    email: testEmailAddress("installed-reservations-second"),
    emailVerified: true,
    name: "Synthetic Second Operator",
    createdAt: new Date(0),
    updatedAt: new Date(0),
    deletionRequestedAt: null,
  };

  const reservationId = workspaceReservationIdSchema.make(
    "01980000-0000-7000-8000-000000000101"
  );
  const missingReservationId = workspaceReservationIdSchema.make(
    "01980000-0000-7000-8000-000000000199"
  );
  const bookingId = DotyposReservationIdSchema.make(
    "dotypos-booking-installed-1"
  );
  const missingBookingId = DotyposReservationIdSchema.make(
    "dotypos-booking-missing-1"
  );
  const customerId = DotyposCustomerIdSchema.make(
    "customer-installed-reservations"
  );
  const invoiceId = invoiceIdSchema.make(
    "01980000-0000-4000-8000-000000000201"
  );
  const nexiOrderId = NexiOrderIdSchema.make("nexi-order-installed-1");

  const reservationSummary = (label: string) => ({
    id: reservationId,
    dotyposReservationId: bookingId,
    customerId,
    customer: {
      id: customerId,
      displayName: `${label} Customer`,
      hasName: true,
      lifecycle: "active" as const,
      email: null,
      phone: null,
    },
    liveDetailsAvailable: true,
    startsAt: "2026-08-12T08:00:00Z",
    endsAt: "2026-08-12T16:00:00Z",
    setupStartsAt: null,
    date: "2026-08-12",
    type: "cowork" as const,
    product: { kind: "cowork" as const, tier: "basic" as const },
    typeLabel: "Cowork Basic",
    purpose: "personal" as const,
    status: {
      group: "complete" as const,
      code: "complete" as const,
      label: "Complete",
    },
    statusNote: null,
    statusNoteCode: null,
    createdAt: "2026-08-10T09:00:00Z",
    latestPayment: null,
    updatedAt: "2026-08-10T09:05:00Z",
  });

  const bookingSummary = (tableName: string | null) => ({
    id: bookingId,
    customerId,
    customer: {
      id: customerId,
      displayName: `${tableName ?? "Unassigned"} Guest`,
      hasName: true,
      lifecycle: "active" as const,
      email: null,
      phone: null,
    },
    startsAt: "2026-08-12T08:00:00Z",
    endsAt: "2026-08-12T16:00:00Z",
    seats: "1",
    status: "CONFIRMED" as const,
    statusLabel: "Confirmed",
    tableId: DotyposTableIdSchema.make("table-1"),
    tableName,
    tableLocation: "Main Hall",
    linkedReservation: {
      id: reservationId,
      label: "Cowork Basic",
      product: { kind: "cowork" as const, tier: "basic" as const },
    },
    createdAt: "2026-08-10T09:00:00Z",
    updatedAt: "2026-08-10T09:05:00Z",
  });

  const reservationDetail = (label: string) =>
    ({
      author: null,
      canCancel: true,
      dotyposCancellation: null,
      withdrawal: null,
      canRestore: false,
      restoration: null,
      restorationOwed: null,
      paymentFacts: {
        funding: "paid",
        amounts: [
          {
            paid: { value: 45_000, exponent: 2, currency: "CZK" },
            returned: { value: 0, exponent: 2, currency: "CZK" },
            toReturn: { value: 45_000, exponent: 2, currency: "CZK" },
            dropped: { value: 0, exponent: 2, currency: "CZK" },
          },
        ],
        passEntry: null,
      },
      invoice: null,
      reservation: reservationSummary(label),
      booking: bookingSummary(label),
      lifecycle: {
        currentStage: "complete",
        condition: "access_delivered",
        label: "Access delivered",
        reachedStages: ["started", "held", "paid", "complete"],
        tone: "positive",
      },
      operatorNotice: null,
      timeline: [],
      unsettledPayments: [],
      paymentAttempts: [],
      orders: [
        {
          orderId: nexiOrderId,
          provider: null,
          providerAvailable: false,
          providerStatus: "unavailable",
          link: {
            paymentAttemptId: paymentAttemptIdSchema.make(
              "attempt-installed-reservation"
            ),
            reservationId,
            state: "paid",
            refundState: "not_required",
            stateLabel: "Paid",
            failureCode: null,
            amount: { value: 45_000, exponent: 2, currency: "CZK" },
            refundTarget: null,
            refundedAmount: null,
            refundedAt: null,
            attemptCreatedAt: "2026-08-10T09:00:00Z",
            providerOrderCreatedAt: "2026-08-10T09:00:05Z",
            providerOrderCreatedAtEstimated: false,
            updatedAt: "2026-08-10T09:05:00Z",
          },
          passLink: null,
        },
      ],
      discounts: [],
      accessGrant: null,
      otherCustomerReservations: [],
      sameDateReservations: [],
      references: {
        workspaceReservationId: reservationId,
        dotyposReservationId: bookingId,
        customerId,
      },
    }) satisfies AdministrationReservationDetail;

  const bookingPage = (tableName: string) =>
    ({
      items: [bookingSummary(tableName)],
      page: 1,
      pageCount: 2,
      total: 14,
    }) satisfies AdministrationBookingPage;

  const bookingDetail = (tableName: string): AdministrationBookingDetail => ({
    booking: bookingSummary(tableName),
    references: {
      bookingId,
      customerId,
      workspaceReservationId: reservationId,
    },
  });

  const submittedAt = Temporal.Instant.from("2026-08-11T10:00:00Z");
  const noRetry = { attempts: 0, failureCode: null, retryAt: null };
  const contractWithdrawal: ContractWithdrawal = {
    id: withdrawalIdSchema.make("withdrawal-installed-1"),
    contract: { kind: "reservation", id: reservationId },
    accountId: operator.id,
    locale: "cs-CZ",
    contractLabel: "Cowork Basic",
    statementName: null,
    submittedAt,
    periodEndsAt: submittedAt.add({ hours: 14 * 24 }),
    paidAmount: { value: 45_000, exponent: 2, currency: "CZK" },
    refundAmount: { value: 45_000, exponent: 2, currency: "CZK" },
    refundBasis: { kind: "full" },
    receiptSentAt: submittedAt,
    operatorNotifiedAt: submittedAt,
    contractCancelledAt: submittedAt,
    settledAt: submittedAt,
    settlementClaimedAt: null,
    stepRetries: {
      receipt: noRetry,
      operator_notice: noRetry,
      contract_cancellation: noRetry,
    },
  };

  const cancelSuccess = {
    outcome: "cancelled" as const,
    email: "sent" as const,
    invoice: {
      outcome: "cancelled" as const,
      invoiceId,
      invoiceNumber: "2026-0101",
      correctiveDocumentNumber: "D2026-0101",
      notices: {
        customer: "processing" as const,
        internal: "accepted" as const,
        needsAttention: false,
      },
    },
  };

  const restoreSuccess = {
    outcome: "restored" as const,
    email: "sent" as const,
    access: "issued" as const,
    invoice: {
      outcome: "retrying" as const,
      invoiceId: null,
      invoiceNumber: null,
    },
  };

  const accessGrantIssued: ReservationAccessGrant = {
    reservationId,
    id: reservationAccessGrantIdSchema.make("grant-installed-1"),
    state: "issued" as const,
    provider: "igloohome",
    credentialType: "pin",
    deviceId: "device-1",
    providerCredentialId: "cred-1",
    accessName: "Deskohub",
    accessStartsAt: Temporal.Instant.from("2026-08-12T08:00:00Z"),
    accessEndsAt: Temporal.Instant.from("2026-08-12T16:00:00Z"),
    provisioningStartedAt: null,
    issuedAt: Temporal.Instant.from("2026-08-12T07:55:00Z"),
    failedAt: null,
    failureCode: null,
    createdAt: Temporal.Instant.from("2026-08-10T09:00:00Z"),
    updatedAt: Temporal.Instant.from("2026-08-12T07:55:00Z"),
  };

  const refundedPaymentFixture = {
    amount: { value: 45_000, exponent: 2, currency: "CZK" },
    coverage: "full" as const,
  };

  const signedInOperator: AdministratorSessionOptions["getSession"] = async (
    headers
  ) => (headers.get("cookie") === sessionCookie ? { user: operator } : null);

  const outcomeOf = async <A>(load: () => Promise<A>) => {
    try {
      return await readPage(load);
    } catch (error) {
      return { kind: "error" as const, error };
    }
  };

  const invalidation = Effect.serviceOption(CacheInvalidation).pipe(
    Effect.map(Option.getOrThrow)
  );

  const serveReservationsApi = (
    target: PreviewProofTarget,
    disposables: (() => Promise<void>)[],
    {
      label = "Installed",
      tableName = "Desk A",
      product = { kind: "cowork", tier: "basic" },
      unavailable,
      cancelFailure,
      restoreFailure,
      withdrawalMode,
      accessFailure,
      ...session
    }: ReservationsApiOptions = {}
  ) => {
    const access = recordAdministratorAccess({
      getSession: signedInOperator,
      ...session,
    });
    const calls: RecordedReservationCall[] = [];
    const record = (operation: string, input: string | object) =>
      Effect.flatMap(Effect.serviceOption(Caller), (caller) =>
        Effect.sync(() => {
          calls.push({
            operation,
            input,
            locale: Option.getOrUndefined(caller)?.locale,
          });
        })
      );
    const failIfUnavailable = () =>
      unavailable?.()
        ? Effect.die(new Error("synthetic preview backend outage"))
        : Effect.void;

    const reads = Layer.mock(AdministrationReservationReads)({
      loadReservation: (id) =>
        record("getReservation", id).pipe(
          Effect.andThen(failIfUnavailable),
          Effect.as(id === reservationId ? reservationDetail(label) : null)
        ),
      loadReservationProduct: (id) =>
        record("getReservationProduct", id).pipe(
          Effect.andThen(failIfUnavailable),
          Effect.as(id === reservationId ? product : null)
        ),
      findReservationId: (identifier) =>
        record("findReservationId", identifier).pipe(
          Effect.andThen(failIfUnavailable),
          Effect.as(identifier === "lookup-hit" ? reservationId : null)
        ),
      listBookings: (input) =>
        record("listBookings", input).pipe(
          Effect.andThen(failIfUnavailable),
          Effect.as(bookingPage(tableName ?? label))
        ),
      loadBooking: (id) =>
        record("getBooking", id).pipe(
          Effect.andThen(failIfUnavailable),
          Effect.as(id === bookingId ? bookingDetail(tableName ?? label) : null)
        ),
      loadBookingBreadcrumb: (id) =>
        record("getBookingBreadcrumb", id).pipe(
          Effect.andThen(failIfUnavailable),
          Effect.as(
            id === bookingId
              ? { startsAt: "2026-08-12T08:00:00Z", tableName }
              : null
          )
        ),
    });

    const writes = {
      administration: Layer.mock(ReservationAdministrationService)({
        cancel: (input) =>
          Effect.gen(function* () {
            yield* record("cancelReservation", input);
            yield* failIfUnavailable();
            if (cancelFailure?.() === "pending_payment") {
              return yield* new ReservationAdministrationError({
                code: "not_cancellable",
                reason: "pending_payment",
                message: "Private backend cancellation refusal detail",
              });
            }
            const cache = yield* invalidation;
            yield* cache.invalidate([
              workspaceCacheTag(workspaceCacheTags.reservations),
            ]);
            return cancelSuccess;
          }),
        restore: (input) =>
          Effect.gen(function* () {
            yield* record("restoreReservation", input);
            yield* failIfUnavailable();
            if (restoreFailure?.() === "refund_acknowledgement_required") {
              return yield* new ReservationAdministrationError({
                code: "not_restorable",
                reason: "refund_acknowledgement_required",
                refundedPayment: refundedPaymentFixture,
                message: "Private backend restoration refusal detail",
              });
            }
            const cache = yield* invalidation;
            yield* cache.invalidate([
              workspaceCacheTag(workspaceCacheTags.reservationRecords),
            ]);
            return restoreSuccess;
          }),
      }),
      withdrawals: Layer.mock(WithdrawalService)({
        settleNow: (contract) =>
          Effect.gen(function* () {
            yield* record("settleWithdrawal", contract);
            yield* failIfUnavailable();
            const mode = withdrawalMode?.() ?? "settled";
            if (mode === "missing") return Option.none();
            if (mode === "unavailable") {
              return yield* new WithdrawalUnavailableError({
                message: "Private withdrawal outage detail",
              });
            }
            const cache = yield* invalidation;
            yield* cache.invalidate([
              workspaceCacheTag(workspaceCacheTags.reservationRecords),
            ]);
            return Option.some({
              outcome: "settled" as const,
              withdrawal: contractWithdrawal,
            });
          }),
      }),
      access: Layer.mock(ReservationAccessAdministration)({
        mutate: (input) =>
          Effect.gen(function* () {
            yield* record("mutateAccess", input);
            yield* failIfUnavailable();
            if (accessFailure?.() === "invalid_state") {
              return yield* new ReservationAccessAdministrationError({
                reason: "invalid_state",
                message: "Private access recovery refusal detail",
              });
            }
            const cache = yield* invalidation;
            yield* cache.invalidate([
              workspaceCacheTag(workspaceCacheTags.reservationRecords),
            ]);
            return accessGrantIssued;
          }),
      }),
    };

    return {
      calls,
      grantLookups: access.grantLookups,
      forwardedCookies: access.forwardedCookies,
      actionLog: access.actionLog,
      answer: serveAdministrationApi(target, disposables, (path) =>
        RpcServer.layerHttp({
          group: AdminReservationsRpcs,
          path,
          protocol: "http",
          disableFatalDefects: true,
        }).pipe(
          Layer.provide(
            Layer.mergeAll(
              adminReservationsRpcHandlersOver(reads, writes).pipe(
                Layer.provide(StandaloneHostFeatureFlagSources)
              ),
              access.layer,
              WorkspaceRpcSerialization,
              Logger.layer([])
            )
          )
        )
      ),
    };
  };

  const malformedRpcs = RpcGroup.make(
    Rpc.make("AdminReservations.getReservation", {
      payload: Schema.Struct({ reservationId: Schema.String }),
      success: Schema.Struct({ broken: Schema.String }),
      error: AdminReservationsUnavailable,
    }),
    Rpc.make("AdminReservations.listBookings", {
      payload: Schema.Struct({ date: Schema.String }),
      success: Schema.Struct({ broken: Schema.String }),
      error: AdminReservationsUnavailable,
    }),
    Rpc.make("AdminReservations.findReservationId", {
      payload: Schema.Struct({ identifier: Schema.String }),
      success: Schema.Struct({ broken: Schema.String }),
      error: AdminReservationsUnavailable,
    })
  )
    .middleware(RequireAdministrator)
    .middleware(CallerContext);

  const serveMalformedReservationsApi = (
    target: PreviewProofTarget,
    disposables: (() => Promise<void>)[]
  ) => {
    const access = recordAdministratorAccess({ getSession: signedInOperator });
    return {
      answer: serveAdministrationApi(target, disposables, (path) =>
        RpcServer.layerHttp({
          group: malformedRpcs,
          path,
          protocol: "http",
          disableFatalDefects: true,
        }).pipe(
          Layer.provide(
            Layer.mergeAll(
              malformedRpcs.toLayer({
                "AdminReservations.getReservation": () =>
                  Effect.succeed({ broken: "detail" }),
                "AdminReservations.listBookings": () =>
                  Effect.succeed({ broken: "bookings" }),
                "AdminReservations.findReservationId": () =>
                  Effect.succeed({ broken: "lookup" }),
              }),
              access.layer,
              WorkspaceRpcSerialization,
              Logger.layer([])
            )
          )
        )
      ),
    };
  };

  return {
    accessGrantIssued,
    bookingDetail,
    bookingId,
    bookingPage,
    cancelSuccess,
    contractWithdrawal,
    missingBookingId,
    missingReservationId,
    noisyCookies,
    operator,
    otherSessionCookie,
    outcomeOf,
    refundedPaymentFixture,
    reservationDetail,
    reservationId,
    restoreSuccess,
    secondOperator,
    serveMalformedReservationsApi,
    serveReservationsApi,
    sessionCookie,
  };
};

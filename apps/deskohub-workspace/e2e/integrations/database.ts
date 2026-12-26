import { deepStrictEqual } from "node:assert/strict";
import type { DotyposCustomerId } from "@deskohub/dotypos";
import {
  NexiOperationIdSchema,
  NexiWebhookEventIdSchema,
} from "@deskohub/nexi";
import {
  and,
  asc,
  count,
  desc,
  eq,
  gte,
  ilike,
  inArray,
  isNotNull,
  ne,
  or,
  sql,
} from "drizzle-orm";
import { Effect, Schedule, Schema } from "effect";
import {
  FetchHttpClient,
  HttpClient,
  HttpClientRequest,
  type HttpClientResponse,
} from "effect/http";
import type { DatabaseClient } from "@/db/database-client";
import type {
  DiscountCodeClaimState,
  PaymentState,
  ReferralInvitationClaimState,
} from "@/db/schema";
import {
  accountingDocumentSnapshots,
  discountApplications,
  discountCodeRedemptions,
  latePaymentRecoveries,
  legalEvidenceEvents,
  mockPaymentSessions,
  paymentAttempts,
  referralAttributions,
  referralInvitationClaims,
  voucherRedemptions,
  vouchers,
  webhookEvents,
  workspaceReservations,
} from "@/db/schema";
import type {
  PaymentAttemptId,
  StoredWebhookEventId,
} from "@/features/checkout/checkout-identifiers";
import type { LegalEvidenceAcknowledgements } from "@/features/checkout/legal-evidence";
import type { DiscountAdjustment } from "@/features/discounts/contracts";
import type { VoucherId } from "@/features/discounts/persistence-contracts";
import { orderIdSchema } from "@/features/order";
import type { WorkspaceReservationId } from "@/features/reservation/persistence-contracts";
import type { Money } from "@/shared/money/money";
import { findNexiVerificationOutage } from "../checkout/nexi-payment-retry-refusal";
import { matchesExpectedReservationDetails } from "../checkout/reservation-details";
import type { DatasourceConfig, WorkspaceE2EConfig } from "../config";
import type { E2EPaymentProvider } from "../e2e-env";
import {
  isNexiWebhookDiagnosticCode,
  toWorkspaceE2EError,
  tryWorkspaceE2ESync,
  type WorkspaceE2EDiagnosticCode,
  WorkspaceE2EError,
  withWorkspaceE2EDiagnosticCode,
  workspaceE2EError,
} from "../errors";
import { pollUntil } from "../polling";
import { assert, log } from "../runtime";
import {
  workspaceE2EPollInitialIntervalMs,
  workspaceE2EPollIntervalMs,
} from "../timeouts";
import type {
  CheckoutData,
  CheckoutRow,
  PaymentTerminalScenario,
} from "../types";
import { makeUrl } from "../urls";
import { E2EDatabase } from "./database.service";
import {
  runDatabaseOperation,
  runRetrySafeDatabaseOperation,
} from "./database-operation";

export const requireProviderSessionRowAfterRedirect = (
  orderId: WorkspaceReservationId,
  options: {
    readonly onRow?: (row: CheckoutRow) => void;
    readonly savedCard?: boolean | undefined;
    readonly paymentProvider: E2EPaymentProvider;
    readonly timeoutMs: number;
  }
): Effect.Effect<HostedProviderSessionRow, WorkspaceE2EError, E2EDatabase> =>
  Effect.gen(function* () {
    const { db } = yield* E2EDatabase;
    return yield* waitForProviderSessionRowAfterRedirect(
      readCheckoutRowFromDatabase(db, orderId).pipe(
        withWorkspaceE2EDiagnosticCode(
          "provider_session_row_read_failed_after_redirect"
        )
      ),
      {
        ...options,
        initialIntervalMs: workspaceE2EPollInitialIntervalMs.database,
        intervalMs: workspaceE2EPollIntervalMs.datasource,
      }
    ).pipe(
      Effect.flatMap((row) =>
        tryWorkspaceE2ESync("check hosted payment attempt provider", () => {
          assert(
            row.provider === options.paymentProvider,
            `expected a ${options.paymentProvider} payment attempt after the hosted redirect`
          );
          return { ...row, provider: options.paymentProvider };
        })
      )
    );
  });

export const waitForProviderSessionRowAfterRedirect = (
  readRow: Effect.Effect<CheckoutRow | undefined, WorkspaceE2EError>,
  options: {
    readonly initialIntervalMs?: number;
    readonly intervalMs: number;
    readonly onRow?: (row: CheckoutRow) => void;
    readonly savedCard?: boolean | undefined;
    readonly timeoutMs: number;
  }
): Effect.Effect<ProviderSessionRow, WorkspaceE2EError> => {
  let lastRow: CheckoutRow | undefined;
  return pollUntil(
    readRow.pipe(
      Effect.tap((row) =>
        row
          ? Effect.sync(() => {
              lastRow = row;
              options.onRow?.(row);
            })
          : Effect.void
      ),
      Effect.map((row) =>
        isProviderSessionRow(row, options.savedCard) ? row : undefined
      )
    ),
    {
      initialIntervalMs: options.initialIntervalMs,
      intervalMs: options.intervalMs,
      label: "provider session row after hosted redirect",
      timeoutMs: options.timeoutMs,
    }
  ).pipe(
    Effect.mapError((error) =>
      error.diagnosticCode
        ? error
        : new WorkspaceE2EError({
            cause: error,
            diagnosticCode:
              getProviderSessionRowDiagnosticCode(lastRow, options.savedCard) ??
              "provider_session_reservation_missing_after_redirect",
            message:
              "Provider session row did not satisfy the hosted redirect persistence invariant.",
            operation: "read provider session row after hosted redirect",
            reason: error.reason,
          })
    )
  );
};

// A saved-card URL is handed directly to the author and must never be
// available for reopening via a shared Pay link or a reservation recipient.
const hasExpectedPaymentPage = (row: CheckoutRow, savedCard = false) =>
  savedCard
    ? row.provider === "nexi" && row.provider_redirect_url === null
    : Boolean(row.provider_redirect_url);

export const getProviderSessionRowDiagnosticCode = (
  row: CheckoutRow | undefined,
  savedCard = false
): WorkspaceE2EDiagnosticCode | undefined => {
  if (!row) return "provider_session_reservation_missing_after_redirect";
  if (!row.payment_attempt_id) {
    return "provider_session_active_attempt_missing_after_redirect";
  }
  if (
    !row.provider_order_id ||
    !row.security_token ||
    row.amount_value === null ||
    !row.currency ||
    !hasExpectedPaymentPage(row, savedCard)
  ) {
    return "provider_session_fields_missing_after_redirect";
  }
  return undefined;
};

type ProviderSessionRow = CheckoutRow & {
  readonly amount_value: number;
  readonly currency: string;
  readonly payment_attempt_id: NonNullable<CheckoutRow["payment_attempt_id"]>;
  readonly provider_order_id: NonNullable<CheckoutRow["provider_order_id"]>;
  readonly security_token: string;
};

export type HostedProviderSessionRow = ProviderSessionRow & {
  readonly provider: E2EPaymentProvider;
};

const isProviderSessionRow = (
  row: CheckoutRow | undefined,
  savedCard = false
): row is ProviderSessionRow =>
  row !== undefined &&
  getProviderSessionRowDiagnosticCode(row, savedCard) === undefined;

/**
 * Sends the payment's notification again, as Nexi would. The app checks it with
 * Nexi and answers 500 when Nexi can't be asked, so that it is sent again.
 * When the app's own log proves that, so does this, a few times.
 */
export const replayPaymentWebhook = (
  config: WorkspaceE2EConfig,
  row: CheckoutRow,
  findVerificationOutage = findNexiVerificationOutage
): Effect.Effect<void, WorkspaceE2EError, HttpClient.HttpClient> =>
  sendPaymentWebhook(config, row, findVerificationOutage).pipe(
    Effect.retry({
      schedule: Schedule.spaced("5 seconds"),
      times: 2,
      while: ({ diagnosticCode }) =>
        diagnosticCode === "nexi_order_lookup_unavailable",
    })
  );

const sendPaymentWebhook = (
  config: WorkspaceE2EConfig,
  row: CheckoutRow,
  findVerificationOutage: typeof findNexiVerificationOutage
): Effect.Effect<void, WorkspaceE2EError, HttpClient.HttpClient> =>
  Effect.gen(function* () {
    const paymentProvider = row.provider;
    const isNexi = paymentProvider === "nexi";
    const providerName = isNexi ? "Nexi" : "Mock payment";
    const operation = `replay ${providerName} webhook`;
    yield* tryWorkspaceE2ESync("assert payment webhook replay row", () => {
      assert(
        (paymentProvider === "nexi" || paymentProvider === "mock") &&
          (config.paymentProvider === "fallback" ||
            config.paymentProvider === paymentProvider),
        "webhook replay provider mismatch"
      );
      assert(
        row.payment_attempt_id,
        "payment attempt id missing before replay"
      );
      assert(row.provider_order_id, "provider order id missing before replay");
      assert(row.security_token, "security token missing before replay");
      if (isNexi) {
        assert(row.amount_value, "amount missing before replay");
        assert(row.currency, "currency missing before replay");
      }
    });

    const webhookUrl = yield* makeUrl(
      "build payment webhook replay URL",
      isNexi
        ? "/api/preview-payments/nexi"
        : "/api/preview-payments/mock-payment",
      config.baseUrl
    );
    const httpClient = yield* HttpClient.HttpClient;
    const sentAt = Temporal.Now.instant();
    const response = yield* HttpClientRequest.post(webhookUrl).pipe(
      HttpClientRequest.setHeaders(previewWebhookHeaders(config)),
      HttpClientRequest.bodyJson(
        isNexi
          ? {
              eventId: NexiWebhookEventIdSchema.make(
                `workspace-e2e-nexi-${row.reservation_id}`
              ),
              eventTime: new Date().toISOString(),
              securityToken: row.security_token,
              operation: {
                orderId: row.provider_order_id,
                operationId:
                  row.last_provider_operation_id ??
                  NexiOperationIdSchema.make(
                    `workspace-e2e-${row.reservation_id}`
                  ),
                operationType: "CAPTURE",
                operationResult: "EXECUTED",
                operationTime: new Date().toISOString(),
                operationAmount: String(row.amount_value),
                operationCurrency: row.currency,
              },
            }
          : {
              eventId: `workspace-e2e-mock-${row.payment_attempt_id}`,
              paymentId: row.provider_order_id,
              token: row.security_token,
            }
      ),
      Effect.flatMap(httpClient.execute),
      Effect.provideService(FetchHttpClient.RequestInit, {
        redirect: "manual",
      }),
      Effect.mapError((cause) => toWorkspaceE2EError(operation, cause))
    );
    if (response.status < 200 || response.status >= 300) {
      const diagnosticCode = isNexi
        ? yield* readNexiWebhookDiagnosticCode(response)
        : undefined;
      if (
        diagnosticCode === "nexi_webhook_verification_failed" &&
        (yield* findVerificationOutage(config.previewLogs, {
          at: sentAt,
          vercelId: response.headers["x-vercel-id"],
        }))
      )
        return yield* workspaceE2EError(
          "Nexi did not answer the app's check of the replayed notification",
          { diagnosticCode: "nexi_order_lookup_unavailable", operation }
        );
      return yield* workspaceE2EError(
        `${providerName} webhook replay failed with ${response.status}`,
        {
          ...(diagnosticCode ? { diagnosticCode } : {}),
          operation,
        }
      );
    }
    log(`${providerName} webhook replay accepted`);
  });

const decodeNexiWebhookDiagnostic = Schema.decodeUnknownEffect(
  Schema.Struct({ code: Schema.String })
);

const readNexiWebhookDiagnosticCode = (
  response: HttpClientResponse.HttpClientResponse
) =>
  response.json.pipe(
    Effect.flatMap(decodeNexiWebhookDiagnostic),
    Effect.map(({ code }) =>
      isNexiWebhookDiagnosticCode(code) ? code : undefined
    ),
    Effect.orElseSucceed(() => undefined)
  );

const previewWebhookHeaders = (config: WorkspaceE2EConfig) => ({
  "content-type": "application/json",
  ...(config.bypassSecret
    ? { "x-vercel-protection-bypass": config.bypassSecret }
    : {}),
});

export const validatePostgres = (
  config: DatasourceConfig & { readonly paymentProvider: E2EPaymentProvider },
  data: CheckoutData,
  orderId: WorkspaceReservationId,
  onRow?: (row: CheckoutRow) => void
): Effect.Effect<CheckoutRow, WorkspaceE2EError, E2EDatabase> =>
  Effect.gen(function* () {
    const { db } = yield* E2EDatabase;
    const row = yield* pollUntil(
      readCheckoutRowFromDatabase(db, orderId).pipe(
        Effect.tap((row) =>
          row ? Effect.sync(() => onRow?.(row)) : Effect.void
        ),
        Effect.map((row) =>
          row && isPostgresComplete(row, config) ? row : undefined
        )
      ),
      {
        initialIntervalMs: workspaceE2EPollInitialIntervalMs.database,
        intervalMs: workspaceE2EPollIntervalMs.datasource,
        label: `Postgres checkout rows for ${orderId}`,
        timeoutMs: config.timeouts.datasource,
      }
    ).pipe(
      withWorkspaceE2EDiagnosticCode("postgres_checkout_row_convergence_failed")
    );

    yield* assertPostgresRow(row, data, config).pipe(
      withWorkspaceE2EDiagnosticCode("postgres_checkout_row_assertion_failed")
    );
    yield* assertLegalEvidence(db, orderId, data.locale).pipe(
      withWorkspaceE2EDiagnosticCode(
        "postgres_legal_evidence_validation_failed"
      )
    );
    yield* assertNoLocalPii(
      db,
      orderId,
      row.payment_attempt_id,
      row.webhook_id,
      data
    ).pipe(
      withWorkspaceE2EDiagnosticCode("postgres_local_pii_validation_failed")
    );
    log("Postgres checkout tables validated");
    return row;
  });

export interface ExpectedDiscountApplication {
  readonly adjustment: DiscountAdjustment;
  readonly hasExpiration?: boolean;
  readonly label: string;
  readonly redemptionState?: "redeemed";
}

export const validateDiscountApplications = (
  config: DatasourceConfig,
  orderId: WorkspaceReservationId,
  expected: readonly ExpectedDiscountApplication[]
): Effect.Effect<void, WorkspaceE2EError, E2EDatabase> =>
  Effect.gen(function* () {
    const { db } = yield* E2EDatabase;
    const rows = yield* runRetrySafeDatabaseOperation(
      "read checkout discount applications",
      db
        .select({
          sequence: discountApplications.sequence,
          label: discountApplications.label,
          adjustment: sql<
            DiscountApplicationRow["adjustment"]
          >`${discountApplications.adjustment}`,
          subtotal_before_value: discountApplications.subtotalBeforeValue,
          subtotal_before_exponent: discountApplications.subtotalBeforeExponent,
          subtotal_before_currency: discountApplications.subtotalBeforeCurrency,
          applied_amount_value: discountApplications.appliedAmountValue,
          applied_amount_exponent: discountApplications.appliedAmountExponent,
          applied_amount_currency: discountApplications.appliedAmountCurrency,
          subtotal_after_value: discountApplications.subtotalAfterValue,
          subtotal_after_exponent: discountApplications.subtotalAfterExponent,
          subtotal_after_currency: discountApplications.subtotalAfterCurrency,
          expires_at: discountApplications.expiresAt,
          countdown_starts_at: discountApplications.countdownStartsAt,
          redemption_state: sql<DiscountCodeClaimState | null>`coalesce(${discountCodeRedemptions.state}, ${voucherRedemptions.state})`,
          redeemed_at: sql<Date | null>`coalesce(${discountCodeRedemptions.redeemedAt}, ${voucherRedemptions.redeemedAt})`,
        })
        .from(discountApplications)
        .leftJoin(
          discountCodeRedemptions,
          eq(discountCodeRedemptions.applicationId, discountApplications.id)
        )
        .leftJoin(
          voucherRedemptions,
          eq(voucherRedemptions.applicationId, discountApplications.id)
        )
        // A checkout may restart its payment; only the active attempt counts.
        .innerJoin(
          workspaceReservations,
          and(
            eq(
              workspaceReservations.id,
              discountApplications.workspaceReservationId
            ),
            eq(
              workspaceReservations.activePaymentAttemptId,
              discountApplications.paymentAttemptId
            )
          )
        )
        .where(eq(discountApplications.workspaceReservationId, orderId))
        .orderBy(asc(discountApplications.sequence))
    );

    yield* tryWorkspaceE2ESync("assert checkout discount applications", () =>
      assertDiscountApplications(rows, expected, config.expectedCurrency)
    );
    log("Discount applications validated");
  });

export interface DiscountApplicationRow {
  readonly adjustment: DiscountAdjustment;
  readonly applied_amount_currency: string;
  readonly applied_amount_exponent: number;
  readonly applied_amount_value: number;
  readonly countdown_starts_at: Date | Temporal.Instant | null;
  readonly expires_at: Date | Temporal.Instant | null;
  readonly label: string;
  readonly redeemed_at: Date | Temporal.Instant | null;
  readonly redemption_state: DiscountCodeClaimState | null;
  readonly sequence: number;
  readonly subtotal_after_currency: string;
  readonly subtotal_after_exponent: number;
  readonly subtotal_after_value: number;
  readonly subtotal_before_currency: string;
  readonly subtotal_before_exponent: number;
  readonly subtotal_before_value: number;
}

export const assertDiscountApplications = (
  rows: readonly DiscountApplicationRow[],
  expected: readonly ExpectedDiscountApplication[],
  expectedCurrency: string
) => {
  assert(
    rows.length === expected.length,
    `expected ${expected.length} discount applications`
  );
  expected.forEach((expectation, index) => {
    const row = rows[index];
    assert(row, `discount application ${index} missing`);
    assert(row.sequence === index, `unexpected discount sequence ${index}`);
    assert(
      row.label === expectation.label,
      `unexpected discount label at sequence ${index}`
    );
    deepStrictEqual(
      row.adjustment,
      expectation.adjustment,
      `unexpected discount adjustment at sequence ${index}`
    );
    const expectedAppliedValue =
      expectation.adjustment.kind === "percentage"
        ? Math.round(
            (row.subtotal_before_value * expectation.adjustment.basisPoints) /
              10_000
          )
        : Math.min(
            row.subtotal_before_value,
            expectation.adjustment.amount.value
          );
    assert(
      row.applied_amount_value === expectedAppliedValue,
      `unexpected discount benefit at sequence ${index}`
    );
    assert(
      row.subtotal_before_value - row.applied_amount_value ===
        row.subtotal_after_value,
      `discount money mismatch at sequence ${index}`
    );
    assert(
      row.applied_amount_value > 0,
      `discount amount must be positive at sequence ${index}`
    );
    assert(
      row.subtotal_before_currency === expectedCurrency &&
        row.applied_amount_currency === expectedCurrency &&
        row.subtotal_after_currency === expectedCurrency,
      `unexpected discount currency at sequence ${index}`
    );
    assert(
      row.subtotal_before_exponent === row.applied_amount_exponent &&
        row.applied_amount_exponent === row.subtotal_after_exponent,
      `unexpected discount exponent at sequence ${index}`
    );
    if (index > 0) {
      assert(
        row.subtotal_before_value === rows[index - 1]?.subtotal_after_value,
        `discount subtotal chain broke at sequence ${index}`
      );
    }
    if (expectation.hasExpiration) {
      assert(row.expires_at, `discount expiration ${index} missing`);
      assert(
        row.countdown_starts_at,
        `discount countdown start ${index} missing`
      );
    } else {
      assert(
        row.expires_at === null,
        `unexpected discount expiration at sequence ${index}`
      );
      assert(
        row.countdown_starts_at === null,
        `unexpected discount countdown at sequence ${index}`
      );
    }
    assert(
      row.redemption_state === (expectation.redemptionState ?? null),
      `unexpected discount redemption state at sequence ${index}`
    );
    if (expectation.redemptionState === "redeemed") {
      assert(row.redeemed_at, `discount redemption timestamp ${index} missing`);
    }
  });
};

export const assertNoDiscountPaymentState = (
  orderId: WorkspaceReservationId
): Effect.Effect<void, WorkspaceE2EError, E2EDatabase> =>
  Effect.gen(function* () {
    const { db } = yield* E2EDatabase;
    const [[attempts], [applications], [redemptions]] =
      yield* runRetrySafeDatabaseOperation(
        "read unavailable-code payment state",
        Effect.all(
          [
            db
              .select({ count: count() })
              .from(paymentAttempts)
              .where(eq(paymentAttempts.workspaceReservationId, orderId)),
            db
              .select({ count: count() })
              .from(discountApplications)
              .where(eq(discountApplications.workspaceReservationId, orderId)),
            db
              .select({ count: count() })
              .from(discountCodeRedemptions)
              .innerJoin(
                discountApplications,
                eq(
                  discountApplications.id,
                  discountCodeRedemptions.applicationId
                )
              )
              .where(eq(discountApplications.workspaceReservationId, orderId)),
          ],
          { concurrency: "unbounded" }
        )
      );

    yield* tryWorkspaceE2ESync("assert unavailable-code payment state", () => {
      assert(attempts, "unavailable-code attempt count missing");
      assert(applications, "unavailable-code application count missing");
      assert(redemptions, "unavailable-code redemption count missing");
      assert(attempts.count === 0, "unavailable code created payment attempt");
      assert(
        applications.count === 0,
        "unavailable code created discount application"
      );
      assert(
        redemptions.count === 0,
        "unavailable code created discount redemption"
      );
    });
    log("Unavailable discount code created no payment state");
  });

export const validateVoucherRedemptions = (
  config: DatasourceConfig,
  voucherId: VoucherId,
  expected: readonly {
    readonly adjustmentValue: number;
    readonly appliedValue: number;
    readonly orderId: WorkspaceReservationId;
    readonly subtotalAfter: "positive" | "zero";
  }[],
  creditPerRun: Money
): Effect.Effect<void, WorkspaceE2EError, E2EDatabase> =>
  Effect.gen(function* () {
    const { db } = yield* E2EDatabase;
    const rows = yield* runRetrySafeDatabaseOperation(
      "read voucher redemption history",
      db
        .select({
          adjustment: sql<
            VoucherRedemptionRow["adjustment"]
          >`${discountApplications.adjustment}`,
          appliedAmountCurrency: discountApplications.appliedAmountCurrency,
          appliedAmountExponent: discountApplications.appliedAmountExponent,
          appliedAmountValue: discountApplications.appliedAmountValue,
          claimState: voucherRedemptions.state,
          issuedAmountCurrency: vouchers.issuedAmountCurrency,
          issuedAmountExponent: vouchers.issuedAmountExponent,
          issuedAmountValue: vouchers.issuedAmountValue,
          redeemedAt: voucherRedemptions.redeemedAt,
          reservationId: discountApplications.workspaceReservationId,
          subtotalAfterValue: discountApplications.subtotalAfterValue,
          subtotalBeforeValue: discountApplications.subtotalBeforeValue,
        })
        .from(voucherRedemptions)
        .innerJoin(
          discountApplications,
          eq(discountApplications.id, voucherRedemptions.applicationId)
        )
        .innerJoin(vouchers, eq(vouchers.id, voucherRedemptions.voucherId))
        .where(
          and(
            eq(voucherRedemptions.voucherId, voucherId),
            inArray(voucherRedemptions.state, ["reserved", "redeemed"])
          )
        )
    );

    yield* tryWorkspaceE2ESync("assert voucher redemption history", () => {
      assert(expected.length > 0, "expected at least one voucher checkout");
      const currentRows = expected.map((expectation) => {
        const [row, ...duplicates] = rows.filter(
          ({ reservationId }) => reservationId === expectation.orderId
        );
        assert(
          row && duplicates.length === 0,
          "expected one voucher claim per checkout"
        );
        return { row, expectation };
      });

      currentRows.forEach(({ row, expectation }) => {
        assert(row.claimState === "redeemed", "voucher claim was not redeemed");
        assert(row.redeemedAt, "voucher redemption timestamp missing");
        assert(
          row.adjustment.kind === "fixed" &&
            row.adjustment.amount?.value === expectation.adjustmentValue,
          "unexpected remaining voucher adjustment"
        );
        assert(
          row.appliedAmountValue === expectation.appliedValue &&
            row.subtotalBeforeValue - row.appliedAmountValue ===
              row.subtotalAfterValue,
          "voucher did not cover the expected checkout subtotal"
        );
        assert(
          expectation.subtotalAfter === "zero"
            ? row.subtotalAfterValue === 0
            : row.subtotalAfterValue > 0,
          "voucher left an unexpected checkout balance"
        );
        assert(
          row.appliedAmountCurrency === config.expectedCurrency &&
            row.appliedAmountExponent === creditPerRun.exponent,
          "unexpected voucher application money"
        );
      });
      assert(
        currentRows.reduce(
          (sum, { row }) => sum + row.appliedAmountValue,
          0
        ) === creditPerRun.value,
        "current checkouts did not consume the seeded voucher credit"
      );

      const issuedValue = rows[0]?.issuedAmountValue;
      assert(
        issuedValue !== null && issuedValue !== undefined,
        "voucher issued credit missing"
      );
      assert(
        rows.every(
          (row) =>
            row.issuedAmountValue === issuedValue &&
            row.issuedAmountCurrency === creditPerRun.currency &&
            row.issuedAmountExponent === creditPerRun.exponent
        ),
        "voucher issued credit changed across claims"
      );
      assert(
        rows.reduce((sum, row) => sum + row.appliedAmountValue, 0) ===
          issuedValue,
        "voucher should be exhausted after the expected checkouts"
      );
    });
    log("Voucher redemption history validated");
  });

interface VoucherRedemptionRow {
  readonly adjustment: {
    readonly amount?: Money;
    readonly kind?: string;
  };
}

export const validateInternalPostgres = (
  config: DatasourceConfig,
  data: CheckoutData,
  orderId: WorkspaceReservationId,
  onRow?: (row: CheckoutRow) => void
): Effect.Effect<CheckoutRow, WorkspaceE2EError, E2EDatabase> =>
  Effect.gen(function* () {
    const { db } = yield* E2EDatabase;
    const row = yield* pollUntil(
      readCheckoutRowFromDatabase(db, orderId).pipe(
        Effect.tap((checkoutRow) =>
          checkoutRow ? Effect.sync(() => onRow?.(checkoutRow)) : Effect.void
        ),
        Effect.map((checkoutRow) =>
          checkoutRow && isInternalPostgresComplete(checkoutRow, config)
            ? checkoutRow
            : undefined
        )
      ),
      {
        initialIntervalMs: workspaceE2EPollInitialIntervalMs.database,
        intervalMs: workspaceE2EPollIntervalMs.datasource,
        label: `internal Postgres checkout rows for ${orderId}`,
        timeoutMs: config.timeouts.datasource,
      }
    );

    yield* assertInternalPostgresRow(row, data, config);
    yield* assertInternalDiscountState(db, row);
    yield* assertLegalEvidence(db, orderId, data.locale);
    yield* assertNoLocalPii(
      db,
      orderId,
      row.payment_attempt_id,
      row.webhook_id,
      data
    );
    log("Internal Postgres checkout tables validated");
    return row;
  });

export const checkoutRowSelection = {
  reservation_id: workspaceReservations.id,
  checkout_session_key: workspaceReservations.checkoutSessionKey,
  checkout_attempt_key: workspaceReservations.checkoutAttemptKey,
  correlation_id: workspaceReservations.correlationId,
  dotypos_customer_id: workspaceReservations.dotyposCustomerId,
  dotypos_reservation_id: workspaceReservations.dotyposReservationId,
  reservation_state: workspaceReservations.reservationState,
  payment_state: workspaceReservations.paymentState,
  fulfillment_state: workspaceReservations.fulfillmentState,
  active_payment_attempt_id: workspaceReservations.activePaymentAttemptId,
  reservation_details: workspaceReservations.reservationDetails,
  locale: workspaceReservations.locale,
  reservation_created_at: workspaceReservations.reservationCreatedAt,
  reservation_hold_expires_at: workspaceReservations.reservationHoldExpiresAt,
  reservation_confirmed_at: workspaceReservations.reservationConfirmedAt,
  reservation_cancelled_at: workspaceReservations.reservationCancelledAt,
  reservation_hold_expired_at: workspaceReservations.reservationHoldExpiredAt,
  paid_at: workspaceReservations.paidAt,
  fulfilled_at: workspaceReservations.fulfilledAt,
  fulfillment_failed_at: workspaceReservations.fulfillmentFailedAt,
  failure_code: workspaceReservations.failureCode,
  fulfillment_failure_code: workspaceReservations.fulfillmentFailureCode,
  payment_attempt_id: paymentAttempts.id,
  provider: paymentAttempts.provider,
  provider_order_id: paymentAttempts.providerOrderId,
  security_token: paymentAttempts.securityToken,
  payment_attempt_state: paymentAttempts.state,
  payment_attempt_created_at: paymentAttempts.createdAt,
  amount_value: paymentAttempts.amountValue,
  amount_exponent: paymentAttempts.amountExponent,
  currency: paymentAttempts.currency,
  provider_redirect_url: paymentAttempts.providerRedirectUrl,
  last_webhook_event_id: paymentAttempts.lastWebhookEventId,
  last_provider_operation_id: paymentAttempts.lastProviderOperationId,
  last_provider_status: paymentAttempts.lastProviderStatus,
  payment_failure_code: paymentAttempts.failureCode,
  webhook_id: webhookEvents.id,
  webhook_provider: webhookEvents.provider,
  webhook_event_id: webhookEvents.eventId,
  webhook_provider_order_id: webhookEvents.providerOrderId,
  webhook_processed_at: webhookEvents.processedAt,
  webhook_state: webhookEvents.state,
  webhook_error_code: webhookEvents.errorCode,
} satisfies Record<keyof CheckoutRow, unknown>;

const readCheckoutRowFromDatabase = (
  db: DatabaseClient,
  orderId: WorkspaceReservationId
): Effect.Effect<CheckoutRow | undefined, WorkspaceE2EError> =>
  runRetrySafeDatabaseOperation(
    "read checkout row",
    db
      .select(checkoutRowSelection)
      .from(workspaceReservations)
      .leftJoin(
        paymentAttempts,
        eq(paymentAttempts.id, workspaceReservations.activePaymentAttemptId)
      )
      .leftJoin(
        webhookEvents,
        and(
          eq(webhookEvents.provider, paymentAttempts.provider),
          eq(webhookEvents.eventId, paymentAttempts.lastWebhookEventId)
        )
      )
      .where(eq(workspaceReservations.id, orderId))
      .limit(1)
  ).pipe(Effect.map((rows) => rows[0]));

/** The order's newest payment attempt, for a booking or a pass. */
export const readLatestPaymentStart = Effect.fnUntraced(function* (
  orderId: string
) {
  const { db } = yield* E2EDatabase;
  const [attempt] = yield* runRetrySafeDatabaseOperation(
    "read payment start",
    db
      .select({
        payment_attempt_id: paymentAttempts.id,
        payment_attempt_created_at: paymentAttempts.createdAt,
        provider: paymentAttempts.provider,
        security_token: paymentAttempts.securityToken,
        payment_attempt_state: paymentAttempts.state,
      })
      .from(paymentAttempts)
      .where(eq(paymentAttempts.orderId, orderIdSchema.make(orderId)))
      .orderBy(desc(paymentAttempts.createdAt), desc(paymentAttempts.id))
      .limit(1)
  );
  return attempt;
});

export type PaymentStartRow = NonNullable<
  Effect.Success<ReturnType<typeof readLatestPaymentStart>>
>;

export const readCheckoutRow = (
  orderId: WorkspaceReservationId
): Effect.Effect<CheckoutRow | undefined, WorkspaceE2EError, E2EDatabase> =>
  Effect.gen(function* () {
    const { db } = yield* E2EDatabase;
    return yield* readCheckoutRowFromDatabase(db, orderId);
  });

/**
 * The referral facts recorded for one paid order's booked customer: its
 * attributions, every invitation claim, and the discount applications of the
 * order's active payment attempt that a claim may point at.
 */
export type ReferralInvitationPaymentRecord = {
  readonly activePaymentAttemptId: string | null;
  readonly applications: readonly {
    readonly adjustment: unknown;
    readonly id: string;
    readonly label: string;
    readonly paymentAttemptId: string;
  }[];
  readonly attributions: readonly {
    readonly referrerDotyposCustomerId: string;
  }[];
  readonly claims: readonly {
    readonly applicationId: string;
    readonly paymentAttemptId: string;
    readonly state: ReferralInvitationClaimState;
  }[];
  readonly dotyposCustomerId: string | null;
  readonly paymentState: PaymentState;
};

export const readReferralInvitationPayment = (
  orderId: WorkspaceReservationId
): Effect.Effect<
  ReferralInvitationPaymentRecord | undefined,
  WorkspaceE2EError,
  E2EDatabase
> =>
  Effect.gen(function* () {
    const { db } = yield* E2EDatabase;
    const [reservation] = yield* runRetrySafeDatabaseOperation(
      "read referral invitation reservation",
      db
        .select({
          activePaymentAttemptId: workspaceReservations.activePaymentAttemptId,
          dotyposCustomerId: workspaceReservations.dotyposCustomerId,
          paymentState: workspaceReservations.paymentState,
        })
        .from(workspaceReservations)
        .where(eq(workspaceReservations.id, orderId))
        .limit(1)
    );
    if (!reservation) return undefined;
    const customerId = reservation.dotyposCustomerId;
    const attemptId = reservation.activePaymentAttemptId;
    const [attributions, claims, applications] = yield* Effect.all([
      customerId === null
        ? Effect.succeed([])
        : runRetrySafeDatabaseOperation(
            "read referral attributions",
            db
              .select({
                referrerDotyposCustomerId:
                  referralAttributions.referrerDotyposCustomerId,
              })
              .from(referralAttributions)
              .where(
                eq(referralAttributions.invitedDotyposCustomerId, customerId)
              )
          ),
      customerId === null
        ? Effect.succeed([])
        : runRetrySafeDatabaseOperation(
            "read referral invitation claims",
            db
              .select({
                applicationId: referralInvitationClaims.applicationId,
                paymentAttemptId: referralInvitationClaims.paymentAttemptId,
                state: referralInvitationClaims.state,
              })
              .from(referralInvitationClaims)
              .where(
                eq(
                  referralInvitationClaims.invitedDotyposCustomerId,
                  customerId
                )
              )
          ),
      attemptId === null
        ? Effect.succeed([])
        : runRetrySafeDatabaseOperation(
            "read active attempt discount applications",
            db
              .select({
                adjustment: discountApplications.adjustment,
                id: discountApplications.id,
                label: discountApplications.label,
                paymentAttemptId: discountApplications.paymentAttemptId,
              })
              .from(discountApplications)
              .where(
                and(
                  eq(discountApplications.workspaceReservationId, orderId),
                  eq(discountApplications.paymentAttemptId, attemptId)
                )
              )
          ),
    ]);
    return {
      activePaymentAttemptId: attemptId,
      applications,
      attributions,
      claims,
      dotyposCustomerId: customerId,
      paymentState: reservation.paymentState,
    };
  });

export const waitForCheckoutRow = (
  config: DatasourceConfig,
  orderId: WorkspaceReservationId
): Effect.Effect<CheckoutRow, WorkspaceE2EError, E2EDatabase> =>
  Effect.gen(function* () {
    const { db } = yield* E2EDatabase;
    return yield* pollUntil(readCheckoutRowFromDatabase(db, orderId), {
      initialIntervalMs: workspaceE2EPollInitialIntervalMs.database,
      intervalMs: workspaceE2EPollIntervalMs.datasource,
      label: "checkout row",
      timeoutMs: config.timeouts.datasource,
    });
  });

export const readCleanupCheckoutRows = (
  createdAfter: Date,
  data: CheckoutData,
  customerIds: readonly DotyposCustomerId[]
): Effect.Effect<readonly CheckoutRow[], WorkspaceE2EError, E2EDatabase> =>
  Effect.gen(function* () {
    if (customerIds.length === 0) return [];
    const { db } = yield* E2EDatabase;
    const reservations = yield* runRetrySafeDatabaseOperation(
      "read checkout cleanup rows",
      db
        .select({ id: workspaceReservations.id })
        .from(workspaceReservations)
        .where(
          and(
            gte(
              workspaceReservations.reservationCreatedAt,
              Temporal.Instant.fromEpochMilliseconds(createdAfter.getTime())
            ),
            isNotNull(workspaceReservations.dotyposReservationId),
            inArray(workspaceReservations.dotyposCustomerId, [...customerIds]),
            ne(workspaceReservations.paymentState, "paid"),
            // Narrow by containment so snapshots carrying optional product
            // identity still match; the decoded rows are matched below.
            sql`${workspaceReservations.reservationDetails} @> ${JSON.stringify(data.expectedReservationDetails)}::jsonb`,
            eq(workspaceReservations.locale, data.locale)
          )
        )
        .orderBy(desc(workspaceReservations.reservationCreatedAt))
    );

    return yield* Effect.forEach(
      reservations,
      ({ id }) => readCheckoutRowFromDatabase(db, id),
      { concurrency: "unbounded" }
    ).pipe(
      Effect.map((rows) =>
        rows.filter(
          (row): row is CheckoutRow =>
            row !== undefined &&
            matchesExpectedReservationDetails(
              row.reservation_details,
              data.expectedReservationDetails
            )
        )
      )
    );
  });

export const markPaymentTerminalForE2E = (
  orderId: WorkspaceReservationId,
  session: Pick<
    HostedProviderSessionRow,
    "payment_attempt_id" | "provider" | "provider_order_id"
  >,
  scenario: PaymentTerminalScenario
): Effect.Effect<CheckoutRow, WorkspaceE2EError, E2EDatabase> =>
  Effect.gen(function* () {
    const { db } = yield* E2EDatabase;
    const { failureCode } = scenario;
    const paymentAttemptId = session.payment_attempt_id;
    const providerOperationId = NexiOperationIdSchema.make(
      `workspace-e2e-${scenario.state}-${orderId}`
    );
    const now = Temporal.Now.instant();

    yield* runDatabaseOperation(
      "mark payment attempt terminal state",
      db.transaction(
        Effect.fnUntraced(function* (tx) {
          const [attempt] = yield* tx
            .update(paymentAttempts)
            .set({
              state: scenario.state,
              failureCode,
              lastProviderOperationId: providerOperationId,
              lastProviderStatus: scenario.providerStatus,
              updatedAt: now,
            })
            .where(
              and(
                eq(paymentAttempts.id, paymentAttemptId),
                eq(paymentAttempts.workspaceReservationId, orderId),
                eq(paymentAttempts.provider, session.provider),
                eq(paymentAttempts.providerOrderId, session.provider_order_id),
                inArray(paymentAttempts.state, [
                  "created",
                  "pending",
                  scenario.state,
                ])
              )
            )
            .returning({ id: paymentAttempts.id });
          assert(
            attempt,
            "hosted attempt no longer matches the terminal fixture"
          );

          if (session.provider === "mock") {
            const [cancelledSession] = yield* tx
              .update(mockPaymentSessions)
              .set({
                cancelledAt: sql`coalesce(${mockPaymentSessions.cancelledAt}, ${now.toString()}::timestamptz)`,
              })
              .where(
                and(
                  eq(mockPaymentSessions.paymentId, session.provider_order_id),
                  eq(mockPaymentSessions.outcome, "pending")
                )
              )
              .returning({ id: mockPaymentSessions.paymentId });
            assert(
              cancelledSession,
              "pending mock session missing for cancellation"
            );
          }

          const [reservation] = yield* tx
            .update(workspaceReservations)
            .set({
              paymentState: scenario.state,
              failureCode,
              updatedAt: now,
            })
            .where(
              and(
                eq(workspaceReservations.id, orderId),
                eq(
                  workspaceReservations.activePaymentAttemptId,
                  paymentAttemptId
                ),
                eq(workspaceReservations.reservationState, "held"),
                inArray(workspaceReservations.paymentState, [
                  "pending",
                  scenario.state,
                ])
              )
            )
            .returning({ id: workspaceReservations.id });
          assert(
            reservation,
            "terminal fixture requires the active attempt on a held reservation"
          );
        })
      )
    );

    const row = yield* readCheckoutRowFromDatabase(db, orderId);
    return yield* tryWorkspaceE2ESync(
      "assert terminal checkout row exists",
      () => {
        assert(row, "terminal checkout row missing");
        return row;
      }
    );
  });

const latePaymentAbandonmentFailureCode =
  "payment_abandoned_after_provider_cutoff";

export const releaseReservationForLatePaymentRecoveryE2E = (
  orderId: WorkspaceReservationId,
  paymentAttemptId: PaymentAttemptId,
  options: { readonly removeAccountingSnapshot: boolean }
): Effect.Effect<CheckoutRow, WorkspaceE2EError, E2EDatabase> =>
  Effect.gen(function* () {
    const { db } = yield* E2EDatabase;
    const now = Temporal.Now.instant();

    const result = yield* runDatabaseOperation(
      "release reservation for late payment recovery",
      db.transaction(
        Effect.fnUntraced(function* (tx) {
          const [attempt] = yield* tx
            .update(paymentAttempts)
            .set({
              state: "expired",
              failureCode: latePaymentAbandonmentFailureCode,
              updatedAt: now,
            })
            .where(
              and(
                eq(paymentAttempts.id, paymentAttemptId),
                eq(paymentAttempts.workspaceReservationId, orderId),
                eq(paymentAttempts.state, "pending")
              )
            )
            .returning({ id: paymentAttempts.id });

          const [reservation] = yield* tx
            .update(workspaceReservations)
            .set({
              reservationState: "cancelled",
              paymentState: "expired",
              reservationHoldExpiredAt: now,
              reservationCancelledAt: now,
              failureCode: latePaymentAbandonmentFailureCode,
              updatedAt: now,
            })
            .where(
              and(
                eq(workspaceReservations.id, orderId),
                eq(
                  workspaceReservations.activePaymentAttemptId,
                  paymentAttemptId
                ),
                eq(workspaceReservations.reservationState, "held"),
                eq(workspaceReservations.paymentState, "pending")
              )
            )
            .returning({ id: workspaceReservations.id });

          const removedSnapshots = options.removeAccountingSnapshot
            ? yield* tx
                .delete(accountingDocumentSnapshots)
                .where(
                  eq(
                    accountingDocumentSnapshots.paymentAttemptId,
                    paymentAttemptId
                  )
                )
                .returning({
                  paymentAttemptId:
                    accountingDocumentSnapshots.paymentAttemptId,
                })
            : [];

          return { attempt, reservation, removedSnapshots };
        })
      )
    );

    yield* tryWorkspaceE2ESync(
      "assert released late-payment recovery fixture",
      () => {
        assert(result.attempt?.id === paymentAttemptId, "attempt not expired");
        assert(
          result.reservation?.id === orderId,
          "reservation was not released"
        );
        if (options.removeAccountingSnapshot) {
          assert(
            result.removedSnapshots[0]?.paymentAttemptId === paymentAttemptId,
            "accounting snapshot was not removed"
          );
        }
      }
    );

    const row = yield* readCheckoutRowFromDatabase(db, orderId);
    return yield* tryWorkspaceE2ESync(
      "assert released late-payment checkout row",
      () => {
        assert(row, "released late-payment checkout row missing");
        assert(
          row.reservation_state === "cancelled",
          "reservation not cancelled"
        );
        assert(row.payment_state === "expired", "payment not expired");
        assert(
          row.payment_attempt_state === "expired",
          "payment attempt not expired"
        );
        return row;
      }
    );
  });

type LatePaymentRecoveryExpectation =
  | { readonly state: "recovered" }
  | {
      readonly state: "refund_required";
      readonly failureCode: string;
    };

type ObservedLatePaymentRecovery = {
  readonly checkoutRow: CheckoutRow;
  readonly recovery: typeof latePaymentRecoveries.$inferSelect;
};

export const waitForLatePaymentRecoveryOutcome = (
  config: DatasourceConfig & { readonly paymentProvider: E2EPaymentProvider },
  orderId: WorkspaceReservationId,
  paymentAttemptId: PaymentAttemptId,
  originalDotyposReservationId: NonNullable<
    CheckoutRow["dotypos_reservation_id"]
  >,
  expected: LatePaymentRecoveryExpectation
): Effect.Effect<CheckoutRow, WorkspaceE2EError, E2EDatabase> =>
  Effect.gen(function* () {
    const { db } = yield* E2EDatabase;
    const observed = yield* pollUntil(
      Effect.gen(function* () {
        const [recovery] = yield* runRetrySafeDatabaseOperation(
          "read late payment recovery",
          db
            .select()
            .from(latePaymentRecoveries)
            .where(eq(latePaymentRecoveries.paymentAttemptId, paymentAttemptId))
            .limit(1)
        );
        if (recovery?.state !== expected.state) return undefined;

        const checkoutRow = yield* readCheckoutRowFromDatabase(db, orderId);
        if (!checkoutRow) return undefined;
        // Status-page verification can settle the recovery while the
        // replayed webhook is still being processed; wait for both.
        if (checkoutRow.webhook_state !== "processed") return undefined;
        if (
          expected.state === "recovered" &&
          checkoutRow.fulfillment_state !== "processing" &&
          checkoutRow.fulfillment_state !== "fulfilled"
        ) {
          return undefined;
        }
        return { checkoutRow, recovery };
      }),
      {
        initialIntervalMs: workspaceE2EPollInitialIntervalMs.database,
        intervalMs: workspaceE2EPollIntervalMs.datasource,
        label: `late payment recovery for ${orderId}`,
        timeoutMs: config.timeouts.datasource,
      }
    );

    yield* assertLatePaymentRecoveryOutcome(
      observed,
      originalDotyposReservationId,
      expected
    );
    yield* tryWorkspaceE2ESync("check late payment providers", () =>
      assertCheckoutProviders(observed.checkoutRow, config.paymentProvider)
    );
    log(`Late payment recovery reached ${expected.state}`);
    return observed.checkoutRow;
  });

export const assertLatePaymentRecoveryOutcome = (
  observed: ObservedLatePaymentRecovery,
  originalDotyposReservationId: NonNullable<
    CheckoutRow["dotypos_reservation_id"]
  >,
  expected: LatePaymentRecoveryExpectation
): Effect.Effect<void, WorkspaceE2EError> =>
  tryWorkspaceE2ESync("assert late payment recovery outcome", () => {
    const { checkoutRow, recovery } = observed;
    assert(recovery.state === expected.state, "unexpected recovery state");
    assert(recovery.completedAt, "recovery completion time missing");
    assert(
      recovery.originalDotyposReservationId === originalDotyposReservationId,
      "recovery original reservation mismatch"
    );
    assert(checkoutRow.payment_state === "paid", "late payment not recorded");
    assert(
      checkoutRow.payment_attempt_state === "paid",
      "late payment attempt not recorded"
    );
    assert(checkoutRow.webhook_state === "processed", "webhook not processed");

    if (expected.state === "recovered") {
      assert(
        recovery.failureCode === null,
        "recovered payment has failure code"
      );
      assert(
        recovery.recoveredDotyposReservationId &&
          recovery.recoveredDotyposReservationId !==
            originalDotyposReservationId,
        "replacement reservation was not recorded"
      );
      assert(
        checkoutRow.dotypos_reservation_id ===
          recovery.recoveredDotyposReservationId,
        "checkout replacement reservation mismatch"
      );
      assert(
        checkoutRow.reservation_state === "confirmed",
        "recovered reservation not confirmed"
      );
      assert(
        checkoutRow.failure_code === null,
        "recovered checkout has failure"
      );
      return;
    }

    assert(
      recovery.failureCode === expected.failureCode,
      "refund recovery failure code mismatch"
    );
    assert(
      recovery.recoveredDotyposReservationId === null,
      "refund recovery created a reservation"
    );
    assert(
      checkoutRow.dotypos_reservation_id === originalDotyposReservationId,
      "refund recovery replaced the reservation"
    );
    assert(
      checkoutRow.reservation_state === "cancelled",
      "refund recovery restored the reservation"
    );
    assert(
      checkoutRow.fulfillment_state === "not_started",
      "refund recovery started fulfillment"
    );
    assert(
      checkoutRow.failure_code === expected.failureCode,
      "refund checkout failure code mismatch"
    );
  });

export const markFulfillmentFailedForE2E = (
  orderId: WorkspaceReservationId
): Effect.Effect<void, WorkspaceE2EError, E2EDatabase> =>
  Effect.gen(function* () {
    const { db } = yield* E2EDatabase;
    const rows = yield* runDatabaseOperation(
      "mark checkout fulfillment failed",
      db
        .update(workspaceReservations)
        .set({
          fulfillmentState: "failed",
          fulfilledAt: null,
          fulfillmentFailedAt: Temporal.Now.instant(),
          fulfillmentFailureCode: "workspace_e2e_delivery_failed",
          updatedAt: Temporal.Now.instant(),
        })
        .where(
          and(
            eq(workspaceReservations.id, orderId),
            eq(workspaceReservations.paymentState, "paid"),
            eq(workspaceReservations.fulfillmentState, "fulfilled")
          )
        )
        .returning({ id: workspaceReservations.id })
    );

    yield* tryWorkspaceE2ESync("assert fulfillment failed marker", () =>
      assert(
        rows[0]?.id === orderId,
        "fulfilled checkout row could not be marked fulfillment_failed"
      )
    );
  });

const terminalUnpaidPaymentStates: ReadonlySet<PaymentState> =
  new Set<PaymentState>(["failed", "cancelled", "expired"]);

export const getPreviewFulfillmentMarkerDiagnosticCode = (
  row: CheckoutRow | undefined
): WorkspaceE2EDiagnosticCode | undefined => {
  if (!row) return undefined;
  if (terminalUnpaidPaymentStates.has(row.payment_state)) {
    return "checkout_payment_terminal_before_fulfillment";
  }
  if (row.fulfillment_state === "failed") {
    return "checkout_fulfillment_failed_before_marker";
  }
  return undefined;
};

export const markPreviewFulfillmentDeliveredForE2E = (
  config: DatasourceConfig,
  orderId: WorkspaceReservationId
): Effect.Effect<void, WorkspaceE2EError, E2EDatabase> =>
  Effect.gen(function* () {
    const { db } = yield* E2EDatabase;
    const row = yield* pollUntil(
      Effect.gen(function* () {
        const rows = yield* runRetrySafeDatabaseOperation(
          "mark preview fulfillment delivered",
          db
            .update(workspaceReservations)
            .set({
              fulfillmentState: "fulfilled",
              fulfilledAt: sql`coalesce(${workspaceReservations.fulfilledAt}, now())`,
              updatedAt: Temporal.Now.instant(),
            })
            .where(
              and(
                eq(workspaceReservations.id, orderId),
                eq(workspaceReservations.paymentState, "paid"),
                eq(workspaceReservations.fulfillmentState, "processing"),
                isNotNull(workspaceReservations.reservationConfirmedAt),
                isNotNull(workspaceReservations.dotyposReservationId)
              )
            )
            .returning({ id: workspaceReservations.id })
        );

        if (rows[0]?.id !== orderId) {
          const current = yield* readCheckoutRowFromDatabase(db, orderId);
          const diagnosticCode =
            getPreviewFulfillmentMarkerDiagnosticCode(current);
          if (diagnosticCode) {
            return yield* workspaceE2EError(
              `Checkout ${orderId} can no longer reach fulfillment (payment ${current?.payment_state}, fulfillment ${current?.fulfillment_state})`,
              {
                diagnosticCode,
                operation: "mark preview fulfillment delivered",
              }
            );
          }
          return current?.fulfillment_state === "fulfilled"
            ? current
            : undefined;
        }

        return yield* readCheckoutRowFromDatabase(db, orderId);
      }),
      {
        initialIntervalMs: workspaceE2EPollInitialIntervalMs.database,
        intervalMs: workspaceE2EPollIntervalMs.datasource,
        label: `preview fulfillment marker for ${orderId}`,
        timeoutMs: config.timeouts.datasource,
      }
    );

    yield* tryWorkspaceE2ESync("assert preview fulfillment marker row", () =>
      assert(row, "preview fulfillment marker row missing")
    );
    log("Preview fulfillment delivery marker applied");
  });

const isPostgresComplete = (row: CheckoutRow, config: DatasourceConfig) =>
  row.reservation_state === "confirmed" &&
  row.payment_state === "paid" &&
  row.fulfillment_state === "fulfilled" &&
  row.payment_attempt_state === "paid" &&
  row.currency === config.expectedCurrency &&
  row.webhook_state === "processed";

const isInternalPostgresComplete = (
  row: CheckoutRow,
  config: DatasourceConfig
) =>
  row.reservation_state === "confirmed" &&
  row.payment_state === "paid" &&
  row.fulfillment_state === "fulfilled" &&
  row.payment_attempt_state === "paid" &&
  row.provider === "internal" &&
  row.amount_value === 0 &&
  row.currency === config.expectedCurrency;

export const assertPaymentTerminalRow = (
  row: CheckoutRow,
  scenario: PaymentTerminalScenario,
  paymentProvider: E2EPaymentProvider
): Effect.Effect<void, WorkspaceE2EError> =>
  tryWorkspaceE2ESync("assert payment terminal row", () => {
    assert(
      row.provider === paymentProvider,
      "terminal payment provider mismatch"
    );
    assert(
      row.payment_state === scenario.state,
      `reservation payment state was not ${scenario.state}`
    );
    assert(
      row.payment_attempt_state === scenario.state,
      `payment attempt state was not ${scenario.state}`
    );
    assert(
      row.payment_failure_code === scenario.failureCode,
      `terminal payment failure code was ${row.payment_failure_code ?? "missing"}, expected ${scenario.failureCode}`
    );
    assert(
      row.last_provider_status === scenario.providerStatus,
      `terminal payment provider status was ${row.last_provider_status ?? "missing"}, expected ${scenario.providerStatus}`
    );
    assert(
      row.fulfillment_state === "not_started",
      "terminal payment should not start fulfillment"
    );
  });

const assertPostgresRow = (
  row: CheckoutRow,
  data: CheckoutData,
  config: DatasourceConfig & { readonly paymentProvider: E2EPaymentProvider }
): Effect.Effect<void, WorkspaceE2EError> =>
  tryWorkspaceE2ESync("assert Postgres checkout row", () => {
    assert(
      row.reservation_id === data.orderIdHint || row.reservation_id,
      "reservation id missing"
    );
    assert(
      row.reservation_state === "confirmed",
      "reservation was not confirmed"
    );
    assert(row.payment_state === "paid", "reservation payment was not paid");
    assert(
      row.fulfillment_state === "fulfilled",
      "reservation fulfillment was not fulfilled"
    );
    assert(row.active_payment_attempt_id, "active payment attempt missing");
    assert(row.dotypos_customer_id, "Dotypos customer id missing");
    assert(row.dotypos_reservation_id, "Dotypos reservation id missing");
    assert(row.reservation_created_at, "reservation_created_at missing");
    assert(row.reservation_confirmed_at, "reservation_confirmed_at missing");
    assert(row.paid_at, "paid_at missing");
    assert(row.fulfilled_at, "fulfilled_at missing");
    assert(
      row.reservation_cancelled_at === null,
      "reservation_cancelled_at should be null"
    );
    assert(
      row.reservation_hold_expired_at === null,
      "reservation_hold_expired_at should be null"
    );
    assert(
      row.fulfillment_failed_at === null,
      "fulfillment_failed_at should be null"
    );
    assert(
      row.failure_code === null,
      "reservation failure_code should be null"
    );
    assert(
      row.fulfillment_failure_code === null,
      "fulfillment_failure_code should be null"
    );
    assert(
      matchesExpectedReservationDetails(
        row.reservation_details,
        data.expectedReservationDetails
      ),
      "unexpected reservation details"
    );
    assert(row.locale === data.locale, "unexpected locale");
    assert(
      row.payment_attempt_id === row.active_payment_attempt_id,
      "active attempt mismatch"
    );
    assertCheckoutProviders(row, config.paymentProvider);
    assert(row.provider_order_id, "provider order id missing");
    assert(row.security_token, "security token missing");
    assert(
      row.payment_attempt_state === "paid",
      "payment attempt was not paid"
    );
    assert(row.amount_value && row.amount_value > 0, "payment amount missing");
    assert(row.amount_exponent !== null, "payment amount exponent missing");
    assert(
      row.currency === config.expectedCurrency,
      `expected ${config.expectedCurrency} currency`
    );
    assert(
      hasExpectedPaymentPage(row, data.savedCard),
      "unexpected provider redirect URL persistence"
    );
    assert(row.last_webhook_event_id, "last webhook event id missing");
    assert(
      row.last_provider_operation_id,
      "last provider operation id missing"
    );
    const executedStatus =
      config.paymentProvider === "nexi" ? "EXECUTED" : "succeeded";
    assert(
      row.last_provider_status === executedStatus,
      `last provider status was not ${executedStatus}`
    );
    assert(
      row.payment_failure_code === null,
      "payment failure code should be null"
    );
    assert(row.webhook_id, "webhook id missing");
    assert(
      row.webhook_event_id === row.last_webhook_event_id,
      "webhook event id mismatch"
    );
    assert(
      row.webhook_provider_order_id === row.provider_order_id,
      "webhook order id mismatch"
    );
    assert(row.webhook_processed_at, "webhook processed_at missing");
    assert(row.webhook_state === "processed", "webhook was not processed");
    assert(
      row.webhook_error_code === null,
      "webhook error code should be null"
    );
  });

const assertCheckoutProviders = (
  row: CheckoutRow,
  paymentProvider: E2EPaymentProvider
) => {
  assert(row.provider === paymentProvider, "payment attempt provider mismatch");
  assert(row.webhook_provider === paymentProvider, "webhook provider mismatch");
};

const assertInternalPostgresRow = (
  row: CheckoutRow,
  data: CheckoutData,
  config: DatasourceConfig
): Effect.Effect<void, WorkspaceE2EError> =>
  tryWorkspaceE2ESync("assert internal Postgres checkout row", () => {
    assert(row.reservation_state === "confirmed", "reservation not confirmed");
    assert(row.payment_state === "paid", "reservation payment was not paid");
    assert(
      row.fulfillment_state === "fulfilled",
      "reservation fulfillment was not fulfilled"
    );
    assert(row.active_payment_attempt_id, "active payment attempt missing");
    assert(
      row.payment_attempt_id === row.active_payment_attempt_id,
      "active payment attempt mismatch"
    );
    assert(row.provider === "internal", "payment provider should be internal");
    assert(row.payment_attempt_state === "paid", "internal attempt not paid");
    assert(row.amount_value === 0, "internal payment amount should be zero");
    assert(row.amount_exponent !== null, "payment amount exponent missing");
    assert(
      row.currency === config.expectedCurrency,
      `expected ${config.expectedCurrency} currency`
    );
    assert(
      row.provider_order_id === null,
      "internal provider order ID present"
    );
    assert(row.security_token === null, "internal security token present");
    assert(
      row.provider_redirect_url === null,
      "internal provider redirect URL present"
    );
    assert(
      row.last_webhook_event_id === null,
      "internal webhook event ID present"
    );
    assert(
      row.last_provider_operation_id === null,
      "internal provider operation ID present"
    );
    assert(
      row.last_provider_status === null,
      "internal provider status present"
    );
    assert(row.payment_failure_code === null, "internal failure code present");
    assert(row.webhook_id === null, "internal payment created a webhook row");
    assert(row.paid_at, "paid_at missing");
    assert(row.reservation_confirmed_at, "reservation confirmation missing");
    assert(row.fulfilled_at, "fulfilled_at missing");
    assert(
      matchesExpectedReservationDetails(
        row.reservation_details,
        data.expectedReservationDetails
      ),
      "unexpected reservation details"
    );
  });

const assertInternalDiscountState = (
  db: DatabaseClient,
  row: CheckoutRow
): Effect.Effect<void, WorkspaceE2EError> =>
  Effect.gen(function* () {
    const rows = yield* runRetrySafeDatabaseOperation(
      "read internal discount application and claim",
      db
        .select({
          subtotal_before_value: discountApplications.subtotalBeforeValue,
          applied_amount_value: discountApplications.appliedAmountValue,
          subtotal_after_value: discountApplications.subtotalAfterValue,
          redemption_state: sql<DiscountCodeClaimState | null>`coalesce(${discountCodeRedemptions.state}, ${voucherRedemptions.state})`,
          redeemed_at: sql<Date | null>`coalesce(${discountCodeRedemptions.redeemedAt}, ${voucherRedemptions.redeemedAt})`,
        })
        .from(discountApplications)
        .leftJoin(
          discountCodeRedemptions,
          eq(discountCodeRedemptions.applicationId, discountApplications.id)
        )
        .leftJoin(
          voucherRedemptions,
          eq(voucherRedemptions.applicationId, discountApplications.id)
        )
        .where(
          row.payment_attempt_id
            ? eq(discountApplications.paymentAttemptId, row.payment_attempt_id)
            : sql`false`
        )
    );

    yield* tryWorkspaceE2ESync(
      "assert internal discount application and claim",
      () => assertInternalDiscountApplications(rows)
    );
  });

interface InternalDiscountApplicationRow {
  readonly applied_amount_value: number;
  readonly redemption_state: DiscountCodeClaimState | null;
  readonly redeemed_at: Date | Temporal.Instant | null;
  readonly subtotal_after_value: number;
  readonly subtotal_before_value: number;
}

export const assertInternalDiscountApplications = (
  rows: readonly InternalDiscountApplicationRow[]
) => {
  const redeemedApplications = rows.filter(
    ({ redemption_state }) => redemption_state === "redeemed"
  );
  assert(
    redeemedApplications.length === 1,
    "expected one redeemed promotion application"
  );
  const application = redeemedApplications[0];
  assert(application, "redeemed promotion application missing");
  assert(
    application.applied_amount_value === application.subtotal_before_value,
    "discount did not cover the full subtotal"
  );
  assert(
    application.subtotal_after_value === 0,
    "discount subtotal after should be zero"
  );
  assert(
    application.redemption_state === "redeemed",
    "promotion claim was not redeemed"
  );
  assert(application.redeemed_at, "promotion redeemed_at missing");
};

const assertLegalEvidence = (
  db: DatabaseClient,
  orderId: WorkspaceReservationId,
  locale: CheckoutData["locale"]
): Effect.Effect<void, WorkspaceE2EError> =>
  Effect.gen(function* () {
    const rows = yield* runRetrySafeDatabaseOperation(
      "read legal evidence rows",
      db
        .select({
          accepted: legalEvidenceEvents.accepted,
          acknowledgements: legalEvidenceEvents.acknowledgements,
          document_key: legalEvidenceEvents.documentKey,
          hash_algorithm: legalEvidenceEvents.hashAlgorithm,
          locale: legalEvidenceEvents.locale,
          source: legalEvidenceEvents.source,
        })
        .from(legalEvidenceEvents)
        .where(eq(legalEvidenceEvents.workspaceReservationId, orderId))
    );

    yield* tryWorkspaceE2ESync("assert legal evidence rows", () =>
      assertLegalEvidenceRows(rows, locale)
    );
  });

export const assertLegalEvidenceRows = (
  rows: readonly {
    readonly accepted: boolean;
    readonly acknowledgements: LegalEvidenceAcknowledgements | null;
    readonly document_key: string;
    readonly hash_algorithm: string;
    readonly locale: string;
    readonly source: string;
  }[],
  locale: CheckoutData["locale"]
) => {
  const expected = new Set([
    "termsAndConditions:payment_submit",
    "operatingRules:payment_submit",
  ]);

  for (const row of rows) {
    assert(row.accepted, `legal evidence ${row.document_key} was not accepted`);
    assert(
      row.acknowledgements !== null,
      `legal evidence ${row.document_key} acknowledgements were not recorded`
    );
    assert(
      row.hash_algorithm === "sha256",
      "legal evidence hash algorithm mismatch"
    );
    assert(row.locale === locale, "legal evidence locale mismatch");
    expected.delete(`${row.document_key}:${row.source}`);
  }

  assert(
    expected.size === 0,
    `missing legal evidence rows: ${[...expected].join(", ")}`
  );
};

const assertNoLocalPii = (
  db: DatabaseClient,
  orderId: WorkspaceReservationId,
  paymentAttemptId: PaymentAttemptId | null,
  webhookEventId: StoredWebhookEventId | null,
  data: CheckoutData
): Effect.Effect<void, WorkspaceE2EError> =>
  Effect.gen(function* () {
    const patterns = [data.email, data.phone, data.name].map(
      (value) => `%${value}%`
    );
    const [
      [reservationCount],
      [attemptCount],
      [webhookCount],
      [legalEvidenceCount],
    ] = yield* runRetrySafeDatabaseOperation(
      "scan checkout tables for local PII",
      Effect.all(
        [
          db
            .select({ count: count() })
            .from(workspaceReservations)
            .where(
              and(
                eq(workspaceReservations.id, orderId),
                or(
                  ...patterns.map((pattern) =>
                    ilike(
                      sql`to_jsonb(${workspaceReservations})::text`,
                      pattern
                    )
                  )
                )
              )
            ),
          db
            .select({ count: count() })
            .from(paymentAttempts)
            .where(
              and(
                paymentAttemptId
                  ? eq(paymentAttempts.id, paymentAttemptId)
                  : sql`false`,
                or(
                  ...patterns.map((pattern) =>
                    ilike(sql`to_jsonb(${paymentAttempts})::text`, pattern)
                  )
                )
              )
            ),
          db
            .select({ count: count() })
            .from(webhookEvents)
            .where(
              and(
                webhookEventId
                  ? eq(webhookEvents.id, webhookEventId)
                  : sql`false`,
                or(
                  ...patterns.map((pattern) =>
                    ilike(sql`to_jsonb(${webhookEvents})::text`, pattern)
                  )
                )
              )
            ),
          db
            .select({ count: count() })
            .from(legalEvidenceEvents)
            .where(
              and(
                eq(legalEvidenceEvents.workspaceReservationId, orderId),
                or(
                  ...patterns.map((pattern) =>
                    ilike(sql`to_jsonb(${legalEvidenceEvents})::text`, pattern)
                  )
                )
              )
            ),
        ],
        { concurrency: "unbounded" }
      )
    );

    yield* tryWorkspaceE2ESync(
      "assert checkout tables do not contain local PII",
      () =>
        assert(
          (reservationCount?.count ?? 0) +
            (attemptCount?.count ?? 0) +
            (webhookCount?.count ?? 0) +
            (legalEvidenceCount?.count ?? 0) ===
            0,
          "local checkout tables contain test PII"
        )
    );
  });

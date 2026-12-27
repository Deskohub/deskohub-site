import { standaloneReservationOrderId } from "@/features/reservation/reservation-order-id.test-utils";
import { FioPollWake } from "../fio/fio-poll-wake.service";
import "@/shared/testing/workspace-test-env";

import { afterAll, describe, expect, mock, test } from "bun:test";
import assert from "node:assert/strict";
import { PostHogFeatureFlagEvaluationError } from "@deskohub/analytics-posthog/feature-flags/node";
import {
  type DotyposCustomerId,
  DotyposCustomerIdSchema,
  DotyposReservationIdSchema,
  DotyposService,
} from "@deskohub/dotypos";
import { NexiOrderIdSchema } from "@deskohub/nexi";
import { testEmailAddress } from "@deskohub/test-email";
import { unpaidOutcomeColumns } from "@deskohub/workspace-backend/features/checkout/backend/payment/unpaid-outcome";
import { WorkspaceReservationRepository } from "@deskohub/workspace-backend/features/reservation/backend/workspace-reservation.repository";
import { cardPaymentProviders } from "@deskohub/workspace-domain/features/checkout/payment-provider";
import * as PgClient from "@effect/sql-pg/PgClient";
import { eq, sql } from "drizzle-orm";
import {
  Cause,
  Context,
  Duration,
  Effect,
  Exit,
  Layer,
  Predicate,
  Schema,
} from "effect";
import { WorkspaceDatabase } from "@/db/database.service";
import type { DatabasePool } from "@/db/database-client";
import { WorkspaceDatabaseAdvisoryLock } from "@/db/postgres-advisory-lock";
import {
  accountingDocumentSnapshots,
  discountApplications,
  discountCodes,
  discountProductTargets,
  discounts,
  latePaymentRecoveries,
  paymentAttempts,
  promotionCodes,
  referralAttributions,
  referralCodes,
  voucherRedemptions,
  vouchers,
  workspaceReservations,
} from "@/db/schema";
import { WorkspaceLockSections } from "@/db/workspace-locks";
import { CustomerAccountLinkRepository } from "@/features/account/backend/customer-account-link.repository";
import { CustomerAccountSections } from "@/features/account/backend/customer-account-sections";
import { CustomerAuthentication } from "@/features/account/backend/customer-authentication.service";
import { signedInAuthentication } from "@/features/account/backend/customer-authentication.test-utils";
import { customerAccountIdSchema } from "@/features/account/customer-account";
import {
  type AccountingDocumentSnapshot,
  accountingDocumentSnapshotSchema,
  makeAccountingDocumentSnapshot,
} from "@/features/accounting/accounting-document-snapshot";
import { AccountingSnapshotKeyService } from "@/features/accounting/backend/accounting-snapshot-key.service";
import { testAccountingStorage } from "@/features/accounting/backend/accounting-storage.test-utils";
import { makeCoworkInvoiceDocument } from "@/features/accounting/invoice.test-utils";
import type { PreparedCustomerQuote } from "@/features/checkout/backend/checkout/checkout-pricing.service";
import { holdReleaseDotypos } from "@/features/checkout/backend/holds/hold-release-dotypos.test-utils";
import { LatePaymentRecoveryRepository } from "@/features/checkout/backend/repositories/late-payment-recovery.repository";
import {
  type IPaymentLifecycleRepository,
  PaymentLifecycleRepository,
} from "@/features/checkout/backend/repositories/payment-lifecycle.repository";
import {
  paymentAttemptIdSchema,
  storedWebhookEventIdSchema,
} from "@/features/checkout/checkout-identifiers";
import { buildCoworkReservationQuote } from "@/features/checkout/reservation-quote-cowork";
import { calculateDiscounts } from "@/features/discounts/calculator";
import {
  type DiscountCommitment,
  getDiscountCommitmentPayload,
  makeDiscountCommitment,
} from "@/features/discounts/commitment";
import {
  type DiscountQuote,
  discountIdSchema,
} from "@/features/discounts/contracts";
import { deriveOpaqueDiscountId } from "@/features/discounts/opaque-discount-id";
import {
  canonicalPromotionCodeSchema,
  discountCodeIdSchema,
  promotionCodeIdSchema,
  type StoredDiscountId,
  storedDiscountIdSchema,
  voucherIdSchema,
} from "@/features/discounts/persistence-contracts";
import {
  getWorkspaceProductTargetsCovering,
  type WorkspaceProductTarget,
} from "@/features/discounts/product-target";
import type { DiscountCandidate } from "@/features/discounts/provider";
import { WorkspaceFeatureFlagServiceMock } from "@/features/feature-flags/backend/workspace-feature-flag.service.mock";
import { type Locale, m } from "@/features/i18n";
import { ReferralService } from "@/features/referrals/referral.service";
import { getReferralBenefitIds } from "@/features/referrals/referral-benefits";
import { ReferralReleaseGate } from "@/features/referrals/referral-release-gate";
import type { WorkspaceReservationId } from "@/features/reservation/persistence-contracts";
import type { Money } from "@/shared/money/money";
import { requireValue } from "@/shared/testing/require-value.test-utils";
import {
  makeDatabaseClient,
  openDatabasePool,
} from "@/shared/testing/workspace-database-pool.test-utils";
import { workspaceFixtures } from "@/shared/testing/workspace-fixtures.test-utils";
import {
  holdPostgresTransaction,
  waitForAdvisoryLockWaiter,
  waitForPostgresLockWaiter,
} from "@/shared/testing/workspace-postgres-lock-waiters.test-utils";
import {
  connectWorkspacePostgresTestDatabase,
  readReservationOrderMirror,
  requireTestDatabase,
} from "@/shared/testing/workspace-postgres-test-database.test-utils";

import {
  paymentLifecycleCustomerId,
  paymentLifecycleReservationOrder,
} from "./payment-lifecycle.test-utils";

const testDatabase = await connectWorkspacePostgresTestDatabase();
const requireDatabase = () => requireTestDatabase(testDatabase);
const product = { kind: "cowork", tier: "basic" } as const;
const uniqueId = () => crypto.randomUUID();

type Reservation = typeof workspaceReservations.$inferSelect;
type Admission = {
  readonly amount: Money;
  readonly commitment: DiscountCommitment;
};

const referralFeatureFlag = (enabled: boolean) =>
  ReferralReleaseGate.fromDecision(enabled);

/**
 * The referral flag as a paid transition's run would see it: off, or failing
 * to evaluate (which the flag service reports as off).
 */
const withheldReferralFlags = [
  ["off", referralFeatureFlag(false)],
  [
    "unreadable",
    ReferralReleaseGate.Default.pipe(
      Layer.provide(
        WorkspaceFeatureFlagServiceMock({
          isEnabled: () =>
            Effect.fail(
              new PostHogFeatureFlagEvaluationError({
                message: "synthetic flag outage",
                cause: undefined,
              })
            ),
        })
      )
    ),
  ],
] as const;

const makeRepository = async (
  databaseLayer = requireDatabase().layer
): Promise<IPaymentLifecycleRepository> =>
  Effect.runPromise(
    Effect.gen(function* () {
      return yield* PaymentLifecycleRepository;
    }).pipe(
      Effect.provide(
        PaymentLifecycleRepository.Default.pipe(
          Layer.provide(
            Layer.merge(
              databaseLayer,
              testAccountingStorage(
                databaseLayer,
                AccountingSnapshotKeyService.Default
              )
            )
          )
        )
      )
    )
  );

/** Runs `effect` inside an account's lock section, as checkout's account guard does. */
const inAccountGuard = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
  WorkspaceLockSections.customerAccount(
    customerAccountIdSchema.make(`account-${uniqueId()}`)
  )(effect).pipe(
    Effect.provide(
      WorkspaceDatabaseAdvisoryLock.makeLayer(requireDatabase().databasePool)
    )
  );

const makeReferralService = async (input?: {
  readonly databaseLayer?: Layer.Layer<WorkspaceDatabase>;
  readonly pool?: DatabasePool;
  readonly identity?: {
    readonly accountId: ReturnType<typeof customerAccountIdSchema.make>;
    readonly dotyposCustomerId: DotyposCustomerId;
  };
  readonly listReservations?: () => Effect.Effect<readonly never[]>;
}) => {
  const databaseLayer = input?.databaseLayer ?? requireDatabase().layer;
  const lockLayer = WorkspaceDatabaseAdvisoryLock.makeLayer(
    input?.pool ?? requireDatabase().databasePool
  );
  const accountLinksLayer = CustomerAccountLinkRepository.Default.pipe(
    Layer.provide(databaseLayer)
  );
  const authenticationLayer = input?.identity
    ? signedInAuthentication(input.identity.accountId)
    : Layer.succeed(CustomerAuthentication, {
        currentUser: Effect.die("Identity is not used by quote lookup"),
      });

  return Effect.runPromise(
    Effect.gen(function* () {
      return yield* ReferralService;
    }).pipe(
      Effect.provide(
        ReferralService.Default.pipe(
          Layer.provide(
            Layer.mergeAll(
              referralFeatureFlag(true),
              databaseLayer,
              lockLayer,
              accountLinksLayer,
              authenticationLayer,
              CustomerAccountSections.Default.pipe(
                Layer.provide(
                  Layer.mergeAll(
                    authenticationLayer,
                    accountLinksLayer,
                    lockLayer
                  )
                )
              ),
              Layer.mock(DotyposService, {
                getCustomer: () => Effect.succeedNone,
                listReservations:
                  input?.listReservations ?? (() => Effect.succeed([])),
              })
            )
          )
        )
      )
    )
  );
};

const makeLateRecoveryRepository = async () =>
  Effect.runPromise(
    Effect.gen(function* () {
      return yield* LatePaymentRecoveryRepository;
    }).pipe(
      Effect.provide(
        LatePaymentRecoveryRepository.Default.pipe(
          Layer.provide(requireDatabase().layer)
        )
      )
    )
  );

const createInvitedCustomer = async (withAttribution = true) => {
  const invitedDotyposCustomerId = paymentLifecycleCustomerId();
  const referrerDotyposCustomerId = paymentLifecycleCustomerId();
  const code = canonicalPromotionCodeSchema.make(
    `RFL${crypto.randomUUID().replaceAll("-", "").slice(0, 12).toUpperCase()}`
  );
  const [promotion] = await Effect.runPromise(
    requireDatabase()
      .db.insert(promotionCodes)
      .values({ kind: "referral", code, enabled: true })
      .returning({ id: promotionCodes.id })
  );
  assert(promotion, "Expected inserted promotion row");
  await Effect.runPromise(
    requireDatabase().db.insert(referralCodes).values({
      promotionCodeId: promotion.id,
      referrerDotyposCustomerId,
    })
  );
  const acceptAttribution = () =>
    Effect.runPromise(
      requireDatabase().db.insert(referralAttributions).values({
        invitedDotyposCustomerId,
        referrerDotyposCustomerId,
        promotionCodeId: promotion.id,
      })
    );
  if (withAttribution) await acceptAttribution();

  const cleanup = async () => {
    await requireDatabase().pool.query(
      "delete from referral_invitation_claims where invited_dotypos_customer_id = $1",
      [invitedDotyposCustomerId]
    );
    await requireDatabase().pool.query(
      "delete from discount_code_redemptions where dotypos_customer_id = $1",
      [invitedDotyposCustomerId]
    );
    await requireDatabase().pool.query(
      "delete from voucher_redemptions where dotypos_customer_id = $1",
      [invitedDotyposCustomerId]
    );
    await requireDatabase().pool.query(
      "update payment_attempts set state = 'failed', refund_state = 'not_required', failure_code = 'referral_test_cleanup' where provider <> 'internal' and workspace_reservation_id in (select id from workspace_reservations where dotypos_customer_id = $1)",
      [invitedDotyposCustomerId]
    );
    await requireDatabase().pool.query(
      "delete from accounting_document_snapshots where workspace_reservation_id in (select id from workspace_reservations where dotypos_customer_id = $1) and payment_attempt_id in (select id from payment_attempts where provider <> 'internal')",
      [invitedDotyposCustomerId]
    );
    await requireDatabase().pool.query(
      "delete from late_payment_recoveries where workspace_reservation_id in (select id from workspace_reservations where dotypos_customer_id = $1)",
      [invitedDotyposCustomerId]
    );
    await requireDatabase().pool.query(
      "delete from discount_applications where workspace_reservation_id in (select id from workspace_reservations where dotypos_customer_id = $1)",
      [invitedDotyposCustomerId]
    );
    await requireDatabase().pool.query(
      "delete from payment_attempts where provider <> 'internal' and workspace_reservation_id in (select id from workspace_reservations where dotypos_customer_id = $1)",
      [invitedDotyposCustomerId]
    );
    await requireDatabase().pool.query(
      "delete from workspace_reservations reservation where dotypos_customer_id = $1 and not exists (select 1 from payment_attempts where workspace_reservation_id = reservation.id and provider = 'internal')",
      [invitedDotyposCustomerId]
    );
    await requireDatabase().pool.query(
      "delete from referral_attributions where invited_dotypos_customer_id = $1",
      [invitedDotyposCustomerId]
    );
    await requireDatabase().pool.query(
      "delete from referral_codes where promotion_code_id = $1",
      [promotion.id]
    );
    await requireDatabase().pool.query(
      "delete from promotion_codes where id = $1",
      [promotion.id]
    );
  };

  return {
    invitedDotyposCustomerId,
    referrerDotyposCustomerId,
    promotionCodeId: promotion.id,
    code,
    acceptAttribution,
    cleanup,
  };
};

const createHeldReservation = (
  dotyposCustomerId: DotyposCustomerId
): Promise<Reservation> =>
  Effect.runPromise(
    workspaceFixtures(requireDatabase().db).reservation({
      stage: { reservation: "held" },
      customer: dotyposCustomerId,
    })
  );

const createOrdinaryDiscountCode = async (
  dotyposCustomerId: DotyposCustomerId,
  basisPoints = 1_000
) => {
  const code = canonicalPromotionCodeSchema.make(
    `D${uniqueId().replaceAll("-", "").slice(0, 12).toUpperCase()}`
  );
  const labels = {
    "en-US": "Stored campaign",
    "cs-CZ": "Uložená kampaň",
  };
  const [promotion] = await Effect.runPromise(
    requireDatabase()
      .db.insert(promotionCodes)
      .values({ kind: "discount", code, enabled: true })
      .returning({ id: promotionCodes.id })
  );
  assert(promotion, "Expected inserted promotion row");
  const [storedDiscount] = await Effect.runPromise(
    requireDatabase()
      .db.insert(discounts)
      .values({ labels, percentageBasisPoints: basisPoints })
      .returning({ id: discounts.id })
  );
  assert(storedDiscount, "Expected inserted storedDiscount row");
  await Effect.runPromise(
    requireDatabase()
      .db.insert(discountProductTargets)
      .values({
        discountId: storedDiscount.id,
        // The family target, which covers every cowork tier.
        productTarget: getWorkspaceProductTargetsCovering(product)[0],
      })
  );
  const [codeRow] = await Effect.runPromise(
    requireDatabase()
      .db.insert(discountCodes)
      .values({
        promotionCodeId: promotion.id,
        discountId: storedDiscount.id,
        maxUses: 5,
        maxUsesPerCustomer: 1,
      })
      .returning({ id: discountCodes.id })
  );
  assert(codeRow, "Expected inserted codeRow row");

  const candidate: DiscountCandidate = {
    discount: {
      id: storedDiscount.id,
      label: labels["en-US"],
      adjustment: { kind: "percentage", basisPoints },
    },
    provenance: {
      providerNamespace: "database-discount-code",
      providerReference: codeRow.id,
      details: {
        discountCodeId: codeRow.id,
        storedDiscountId: storedDiscount.id,
      },
    },
    claim: {
      kind: "discount_code",
      codeId: codeRow.id,
      storedDiscountId: storedDiscount.id,
      dotyposCustomerId,
      product,
    },
  };

  return {
    candidate,
    cleanup: async () => {
      await requireDatabase().pool.query(
        "delete from promotion_codes where id = $1",
        [promotion.id]
      );
      await requireDatabase().pool.query(
        "delete from discount_product_targets where discount_id = $1",
        [storedDiscount.id]
      );
      await requireDatabase().pool.query(
        "delete from discounts where id = $1",
        [storedDiscount.id]
      );
    },
  };
};

const createVoucher = async (
  dotyposCustomerId: DotyposCustomerId,
  amount = 2_000
) => {
  const code = canonicalPromotionCodeSchema.make(
    `V${uniqueId().replaceAll("-", "").slice(0, 12).toUpperCase()}`
  );
  const [promotion] = await Effect.runPromise(
    requireDatabase()
      .db.insert(promotionCodes)
      .values({ kind: "voucher", code, enabled: true })
      .returning({ id: promotionCodes.id })
  );
  assert(promotion, "Expected inserted promotion row");
  const [voucher] = await Effect.runPromise(
    requireDatabase()
      .db.insert(vouchers)
      .values({
        promotionCodeId: promotion.id,
        issuedAmountValue: amount,
        issuedAmountExponent: 2,
        issuedAmountCurrency: "CZK",
      })
      .returning({ id: vouchers.id })
  );
  assert(voucher, "Expected inserted voucher row");
  const availableAmount = { value: amount, exponent: 2, currency: "CZK" };
  const candidate: DiscountCandidate = {
    discount: {
      id: deriveOpaqueDiscountId({
        providerNamespace: "database-voucher",
        providerReference: voucher.id,
      }),
      label: m.checkoutVoucherLabel({}, { locale: "en-US" }),
      adjustment: { kind: "fixed", amount: availableAmount },
    },
    provenance: {
      providerNamespace: "database-voucher",
      providerReference: voucher.id,
      details: { voucherId: voucher.id },
    },
    claim: {
      kind: "voucher",
      voucherId: voucher.id,
      availableAmount,
      dotyposCustomerId,
    },
  };

  return {
    candidate,
    cleanup: async () => {
      await requireDatabase().pool.query(
        "delete from promotion_codes where id = $1",
        [promotion.id]
      );
    },
  };
};

const makeSnapshot = (
  reservation: Reservation,
  dotyposCustomerId: DotyposCustomerId,
  discountQuote?: DiscountQuote
) => {
  const prepared = {
    kind: "cowork",
    reservation: paymentLifecycleReservationOrder,
    quote: Effect.runSync(
      buildCoworkReservationQuote(
        { kind: "cowork", entryTier: "basic", coffee: false },
        discountQuote ? { discountQuote } : {}
      )
    ),
  } satisfies PreparedCustomerQuote;

  return makeAccountingDocumentSnapshot({
    workspaceReservationId: reservation.id,
    dotyposReservationId: requireValue(
      reservation.dotyposReservationId,
      "provider reservation ID"
    ),
    dotyposCustomerId,
    locale: "en-US",
    prepared,
  });
};

const makeReferralAdmission = (input: {
  readonly reservation: Reservation;
  readonly invitedDotyposCustomerId: DotyposCustomerId;
  readonly referrerDotyposCustomerId: DotyposCustomerId;
  readonly promotionCodeId: string;
  readonly ordinaryCandidates?: readonly DiscountCandidate[];
  readonly creditCandidates?: readonly DiscountCandidate[];
}) => {
  const baseQuote = Effect.runSync(
    buildCoworkReservationQuote({
      kind: "cowork",
      entryTier: "basic",
      coffee: false,
    })
  );
  const locale: Locale = "en-US";
  const promotionCodeId = promotionCodeIdSchema.make(input.promotionCodeId);
  const candidate = {
    discount: {
      id: getReferralBenefitIds(input.invitedDotyposCustomerId).invitation,
      label: m.checkoutSummaryItemReferralInvitationDiscount({}, { locale }),
      adjustment: { kind: "percentage" as const, basisPoints: 1_500 },
    },
    provenance: {
      providerNamespace: "referral-invitation",
      providerReference: input.promotionCodeId,
      details: {
        referralInvitation: {
          invitedDotyposCustomerId: input.invitedDotyposCustomerId,
          referrerDotyposCustomerId: input.referrerDotyposCustomerId,
          promotionCodeId,
        },
      },
    },
    claim: {
      kind: "referral_invitation" as const,
      invitedDotyposCustomerId: input.invitedDotyposCustomerId,
      referrerDotyposCustomerId: input.referrerDotyposCustomerId,
      promotionCodeId,
    },
  };
  const calculation = Effect.runSync(
    calculateDiscounts({
      product,
      discountableSubtotal: baseQuote.payment.expectedPrice,
      candidates: [...(input.ordinaryCandidates ?? []), candidate],
    })
  );
  const creditCalculation = input.creditCandidates?.length
    ? Effect.runSync(
        calculateDiscounts({
          product,
          discountableSubtotal: calculation.quote.discountedSubtotal,
          candidates: input.creditCandidates,
        })
      )
    : undefined;
  const discountQuote = creditCalculation
    ? {
        ...calculation.quote,
        discounts: [
          ...calculation.quote.discounts,
          ...creditCalculation.quote.discounts,
        ],
        totalDiscount: {
          ...baseQuote.payment.expectedPrice,
          value:
            baseQuote.payment.expectedPrice.value -
            creditCalculation.quote.discountedSubtotal.value,
        },
        discountedSubtotal: creditCalculation.quote.discountedSubtotal,
      }
    : calculation.quote;
  const snapshot = makeSnapshot(
    input.reservation,
    input.invitedDotyposCustomerId,
    discountQuote
  );

  return {
    locale,
    snapshot,
    admission: {
      amount: snapshot.quote.payment.expectedPrice,
      commitment: makeDiscountCommitment({
        product,
        firstServiceDate: "2099-01-01",
        applications: [
          ...calculation.applications,
          ...(creditCalculation?.applications ?? []),
        ],
      }),
    } satisfies Admission,
  };
};

const makeOrdinaryAdmission = (
  reservation: Reservation,
  dotyposCustomerId: DotyposCustomerId
) => {
  const snapshot = makeSnapshot(reservation, dotyposCustomerId);
  return {
    locale: "en-US" as const,
    snapshot,
    admission: {
      amount: snapshot.quote.payment.expectedPrice,
      commitment: makeDiscountCommitment({
        product,
        firstServiceDate: "2099-01-01",
        applications: [],
      }),
    } satisfies Admission,
  };
};

const admit = (
  repository: IPaymentLifecycleRepository,
  reservation: Reservation,
  input: ReturnType<typeof makeOrdinaryAdmission>,
  publicPayment?: { readonly accountKey: string }
) =>
  repository.createPendingProviderAttempt({
    publicPayment,
    provider: "nexi",
    orderId: standaloneReservationOrderId(reservation.id),
    providerOrderId: NexiOrderIdSchema.make(`order-${uniqueId()}`),
    amount: input.admission.amount,
    commitment: input.admission.commitment,
    locale: input.locale,
    accountingSnapshot: input.snapshot,
  });

describe.skipIf(!testDatabase)(
  "PaymentLifecycleRepository admission after a late payment on disposable Postgres",
  () => {
    if (!testDatabase) return;
    test.each(["card", "qr", "unattached card"] as const)(
      "a verified card decline preserves the accepted summary until the same order settles by QR (%s first)",
      async (firstMethod) => {
        const { ReservationCheckoutStatus } = await import(
          "@deskohub/workspace-backend/features/checkout/backend/checkout/reservation-checkout-status.service"
        );
        const { AdvisoryAvailabilityInventory } = await import(
          "@/features/reservation/backend/availability-inventory"
        );
        const { ReservationRecords } = await import(
          "@/features/reservation/backend/reservation-records"
        );
        const { dotyposHoldFixture } = await import(
          "@/features/reservation/backend/workspace-reservation.test-utils"
        );
        const { SeatingMapReleaseGate } = await import(
          "@/features/reservation/backend/seating-map-release-gate"
        );
        const { NoReservationInvitees } = await import(
          "@/features/reservation-invitees/backend/reservation-invitees.test-utils"
        );
        const { PaymentPageProviderStatus } = await import(
          "@/features/checkout/backend/checkout/payment-page-provider-status"
        );
        const { LatePaymentVerificationService } = await import(
          "@/features/checkout/backend/payment/late-payment-verification.service"
        );
        const { ProviderPaymentFinalizationService } = await import(
          "@/features/checkout/backend/payment/provider-payment-finalization.service"
        );
        const { PaymentAttemptRepository } = await import(
          "@/features/checkout/backend/repositories/payment-attempt.repository"
        );
        const { QrPaymentRepository } = await import(
          "@/features/checkout/backend/repositories/qr-payment.repository"
        );
        const repository = await makeRepository();
        const customer = paymentLifecycleCustomerId();
        const reservation = await createHeldReservation(customer);
        const input = makeOrdinaryAdmission(reservation, customer);
        const orderId = standaloneReservationOrderId(reservation.id);
        const accountKey = "synthetic-fio-account";
        const { amount } = input.admission;
        const startTransfer = () =>
          Effect.runPromise(
            repository
              .createPendingQrAttempt({
                orderId,
                locale: input.locale,
                amount,
                ...(firstMethod === "qr"
                  ? {
                      accountingSnapshot: input.snapshot,
                      commitment: input.admission.commitment,
                      publicPayment: { accountKey },
                    }
                  : {
                      publicPayment: {
                        accountKey,
                        useAcceptedCommitment: true,
                      },
                    }),
              })
              .pipe(
                Effect.provideService(FioPollWake, { wake: () => Effect.void })
              )
          );
        const firstTransfer =
          firstMethod === "qr" ? await startTransfer() : undefined;
        const card = await Effect.runPromise(
          firstTransfer
            ? repository.createPendingProviderAttempt({
                orderId,
                amount,
                locale: input.locale,
                provider: "nexi",
                providerOrderId: `order-${uniqueId()}`,
                publicPayment: { accountKey, useAcceptedCommitment: true },
              })
            : admit(repository, reservation, input, { accountKey })
        );
        if (firstMethod !== "unattached card") {
          await Effect.runPromise(
            repository.attachProviderSession({
              id: card.id,
              securityToken: "synthetic-security-token",
              providerRedirectUrl: "https://nexi.example.test/pay",
            })
          );
        }
        // A live card page can fail without ending the order only after
        // the customer has also opened QR.
        const transferAtDecline =
          firstMethod === "card" ? await startTransfer() : firstTransfer;
        const services = Layer.mergeAll(
          WorkspaceReservationRepository.Default,
          LatePaymentRecoveryRepository.Default,
          PaymentAttemptRepository.Default,
          QrPaymentRepository.Default,
          NoReservationInvitees,
          SeatingMapReleaseGate.fromDecision(false),
          Layer.mock(PaymentPageProviderStatus, {}),
          Layer.mock(ProviderPaymentFinalizationService, {}),
          Layer.mock(LatePaymentVerificationService, {}),
          Layer.mock(AdvisoryAvailabilityInventory, {
            tables: Effect.succeed([]),
          }),
          Layer.mock(DotyposService, {}),
          Layer.mock(ReservationRecords, {
            get: (id) => Effect.succeed(dotyposHoldFixture(id)),
          })
        ).pipe(Layer.provide(testDatabase.layer));
        const readStatus = () =>
          ReservationCheckoutStatus.pipe(
            Effect.flatMap((service) =>
              service.refreshStatus({
                orderId: reservation.id,
                returnOutcome: "success",
                includeSupportContact: false,
              })
            ),
            Effect.provide(
              ReservationCheckoutStatus.withVerificationTimeout(
                Duration.seconds(5)
              ).pipe(Layer.provide(services))
            ),
            Effect.runPromise
          );
        const readWindow = () =>
          QrPaymentRepository.pipe(
            Effect.flatMap((payments) =>
              payments.findPaymentWindow(reservation.id)
            ),
            Effect.provide(services),
            Effect.runPromise
          );
        const before = await readWindow();
        assert(before);
        await Effect.runPromise(
          repository.markTerminal({
            orderId,
            id: card.id,
            state: "failed",
            failureCode: "nexi_payment_failed",
            providerOperationId: `synthetic-decline-${firstMethod}`,
            providerStatus: "DECLINED",
          })
        );

        const declined = {
          status: "pending",
          paymentStatus: "pending",
          cardDeclined: true,
          summary: { kind: "cowork", price: amount },
        };
        const first = await readStatus();
        expect(first).toMatchObject(declined);
        expect(first).not.toHaveProperty("paymentPageReopenable");
        expect(first).not.toHaveProperty("retrySelectionSource");
        expect(await readWindow()).toEqual(before);

        const qr = transferAtDecline ?? (await startTransfer());
        const switched = await readWindow();
        expect(switched?.expiresAt.equals(before.expiresAt)).toBe(true);
        expect(await readStatus()).toMatchObject(declined);

        await Effect.runPromise(
          repository.recordVerifiedQrPayment({
            orderId,
            id: qr.id,
            providerOperationId: `synthetic-qr-after-decline-${firstMethod}`,
            paidAt: Temporal.Now.instant(),
          })
        );
        const settled = await readStatus();
        expect(settled).toMatchObject({
          paymentStatus: "paid",
          summary: { kind: "cowork", price: amount },
        });
        expect(settled).not.toHaveProperty("cardDeclined");
      }
    );

    test.each(cardPaymentProviders)(
      "a QR settlement can win after card started the public payment window (%s)",
      async (provider) => {
        const repository = await makeRepository();
        const customer = paymentLifecycleCustomerId();
        const reservation = await createHeldReservation(customer);
        const { admission, locale, snapshot } = makeOrdinaryAdmission(
          reservation,
          customer
        );
        const orderId = standaloneReservationOrderId(reservation.id);
        const accountKey = "synthetic-fio-account";
        const card = await Effect.runPromise(
          repository.createPendingProviderAttempt({
            ...admission,
            locale,
            orderId,
            accountingSnapshot: snapshot,
            provider,
            providerOrderId: `order-${uniqueId()}`,
            publicPayment: { accountKey },
          })
        );
        const qr = await Effect.runPromise(
          repository
            .createPendingQrAttempt({
              orderId,
              amount: admission.amount,
              locale,
              publicPayment: { accountKey, useAcceptedCommitment: true },
            })
            .pipe(
              Effect.provideService(FioPollWake, { wake: () => Effect.void })
            )
        );
        const paidAt = Temporal.Now.instant();
        const settled = await Effect.runPromise(
          repository.recordVerifiedQrPayment({
            orderId,
            id: qr.id,
            providerOperationId: "synthetic-fio-movement",
            paidAt,
          })
        );
        expect(settled).toMatchObject({
          status: "winner",
          transition: { attempt: { id: qr.id }, changed: true },
        });

        const duplicate = await Effect.runPromise(
          repository.markPaid({
            orderId,
            id: card.id,
            providerOperationId: "synthetic-nexi-operation",
            paidAt,
          })
        );
        expect(duplicate).toMatchObject({
          changed: false,
          attempt: { id: card.id, state: "paid", refundState: "required" },
        });
      }
    );

    test.each(cardPaymentProviders)(
      "a concurrent verified card settlement and QR credit produce one winner (%s)",
      async (provider) => {
        const repository = await makeRepository();
        const customer = paymentLifecycleCustomerId();
        const reservation = await createHeldReservation(customer);
        const { admission, locale, snapshot } = makeOrdinaryAdmission(
          reservation,
          customer
        );
        const orderId = standaloneReservationOrderId(reservation.id);
        const accountKey = "synthetic-fio-account";
        const qr = await Effect.runPromise(
          repository
            .createPendingQrAttempt({
              ...admission,
              orderId,
              locale,
              accountingSnapshot: snapshot,
              publicPayment: { accountKey },
            })
            .pipe(
              Effect.provideService(FioPollWake, { wake: () => Effect.void })
            )
        );
        const card = await Effect.runPromise(
          repository.createPendingProviderAttempt({
            orderId,
            amount: admission.amount,
            locale,
            provider,
            providerOrderId: `order-${uniqueId()}`,
            publicPayment: { accountKey, useAcceptedCommitment: true },
          })
        );

        const paidAt = Temporal.Now.instant();
        const [cardSettlement, qrSettlement] = await Promise.all([
          Effect.runPromise(
            repository.markPaid({
              orderId,
              id: card.id,
              paidAt,
              providerOperationId: "synthetic-card-race",
            })
          ),
          Effect.runPromise(
            repository.recordVerifiedQrPayment({
              orderId,
              id: qr.id,
              paidAt,
              providerOperationId: "synthetic-fio-race",
            })
          ),
        ]);
        if (cardSettlement.changed) {
          expect(cardSettlement.attempt.refundState).toBe("not_required");
          expect(qrSettlement.status).toBe("refund");
        } else {
          expect(cardSettlement.attempt.refundState).toBe("required");
          expect(qrSettlement).toMatchObject({
            status: "winner",
            transition: { changed: true, attempt: { id: qr.id } },
          });
        }
      }
    );

    describe("a declined card on an order payable by card or QR", () => {
      const accountKey = "synthetic-fio-account";

      const startCardWithVoucher = async (pageOpened = true) => {
        const repository = await makeRepository();
        const customer = paymentLifecycleCustomerId();
        const voucher = await createVoucher(customer);
        const makeAdmission = (reservation: Reservation) =>
          makeCodeAdmission({
            reservation,
            dotyposCustomerId: customer,
            candidate: voucher.candidate,
            firstServiceDate: "2099-01-01",
          });
        const reservation = await createHeldReservation(customer);
        const admission = makeAdmission(reservation);
        const orderId = standaloneReservationOrderId(reservation.id);
        const card = await Effect.runPromise(
          admit(repository, reservation, admission, { accountKey })
        );
        if (pageOpened) {
          await Effect.runPromise(
            repository.attachProviderSession({
              id: card.id,
              securityToken: "synthetic-security-token",
              providerRedirectUrl: "https://nexi.example.test/pay",
            })
          );
        }
        return {
          card,
          decline: repository.markTerminal({
            id: card.id,
            orderId,
            state: "failed",
            failureCode: "nexi_declined",
          }),
          leaveCardPage: repository.markTerminal({
            id: card.id,
            orderId,
            state: "cancelled",
            failureCode: "nexi_payment_failed",
            providerStatus: "CANCELED",
          }),
          payAgain: async () => {
            const next = await createHeldReservation(customer);
            return Effect.runPromise(
              Effect.result(admit(repository, next, makeAdmission(next)))
            );
          },
          readOrder: async () => {
            const [order] = await Effect.runPromise(
              testDatabase.db
                .select({
                  paymentState: workspaceReservations.paymentState,
                  reservationState: workspaceReservations.reservationState,
                })
                .from(workspaceReservations)
                .where(eq(workspaceReservations.id, reservation.id))
            );
            return order;
          },
          repository,
          orderId,
          startQr: repository
            .createPendingQrAttempt({
              orderId,
              amount: admission.admission.amount,
              locale: admission.locale,
              publicPayment: { accountKey, useAcceptedCommitment: true },
            })
            .pipe(
              Effect.provideService(FioPollWake, { wake: () => Effect.void })
            ),
        };
      };

      test("ends the order and frees its voucher when no QR payment was started", async () => {
        const order = await startCardWithVoucher();
        const ended = await Effect.runPromise(order.decline);
        expect(ended).toMatchObject({
          changed: true,
          attempt: { state: "failed" },
        });
        expect(await order.readOrder()).toEqual({
          paymentState: "failed",
          reservationState: "held",
        });
        expect(await Effect.runPromise(order.decline)).toMatchObject({
          changed: false,
        });
        expect(await order.payAgain()).toMatchObject({ _tag: "Success" });
      });

      test("keeps the order for a QR payment the customer may already have sent", async () => {
        const order = await startCardWithVoucher();
        const qr = await Effect.runPromise(order.startQr);
        await Effect.runPromise(order.decline);
        expect(await order.readOrder()).toEqual({
          paymentState: "pending",
          reservationState: "held",
        });
        expect(await order.payAgain()).toMatchObject({
          failure: { reason: "claim_conflict" },
        });
        expect(
          await Effect.runPromise(
            order.repository.recordVerifiedQrPayment({
              orderId: order.orderId,
              id: qr.id,
              providerOperationId: "synthetic-fio-after-decline",
              paidAt: Temporal.Now.instant(),
            })
          )
        ).toMatchObject({ status: "winner" });
      });

      test("stays payable by QR for a customer who left the card page", async () => {
        const order = await startCardWithVoucher();
        expect(await Effect.runPromise(order.leaveCardPage)).toMatchObject({
          changed: true,
          attempt: { state: "cancelled" },
        });
        expect(await order.readOrder()).toEqual({
          paymentState: "pending",
          reservationState: "held",
        });
        expect(await order.payAgain()).toMatchObject({
          failure: { reason: "claim_conflict" },
        });

        const qr = await Effect.runPromise(order.startQr);
        expect(
          await Effect.runPromise(
            order.repository.recordVerifiedQrPayment({
              orderId: order.orderId,
              id: qr.id,
              providerOperationId: "synthetic-fio-after-cancel",
              paidAt: Temporal.Now.instant(),
            })
          )
        ).toMatchObject({ status: "winner" });
      });

      test("keeps the order payable by QR when the card page never opened", async () => {
        const order = await startCardWithVoucher(false);
        await Effect.runPromise(order.decline);
        expect((await order.readOrder())?.paymentState).toBe("pending");
        await Effect.runPromise(order.startQr);
      });

      test("never shows a QR code for an order that ends at the same moment", async () => {
        const outcomes = await Promise.all(
          ["decline first", "QR first", "together", "together"].map(
            async (sequence) => {
              const order = await startCardWithVoucher();
              const decline = () => Effect.runPromise(order.decline);
              const startQr = () =>
                Effect.runPromise(Effect.result(order.startQr));
              if (sequence === "decline first") await decline();
              const [qr] =
                sequence === "QR first"
                  ? [await startQr(), await decline()]
                  : await Promise.all([
                      startQr(),
                      sequence === "together" ? decline() : undefined,
                    ]);
              return {
                sequence,
                qrStarted: qr._tag === "Success",
                paymentState: (await order.readOrder())?.paymentState,
              };
            }
          )
        );
        for (const { qrStarted, paymentState } of outcomes) {
          expect(paymentState).toBe(qrStarted ? "pending" : "failed");
        }
        expect(outcomes[0]?.qrStarted).toBe(false);
        expect(outcomes[1]?.qrStarted).toBe(true);
      });

      test("recovers a second card try captured after the decline", async () => {
        const order = await startCardWithVoucher();
        await Effect.runPromise(order.decline);
        const captured = await Effect.runPromise(
          order.repository.markPaid({
            id: order.card.id,
            orderId: order.orderId,
            providerOperationId: "synthetic-second-try",
            paidAt: Temporal.Now.instant(),
          })
        );
        expect(captured.settlement).toBe("recovery_pending");
        const recoveries = await Effect.runPromise(
          testDatabase.db
            .select({ state: latePaymentRecoveries.state })
            .from(latePaymentRecoveries)
            .where(eq(latePaymentRecoveries.paymentAttemptId, order.card.id))
        );
        expect(recoveries).toEqual([{ state: "pending" }]);
      });
    });

    test("records required Nexi refund for a verified card after forced cancellation", async () => {
      const repository = await makeRepository();
      const customer = paymentLifecycleCustomerId();
      const reservation = await createHeldReservation(customer);
      const { admission, locale, snapshot } = makeOrdinaryAdmission(
        reservation,
        customer
      );
      const orderId = standaloneReservationOrderId(reservation.id);
      const accountKey = "synthetic-fio-account";
      const qr = await Effect.runPromise(
        repository
          .createPendingQrAttempt({
            ...admission,
            orderId,
            locale,
            accountingSnapshot: snapshot,
            publicPayment: { accountKey },
          })
          .pipe(Effect.provideService(FioPollWake, { wake: () => Effect.void }))
      );
      const card = await Effect.runPromise(
        repository.createPendingProviderAttempt({
          orderId,
          amount: admission.amount,
          locale,
          provider: "nexi",
          providerOrderId: `order-${uniqueId()}`,
          publicPayment: { accountKey, useAcceptedCommitment: true },
        })
      );

      const claim = await Effect.runPromise(
        Effect.gen(function* () {
          const reservations = yield* WorkspaceReservationRepository;
          return yield* reservations.claimRequestedCancellation({
            cause: "operator",
            id: reservation.id,
            staleCancellingBefore: Temporal.Now.instant(),
            pendingPaymentCancellation: {
              paymentAttemptId: qr.id,
              failureCode: "renamed_code",
            },
          });
        }).pipe(
          Effect.provide(
            WorkspaceReservationRepository.Default.pipe(
              Layer.provide(testDatabase.layer)
            )
          )
        )
      );
      expect(claim).not.toBeNull();
      const settled = await Effect.runPromise(
        repository.markPaid({
          orderId,
          id: card.id,
          paidAt: Temporal.Now.instant(),
          providerOperationId: "fixture-card",
        })
      );
      expect(settled).toMatchObject({
        changed: false,
        settlement: "refund_required",
        attempt: { refundState: "required" },
      });
    });

    test("settles an admitted card retry outside its order’s earlier shared window", async () => {
      const repository = await makeRepository();
      const customer = paymentLifecycleCustomerId();
      const reservation = await createHeldReservation(customer);
      const { admission, locale, snapshot } = makeOrdinaryAdmission(
        reservation,
        customer
      );
      const orderId = standaloneReservationOrderId(reservation.id);
      const old = await Effect.runPromise(
        repository.createPendingProviderAttempt({
          ...admission,
          orderId,
          locale,
          accountingSnapshot: snapshot,
          provider: "nexi",
          providerOrderId: `order-${uniqueId()}`,
          publicPayment: { accountKey: "synthetic-nexi-account" },
        })
      );
      const expiredAt = Temporal.Now.instant().add({ minutes: 31 });
      expect(
        await Effect.runPromise(
          repository.expirePublicPaymentWindow({
            orderId,
            checkedAt: expiredAt,
          })
        )
      ).toBe(true);
      await Effect.runPromise(
        testDatabase.db
          .update(workspaceReservations)
          .set({
            activePaymentAttemptId: null,
            reservationState: "held",
            reservationHoldExpiresAt: Temporal.Now.instant().add({
              minutes: 20,
            }),
          })
          .where(eq(workspaceReservations.id, reservation.id))
      );
      const retried = await Effect.runPromise(
        repository.createPendingProviderAttempt({
          orderId,
          amount: admission.amount,
          commitment: admission.commitment,
          locale,
          accountingSnapshot: snapshot,
          provider: "nexi",
          providerOrderId: `order-${uniqueId()}`,
          retriedAttempt: { ...old, state: "expired" },
        })
      );
      const paid = await Effect.runPromise(
        repository.markPaid({
          orderId,
          id: retried.id,
          providerOperationId: "synthetic-retry-paid",
          paidAt: Temporal.Now.instant(),
        })
      );
      expect(paid.changed).toBe(true);
    });

    test("expires a QR-first window and admits only one durable late receipt for recovery", async () => {
      const repository = await makeRepository();
      const customer = paymentLifecycleCustomerId();
      const reservation = await createHeldReservation(customer);
      const { admission, locale, snapshot } = makeOrdinaryAdmission(
        reservation,
        customer
      );
      const orderId = standaloneReservationOrderId(reservation.id);
      const qr = await Effect.runPromise(
        repository
          .createPendingQrAttempt({
            ...admission,
            orderId,
            locale,
            accountingSnapshot: snapshot,
            publicPayment: { accountKey: "synthetic-fio-account" },
          })
          .pipe(Effect.provideService(FioPollWake, { wake: () => Effect.void }))
      );
      const card = await Effect.runPromise(
        repository.createPendingProviderAttempt({
          orderId,
          amount: admission.amount,
          locale,
          provider: "nexi",
          providerOrderId: `order-${uniqueId()}`,
          publicPayment: {
            accountKey: "synthetic-fio-account",
            useAcceptedCommitment: true,
          },
        })
      );
      expect(card.id).not.toBe(qr.id);
      const checkedAt = Temporal.Now.instant().add({ minutes: 31 });
      expect(
        await Effect.runPromise(
          repository.expirePublicPaymentWindow({ orderId, checkedAt })
        )
      ).toBe(true);

      const record = (providerOperationId: string) =>
        Effect.runPromise(
          repository.recordVerifiedQrPayment({
            orderId,
            id: qr.id,
            paidAt: checkedAt,
            providerOperationId,
          })
        );
      expect(await record("synthetic-late-credit")).toEqual({
        status: "recover",
      });
      expect(await record("synthetic-late-duplicate")).toEqual({
        status: "refund",
      });
      expect(
        await Effect.runPromise(
          repository.expirePublicPaymentWindow({ orderId, checkedAt })
        )
      ).toBe(false);
    });

    test("keeps a card settlement verified at cutoff in durable recovery", async () => {
      const repository = await makeRepository();
      const customer = paymentLifecycleCustomerId();
      const reservation = await createHeldReservation(customer);
      const { admission, locale, snapshot } = makeOrdinaryAdmission(
        reservation,
        customer
      );
      const orderId = standaloneReservationOrderId(reservation.id);
      const card = await Effect.runPromise(
        repository.createPendingProviderAttempt({
          ...admission,
          orderId,
          locale,
          accountingSnapshot: snapshot,
          provider: "nexi",
          providerOrderId: `order-${uniqueId()}`,
          publicPayment: { accountKey: "synthetic-fio-account" },
        })
      );
      const observedAt = Temporal.Now.instant().add({ minutes: 31 });
      expect(
        await Effect.runPromise(
          repository.markPaid({
            orderId,
            id: card.id,
            paidAt: observedAt,
            providerOperationId: "synthetic-captured-card",
          })
        )
      ).toMatchObject({
        changed: false,
        settlement: "recovery_pending",
        attempt: { id: card.id },
      });

      expect(
        await Effect.runPromise(
          repository.expirePublicPaymentWindow({
            orderId,
            checkedAt: observedAt,
          })
        )
      ).toBe(false);
    });

    test.each([
      "open after card failure",
      "open after card failure with no verified operation ID",
      "open after card failure at provider finalization",
      "open with a processing card recovery",
      "open with a different card operation in recovery",
      "open with a card refund required",
      "open with a card refund completed",
      "paid by QR after card failure",
      "paid by QR while card recovery lacked an operation ID",
      "paid by QR before a late card operation ID is known",
      "paid by card with a partial refund",
      "eligible",
      "expired after card failure",
      "superseded",
      "operation ID arrives later",
    ] as const)(
      "reconciles a verified card payment on a QR-first booking that is %s",
      async (booking) => {
        const { NexiWebhookService } = await import(
          "../payment/nexi-webhook.service"
        );
        const { PaymentProviders } = await import(
          "../payment/payment-provider"
        );
        const { PaymentRefundService } = await import(
          "../payment/payment-refund.service"
        );
        const { LatePaymentRecoveryQueueService } = await import(
          "../payment/late-payment-recovery-queue.service"
        );
        const { PaymentAttemptRepository } = await import(
          "./payment-attempt.repository"
        );
        const { PaymentRefundRepository } = await import(
          "./payment-refund.repository"
        );
        const { WebhookEventRepository } = await import(
          "./webhook-event.repository"
        );
        const { ReservationFulfillment } = await import(
          "../fulfillment/reservation-fulfillment.service"
        );
        const { PaidFulfillmentQueueService } = await import(
          "../fulfillment/paid-fulfillment-queue.service"
        );
        const { ProviderPaymentFinalizationService } = await import(
          "../payment/provider-payment-finalization.service"
        );
        const { CheckoutAnalytics } = await import(
          "../analytics/checkout-analytics.service"
        );
        const { withReservationPaymentHandlers } = await import(
          "../payment/order-payment-handlers.test-utils"
        );

        const lifecycle = await makeRepository();
        const recoveries = await makeLateRecoveryRepository();
        const customer = paymentLifecycleCustomerId();
        const reservation = await createHeldReservation(customer);
        const orderId = standaloneReservationOrderId(reservation.id);
        const conflictingCardOperation =
          booking === "open with a different card operation in recovery";
        const existingCardRecovery =
          booking === "open with a processing card recovery" ||
          conflictingCardOperation;
        const cardRefundCompleted =
          booking === "open with a card refund completed";
        const existingCardRefund =
          booking === "open with a card refund required" || cardRefundCompleted;
        const voucher =
          existingCardRecovery || existingCardRefund
            ? await createVoucher(customer)
            : undefined;
        const { admission, locale, snapshot } = voucher
          ? makeCodeAdmission({
              reservation,
              dotyposCustomerId: customer,
              candidate: voucher.candidate,
              firstServiceDate: "2099-01-01",
            })
          : makeOrdinaryAdmission(reservation, customer);
        const accountKey = "synthetic-fio-account";
        const qr = await Effect.runPromise(
          lifecycle
            .createPendingQrAttempt({
              ...admission,
              orderId,
              locale,
              accountingSnapshot: snapshot,
              publicPayment: { accountKey },
            })
            .pipe(
              Effect.provideService(FioPollWake, { wake: () => Effect.void })
            )
        );
        const providerOrderId = `order-${uniqueId()}`;
        const card = await Effect.runPromise(
          lifecycle.createPendingProviderAttempt({
            orderId,
            locale,
            amount: admission.amount,
            provider: "nexi",
            providerOrderId,
            publicPayment: { accountKey, useAcceptedCommitment: true },
          })
        );
        const securityToken = "synthetic-webhook-verification";
        await Effect.runPromise(
          lifecycle.attachProviderSession({
            id: card.id,
            securityToken,
            providerRedirectUrl: "https://payments.example/synthetic-page",
          })
        );
        const expiresAt = Temporal.Now.instant().add({ minutes: 31 });
        const throughFinalization =
          booking === "open after card failure at provider finalization";
        const missingWinnerOperationId =
          booking === "open after card failure with no verified operation ID";
        const workerRecordedRefundFirst =
          booking === "paid by QR before a late card operation ID is known";
        const workerLacksOperationId =
          booking === "paid by QR while card recovery lacked an operation ID" ||
          workerRecordedRefundFirst;
        const cardPartiallyRefunded =
          booking === "paid by card with a partial refund";
        const qrWins =
          booking === "paid by QR after card failure" || workerLacksOperationId;
        const windowOpen =
          booking === "open after card failure" ||
          missingWinnerOperationId ||
          throughFinalization ||
          existingCardRecovery ||
          existingCardRefund ||
          cardPartiallyRefunded ||
          qrWins;
        if (windowOpen || booking === "expired after card failure") {
          await Effect.runPromise(
            lifecycle.markTerminal({
              orderId,
              id: card.id,
              state: "failed",
              failureCode: "nexi_payment_failed",
              providerOperationId: missingWinnerOperationId
                ? "synthetic-declined-operation"
                : undefined,
            })
          );
        }
        if (!windowOpen) {
          await Effect.runPromise(
            lifecycle.expirePublicPaymentWindow({
              orderId,
              checkedAt: expiresAt,
            })
          );
        }
        if (booking === "superseded") {
          await Effect.runPromise(
            testDatabase.db
              .update(workspaceReservations)
              .set({
                reservationState: "cancelled",
                reservationCancelledAt: expiresAt,
                cancellationCause: "checkout_superseded",
              })
              .where(eq(workspaceReservations.id, reservation.id))
          );
        }

        const operationId = "synthetic-verified-card-operation";
        const recoveryOperationId = conflictingCardOperation
          ? "synthetic-other-operation-in-recovery"
          : operationId;
        let verifiedOperationId =
          booking === "operation ID arrives later" || missingWinnerOperationId
            ? undefined
            : operationId;
        const enqueue = mock(() => Effect.void);
        const enqueuePaid = mock(() => Effect.void);
        const fulfill = mock(() => Effect.void);
        const paymentCompleted = mock(() => Effect.void);
        const databaseLayer = testDatabase.layer;
        const dependencies = Layer.mergeAll(
          PaymentAttemptRepository.Default.pipe(Layer.provide(databaseLayer)),
          PaymentRefundRepository.Default.pipe(Layer.provide(databaseLayer)),
          WebhookEventRepository.Default.pipe(Layer.provide(databaseLayer)),
          WorkspaceReservationRepository.Default.pipe(
            Layer.provide(databaseLayer)
          ),
          Layer.succeed(PaymentLifecycleRepository, lifecycle),
          Layer.succeed(LatePaymentRecoveryRepository, recoveries),
          Layer.mock(LatePaymentRecoveryQueueService, { enqueue }),
          Layer.mock(PaidFulfillmentQueueService, { enqueue: enqueuePaid }),
          Layer.mock(ReservationFulfillment, { run: fulfill }),
          Layer.mock(CheckoutAnalytics, { paymentCompleted }),
          Layer.mock(PaymentRefundService, {}),
          Layer.mock(PaymentProviders, {
            activeProviders: ["nexi"],
            forAttempt: () => ({
              verify: () =>
                Effect.succeed({
                  status: "success" as const,
                  providerOperationId: verifiedOperationId,
                  providerStatus: "EXECUTED",
                  hasActivity: true,
                  mayHoldMoney: true,
                  mismatches: [],
                }),
            }),
          })
        ).pipe(withReservationPaymentHandlers);
        try {
          const outcome = await Effect.runPromise(
            Effect.gen(function* () {
              const webhook = yield* NexiWebhookService;
              const finalization = yield* ProviderPaymentFinalizationService;
              const reservations = yield* WorkspaceReservationRepository;
              const paymentAttempts = yield* PaymentAttemptRepository;
              const refunds = yield* PaymentRefundRepository;
              const refundCard = Effect.fnUntraced(function* (
                refundedAmountValue = admission.amount.value
              ) {
                const refundedAt = Temporal.Now.instant();
                expect(
                  yield* refunds.recordRefund({
                    id: card.id,
                    refundedAmountValue,
                    refundedAt,
                    recordedAt: refundedAt,
                  })
                ).toBe("recorded");
              });
              const requireCardRefund = () =>
                recoveries.requireRefund({
                  paymentAttemptId: card.id,
                  workspaceReservationId: reservation.id,
                  failureCode: "late_payment_superseded_attempt",
                  completedAt: Temporal.Now.instant(),
                });
              const eventId = `evt-${uniqueId()}`;
              const notify = (id = `evt-${uniqueId()}`) =>
                webhook.processNotification({
                  eventId: id,
                  securityToken,
                  operation: {
                    orderId: providerOrderId,
                    operationId,
                    operationType: "CAPTURE",
                    operationResult: "EXECUTED",
                    operationAmount: String(admission.amount.value),
                    operationCurrency: "CZK",
                  },
                });
              if (
                existingCardRecovery ||
                existingCardRefund ||
                workerLacksOperationId
              ) {
                const observedAt = Temporal.Now.instant();
                yield* recoveries.start({
                  paymentAttemptId: card.id,
                  workspaceReservationId: reservation.id,
                  providerOperationId: workerLacksOperationId
                    ? undefined
                    : recoveryOperationId,
                  providerStatus: workerLacksOperationId
                    ? undefined
                    : "EXECUTED",
                  verifiedPaidAt: observedAt,
                });
                expect(
                  yield* recoveries.claim({
                    paymentAttemptId: card.id,
                    staleProcessingBefore: observedAt,
                  })
                ).toMatchObject({ state: "processing" });
                if (existingCardRefund) {
                  yield* requireCardRefund();
                  if (cardRefundCompleted) yield* refundCard();
                }
              }
              if (qrWins) {
                expect(
                  yield* lifecycle.recordVerifiedQrPayment({
                    orderId,
                    id: qr.id,
                    providerOperationId: "synthetic-winning-qr-transfer",
                    paidAt: Temporal.Now.instant(),
                  })
                ).toMatchObject({ status: "winner" });
              }
              if (workerRecordedRefundFirst) yield* requireCardRefund();
              if (throughFinalization) {
                expect(
                  yield* finalization.finalizePendingProviderPayment({
                    orderId,
                    paymentAttemptId: card.id,
                  })
                ).toBe("paid");
              } else if (conflictingCardOperation) {
                expect(yield* Effect.flip(notify(eventId))).toMatchObject({
                  errorCode: "nexi_webhook_transition_failed",
                });
              } else {
                expect((yield* notify(eventId)).status).toBe("accepted");
              }
              if (existingCardRecovery || existingCardRefund) {
                expect(
                  yield* reservations.findById(reservation.id)
                ).toMatchObject({
                  paymentState: "pending",
                  activePaymentAttemptId: qr.id,
                });
                if (existingCardRecovery) {
                  expect(
                    yield* paymentAttempts.findById(card.id)
                  ).toMatchObject({
                    state: "failed",
                  });
                  yield* requireCardRefund();
                }
                expect(
                  yield* lifecycle.recordVerifiedQrPayment({
                    orderId,
                    id: qr.id,
                    providerOperationId: "synthetic-winning-qr-transfer",
                    paidAt: Temporal.Now.instant(),
                  })
                ).toMatchObject({ status: "winner" });
              } else if (qrWins) {
                expect(yield* paymentAttempts.findById(card.id)).toMatchObject({
                  state: "paid",
                  refundState: "required",
                  lastProviderOperationId: operationId,
                });
                if (workerLacksOperationId && !workerRecordedRefundFirst) {
                  yield* requireCardRefund();
                  expect(
                    yield* paymentAttempts.findById(card.id)
                  ).toMatchObject({
                    state: "paid",
                    refundState: "required",
                    lastProviderOperationId: operationId,
                    lastProviderStatus: "EXECUTED",
                  });
                }
                yield* refundCard();
                expect((yield* notify()).status).toBe("accepted");
              } else if (windowOpen) {
                expect(
                  yield* lifecycle.recordVerifiedQrPayment({
                    orderId,
                    id: qr.id,
                    providerOperationId: "synthetic-distinct-qr-transfer",
                    paidAt: Temporal.Now.instant(),
                  })
                ).toEqual({ status: "refund" });
                if (!throughFinalization) {
                  expect((yield* notify(eventId)).status).toBe("duplicate");
                }
                if (cardPartiallyRefunded) {
                  yield* refundCard(1);
                  expect((yield* notify()).status).toBe("accepted");
                }
                if (missingWinnerOperationId) {
                  expect(
                    yield* paymentAttempts.findById(card.id)
                  ).toMatchObject({
                    state: "paid",
                    lastProviderOperationId: null,
                  });
                  verifiedOperationId = operationId;
                  expect((yield* notify()).status).toBe("accepted");
                  verifiedOperationId = undefined;
                  expect((yield* notify()).status).toBe("accepted");
                }
              }
              if (booking === "operation ID arrives later") {
                expect(
                  yield* recoveries.findByPaymentAttemptId(card.id)
                ).toMatchObject({
                  state: "pending",
                  providerOperationId: null,
                });
                verifiedOperationId = operationId;
                expect((yield* notify()).status).toBe("accepted");
                verifiedOperationId = undefined;
                expect((yield* notify()).status).toBe("accepted");
              }
              return {
                reservation: yield* reservations.findById(reservation.id),
                attempt: yield* paymentAttempts.findById(card.id),
                recovery: yield* recoveries.findByPaymentAttemptId(card.id),
              };
            }).pipe(
              Effect.provide(
                Layer.merge(
                  NexiWebhookService.Default,
                  ProviderPaymentFinalizationService.Default
                ).pipe(Layer.provideMerge(dependencies))
              )
            )
          );
          if (existingCardRecovery || existingCardRefund) {
            expect(outcome.reservation).toMatchObject({
              paymentState: "paid",
              activePaymentAttemptId: qr.id,
            });
            expect(outcome.attempt).toMatchObject({
              state: "paid",
              refundState: cardRefundCompleted ? "refunded" : "required",
              lastProviderOperationId: recoveryOperationId,
            });
            expect(outcome.recovery).toMatchObject({
              state: "refund_required",
              providerOperationId: recoveryOperationId,
            });
            expect(
              await Effect.runPromise(
                testDatabase.db
                  .select({
                    paymentAttemptId: voucherRedemptions.paymentAttemptId,
                    state: voucherRedemptions.state,
                  })
                  .from(voucherRedemptions)
                  .where(eq(voucherRedemptions.paymentAttemptId, qr.id))
              )
            ).toEqual([{ paymentAttemptId: qr.id, state: "redeemed" }]);
            expect(enqueue).toHaveBeenCalledTimes(
              existingCardRecovery && !conflictingCardOperation ? 1 : 0
            );
            expect(enqueuePaid).toHaveBeenCalledTimes(0);
            expect(paymentCompleted).toHaveBeenCalledTimes(0);
            expect(fulfill).toHaveBeenCalledTimes(0);
            return;
          }
          if (qrWins) {
            expect(outcome.reservation).toMatchObject({
              paymentState: "paid",
              activePaymentAttemptId: qr.id,
            });
            expect(outcome.attempt).toMatchObject({
              state: "paid",
              refundState: "refunded",
              lastProviderOperationId: operationId,
            });
            if (workerLacksOperationId) {
              expect(outcome.recovery).toMatchObject({
                state: "refund_required",
              });
            } else {
              expect(outcome.recovery).toBeNull();
            }
            expect(enqueue).toHaveBeenCalledTimes(0);
            expect(enqueuePaid).toHaveBeenCalledTimes(0);
            expect(paymentCompleted).toHaveBeenCalledTimes(0);
            expect(fulfill).toHaveBeenCalledTimes(0);
            return;
          }
          if (windowOpen) {
            expect(outcome.reservation).toMatchObject({
              paymentState: "paid",
              activePaymentAttemptId: card.id,
            });
            expect(outcome.attempt).toMatchObject({
              state: "paid",
              refundState: cardPartiallyRefunded ? "refunded" : "not_required",
              lastWebhookEventId: throughFinalization
                ? null
                : expect.any(String),
              lastProviderOperationId: operationId,
              lastProviderStatus: "EXECUTED",
            });
            expect(outcome.recovery).toBeNull();
            expect(enqueue).toHaveBeenCalledTimes(0);
            expect(paymentCompleted).toHaveBeenCalledTimes(1);
            if (throughFinalization) {
              expect(fulfill).toHaveBeenCalledTimes(0);
              expect(enqueuePaid).toHaveBeenCalledTimes(1);
              expect(enqueuePaid).toHaveBeenCalledWith({ orderId });
            } else {
              expect(enqueuePaid).toHaveBeenCalledTimes(0);
              expect(fulfill).toHaveBeenCalledTimes(
                // The repeated event queues again: this fulfillment never settles.
                2 +
                  (cardPartiallyRefunded ? 1 : 0) +
                  (missingWinnerOperationId ? 2 : 0)
              );
              expect(fulfill).toHaveBeenCalledWith(orderId);
            }
            return;
          }
          expect(fulfill).toHaveBeenCalledTimes(0);
          if (booking !== "superseded") {
            expect(outcome.reservation?.activePaymentAttemptId).toBe(card.id);
            expect(outcome.attempt).toMatchObject({
              state: "expired",
              refundState: "not_required",
            });
            expect(outcome.recovery).toMatchObject({
              state: "pending",
              providerOperationId: operationId,
            });
            expect(enqueue).toHaveBeenCalledWith({ paymentAttemptId: card.id });
          } else {
            expect(outcome.reservation).toMatchObject({
              activePaymentAttemptId: qr.id,
              cancellationCause: "checkout_superseded",
            });
            expect(outcome.attempt).toMatchObject({
              state: "paid",
              refundState: "required",
            });
            expect(outcome.recovery).toBeNull();
            expect(enqueue).toHaveBeenCalledTimes(0);
          }
        } finally {
          await testDatabase.pool.query(
            "delete from webhook_events where payment_attempt_id = $1",
            [card.id]
          );
          if (voucher) {
            await testDatabase.pool.query(
              "delete from voucher_redemptions where voucher_id = $1",
              [voucher.candidate.provenance.providerReference]
            );
            await voucher.cleanup();
          }
        }
      }
    );

    test("returns refund work for a late QR credit to a reservation superseded by another checkout", async () => {
      const repository = await makeRepository();
      const customer = paymentLifecycleCustomerId();
      const reservation = await createHeldReservation(customer);
      const { admission, locale, snapshot } = makeOrdinaryAdmission(
        reservation,
        customer
      );
      const orderId = standaloneReservationOrderId(reservation.id);
      const qr = await Effect.runPromise(
        repository
          .createPendingQrAttempt({
            ...admission,
            orderId,
            locale,
            accountingSnapshot: snapshot,
            publicPayment: { accountKey: "synthetic-fio-account" },
          })
          .pipe(Effect.provideService(FioPollWake, { wake: () => Effect.void }))
      );
      const expiredAt = Temporal.Now.instant().add({ minutes: 31 });
      await Effect.runPromise(
        repository.expirePublicPaymentWindow({ orderId, checkedAt: expiredAt })
      );
      await Effect.runPromise(
        testDatabase.db
          .update(workspaceReservations)
          .set({
            reservationState: "cancelled",
            cancellationCause: "checkout_superseded",
            reservationCancelledAt: expiredAt,
          })
          .where(eq(workspaceReservations.id, reservation.id))
      );

      expect(
        await Effect.runPromise(
          repository.recordVerifiedQrPayment({
            orderId,
            id: qr.id,
            providerOperationId: "synthetic-superseded-transfer",
            paidAt: expiredAt,
          })
        )
      ).toEqual({ status: "refund" });
    });

    test("releases voucher credit when an exact late QR receipt reaches recovery before hold cleanup", async () => {
      const repository = await makeRepository();
      const customer = paymentLifecycleCustomerId();
      const voucher = await createVoucher(customer);
      try {
        const reservation = await createHeldReservation(customer);
        const { admission, locale, snapshot } = makeCodeAdmission({
          reservation,
          dotyposCustomerId: customer,
          candidate: voucher.candidate,
          firstServiceDate: "2099-01-01",
        });
        const orderId = standaloneReservationOrderId(reservation.id);
        const qr = await Effect.runPromise(
          repository
            .createPendingQrAttempt({
              ...admission,
              orderId,
              locale,
              accountingSnapshot: snapshot,
              publicPayment: { accountKey: "synthetic-fio-account" },
            })
            .pipe(
              Effect.provideService(FioPollWake, { wake: () => Effect.void })
            )
        );

        expect(
          await Effect.runPromise(
            repository.recordVerifiedQrPayment({
              orderId,
              id: qr.id,
              providerOperationId: "synthetic-voucher-transfer",
              paidAt: Temporal.Now.instant().add({ minutes: 31 }),
            })
          )
        ).toEqual({ status: "recover" });

        const another = await createHeldReservation(customer);
        const replay = makeCodeAdmission({
          reservation: another,
          dotyposCustomerId: customer,
          candidate: voucher.candidate,
          firstServiceDate: "2099-01-01",
        });
        expect(
          await Effect.runPromise(admit(repository, another, replay))
        ).toMatchObject({
          amount: admission.amount,
          state: "created",
        });
      } finally {
        await testDatabase.pool.query(
          "delete from voucher_redemptions where voucher_id = $1",
          [voucher.candidate.provenance.providerReference]
        );
        await voucher.cleanup();
      }
    });

    test("refund-only work for a losing card leaves an eligible late QR credit recoverable", async () => {
      const lifecycle = await makeRepository();
      const recoveries = await makeLateRecoveryRepository();
      const customer = paymentLifecycleCustomerId();
      const reservation = await createHeldReservation(customer);
      const { admission, locale, snapshot } = makeOrdinaryAdmission(
        reservation,
        customer
      );
      const orderId = standaloneReservationOrderId(reservation.id);
      const accountKey = "synthetic-fio-account";
      const qr = await Effect.runPromise(
        lifecycle
          .createPendingQrAttempt({
            ...admission,
            orderId,
            locale,
            accountingSnapshot: snapshot,
            publicPayment: { accountKey },
          })
          .pipe(Effect.provideService(FioPollWake, { wake: () => Effect.void }))
      );
      const card = await Effect.runPromise(
        lifecycle.createPendingProviderAttempt({
          orderId,
          locale,
          amount: admission.amount,
          provider: "nexi",
          providerOrderId: `order-${uniqueId()}`,
          publicPayment: { accountKey, useAcceptedCommitment: true },
        })
      );
      await Effect.runPromise(
        lifecycle.markTerminal({
          orderId,
          id: card.id,
          state: "cancelled",
          failureCode: "nexi_cancelled",
        })
      );
      const observedAt = Temporal.Now.instant().add({ minutes: 31 });
      const cardSettlement = {
        paymentAttemptId: card.id,
        workspaceReservationId: reservation.id,
      };
      await Effect.runPromise(
        recoveries.start({
          ...cardSettlement,
          providerOperationId: "fixture-refund-only-nexi",
          verifiedPaidAt: observedAt,
        })
      );
      await Effect.runPromise(
        recoveries.claim({
          paymentAttemptId: card.id,
          staleProcessingBefore: observedAt,
        })
      );
      await Effect.runPromise(
        recoveries.requireRefund({
          ...cardSettlement,
          failureCode: "late_payment_superseded_attempt",
          completedAt: observedAt,
        })
      );

      const recordQr = (providerOperationId: string) =>
        Effect.runPromise(
          lifecycle.recordVerifiedQrPayment({
            orderId,
            id: qr.id,
            paidAt: observedAt,
            providerOperationId,
          })
        );
      expect(await recordQr("fixture-eligible-qr")).toEqual({
        status: "recover",
      });
      expect(await recordQr("fixture-eligible-qr")).toEqual({
        status: "recover",
      });
      expect(await recordQr("fixture-duplicate-qr")).toEqual({
        status: "refund",
      });
      expect(
        await Effect.runPromise(recoveries.findByPaymentAttemptId(card.id))
      ).toMatchObject({
        state: "refund_required",
        providerOperationId: "fixture-refund-only-nexi",
      });
      expect(
        await Effect.runPromise(recoveries.findByPaymentAttemptId(qr.id))
      ).toMatchObject({
        state: "pending",
        providerOperationId: "fixture-eligible-qr",
      });
    });

    test("redelivers stale hold cleanup after an interleaved shared-window admission wins the CAS", async () => {
      const { ReservationHoldCleanupService } = await import(
        "../holds/reservation-hold-cleanup.service"
      );
      const { UnpaidHoldRelease } = await import(
        "../holds/unpaid-hold-release.service"
      );
      const { CheckoutAnalytics } = await import(
        "../analytics/checkout-analytics.service"
      );
      const { ProviderPaymentDeferral, ProviderPaymentFinalizationService } =
        await import("../payment/provider-payment-finalization.service");
      const { QrPaymentRepository } = await import("./qr-payment.repository");
      const lifecycle = await makeRepository();
      const customer = paymentLifecycleCustomerId();
      const reservation = await createHeldReservation(customer);
      const orderId = standaloneReservationOrderId(reservation.id);
      const { admission, locale, snapshot } = makeOrdinaryAdmission(
        reservation,
        customer
      );
      const oldCutoff = Temporal.Now.instant().add({ minutes: 1 });
      await Effect.runPromise(
        testDatabase.db
          .update(workspaceReservations)
          .set({ reservationHoldExpiresAt: oldCutoff })
          .where(eq(workspaceReservations.id, reservation.id))
      );

      const admitQr = lifecycle
        .createPendingQrAttempt({
          ...admission,
          orderId,
          locale,
          accountingSnapshot: snapshot,
          publicPayment: { accountKey: "synthetic-fio-account" },
        })
        .pipe(Effect.provideService(FioPollWake, { wake: () => Effect.void }));
      let interleavedAdmission = false;
      const racingReservations = Layer.effect(
        WorkspaceReservationRepository,
        Effect.gen(function* () {
          const reservations = yield* WorkspaceReservationRepository;
          return {
            ...reservations,
            claimCancellation: Effect.fnUntraced(function* (input) {
              if (!interleavedAdmission) {
                interleavedAdmission = true;
                yield* admitQr;
              }
              return yield* reservations.claimCancellation(input);
            }),
          };
        })
      ).pipe(
        Layer.provide(
          WorkspaceReservationRepository.Default.pipe(
            Layer.provide(testDatabase.layer)
          )
        )
      );
      const cancelReservation = mock(() => Effect.void);
      const dependencies = Layer.mergeAll(
        racingReservations,
        QrPaymentRepository.Default.pipe(Layer.provide(testDatabase.layer)),
        WorkspaceDatabaseAdvisoryLock.makeLayer(testDatabase.databasePool),
        Layer.succeed(PaymentLifecycleRepository, lifecycle),
        Layer.mock(ProviderPaymentFinalizationService, {}),
        Layer.mock(CheckoutAnalytics, {
          reservationAbandoned: () => Effect.void,
        }),
        Layer.mock(
          DotyposService,
          holdReleaseDotypos({
            getReservationStatus: () => Effect.succeed("NEW"),
            cancelReservation,
          })
        )
      );
      const runCleanup = (checkedAt: Temporal.Instant) =>
        Effect.runPromise(
          Effect.gen(function* () {
            const cleanup = yield* ReservationHoldCleanupService;
            const qr = yield* QrPaymentRepository;
            const outcome = yield* cleanup.cancelOrderHold({
              orderId: reservation.id,
              holdExpiresAt: oldCutoff,
              checkedAt,
            });
            return {
              outcome,
              window: yield* qr.findPaymentWindow(reservation.id),
            };
          }).pipe(
            Effect.provide(
              ReservationHoldCleanupService.Default.pipe(
                Layer.provide(UnpaidHoldRelease.Default),
                Layer.provideMerge(dependencies)
              )
            )
          )
        );

      const first = await runCleanup(oldCutoff.add({ seconds: 1 }));
      expect(first.outcome).toBeInstanceOf(ProviderPaymentDeferral);
      const firstWindow = requireValue(first.window, "payment window");
      expect(
        first.outcome instanceof ProviderPaymentDeferral &&
          first.outcome.abandonmentCutoff.equals(firstWindow.expiresAt)
      ).toBe(true);
      expect(interleavedAdmission).toBe(true);
      expect(cancelReservation).toHaveBeenCalledTimes(0);

      const next = await runCleanup(firstWindow.expiresAt);
      expect(next.outcome).toBe("cancelled");
      expect(cancelReservation).toHaveBeenCalledTimes(1);
    });

    test("admits only one successor of the exact marked Nexi attempt", async () => {
      const repository = await makeRepository();
      const dotyposCustomerId = paymentLifecycleCustomerId();
      const reservation = await createHeldReservation(dotyposCustomerId);
      const { admission, locale, snapshot } = makeOrdinaryAdmission(
        reservation,
        dotyposCustomerId
      );
      const orderId = standaloneReservationOrderId(reservation.id);
      const payment = {
        orderId,
        amount: admission.amount,
        commitment: admission.commitment,
        locale,
        accountingSnapshot: snapshot,
      };
      const nexi = await Effect.runPromise(
        repository.createPendingProviderAttempt({
          ...payment,
          provider: "nexi",
          providerOrderId: `order-${uniqueId()}`,
        })
      );
      const { attempt: marked } = await Effect.runPromise(
        repository.markTerminal({
          id: nexi.id,
          orderId,
          state: "failed",
          ...unpaidOutcomeColumns("fallback_eligible"),
        })
      );
      const releaseRetriedAttempt = (retriedAttemptId: typeof marked.id) =>
        Effect.runPromise(
          Effect.gen(function* () {
            const reservations = yield* WorkspaceReservationRepository;
            return yield* reservations.releaseRetriedAttempt({
              id: reservation.id,
              retriedAttemptId,
              heldUntilAfter: Temporal.Now.instant(),
            });
          }).pipe(
            Effect.provide(
              WorkspaceReservationRepository.Default.pipe(
                Layer.provide(testDatabase.layer)
              )
            )
          )
        );
      expect(await releaseRetriedAttempt(marked.id)).toMatchObject({
        activePaymentAttemptId: null,
        paymentState: "failed",
      });
      const admitMock = (retriedAttempt: typeof marked) =>
        Effect.runPromise(
          Effect.result(
            repository.createPendingProviderAttempt({
              ...payment,
              provider: "mock",
              providerOrderId: `mock-${uniqueId()}`,
              retriedAttempt,
            })
          )
        );
      const contenders = await Promise.all([
        admitMock(marked),
        admitMock(marked),
      ]);
      expect(
        contenders.filter((result) => result._tag === "Success")
      ).toHaveLength(1);
      expect(
        contenders.filter((result) => result._tag === "Failure")
      ).toHaveLength(1);
      const successor = requireValue(
        contenders.find((result) => result._tag === "Success"),
        "successful successor admission"
      );
      await Effect.runPromise(
        repository.markTerminal({
          id: successor.success.id,
          orderId,
          state: "failed",
          failureCode: "mock_declined",
        })
      );
      expect(await releaseRetriedAttempt(successor.success.id)).toMatchObject({
        activePaymentAttemptId: null,
      });
      expect(await admitMock(marked)).toMatchObject({
        _tag: "Failure",
        failure: { _tag: "PaymentLifecycleStateError" },
      });

      const attempts = await Effect.runPromise(
        testDatabase.db
          .select()
          .from(paymentAttempts)
          .where(eq(paymentAttempts.orderId, orderId))
      );
      expect(attempts).toHaveLength(2);
      expect(attempts).toEqual(
        expect.arrayContaining([
          expect.objectContaining({ provider: "nexi", state: "failed" }),
          expect.objectContaining({ provider: "mock", state: "failed" }),
        ])
      );
    });

    test("admits no new payment for an order whose earlier attempt settled late, and still admits one without", async () => {
      const repository = await makeRepository();
      const dotyposCustomerId = paymentLifecycleCustomerId();
      const recovering = await createHeldReservation(dotyposCustomerId);
      const ordinary = await createHeldReservation(dotyposCustomerId);
      const earlierAttemptId = paymentAttemptIdSchema.make(
        `attempt-${uniqueId()}`
      );
      await Effect.runPromise(
        testDatabase.db.insert(paymentAttempts).values({
          id: earlierAttemptId,
          orderId: standaloneReservationOrderId(recovering.id),
          workspaceReservationId: recovering.id,
          provider: "nexi",
          providerOrderId: NexiOrderIdSchema.make(`order-${uniqueId()}`),
          state: "expired",
          failureCode: "provider_order_abandoned",
          amountValue: 29_000,
          amountExponent: 2,
          currency: "CZK",
        })
      );
      await Effect.runPromise(
        testDatabase.db.insert(latePaymentRecoveries).values({
          paymentAttemptId: earlierAttemptId,
          workspaceReservationId: recovering.id,
          state: "pending",
          originalDotyposReservationId: DotyposReservationIdSchema.make(
            `dotypos-original-${uniqueId()}`
          ),
          verifiedPaidAt: Temporal.Now.instant(),
        })
      );

      const refused = await Effect.runPromise(
        Effect.result(
          admit(
            repository,
            recovering,
            makeOrdinaryAdmission(recovering, dotyposCustomerId)
          )
        )
      );
      const admitted = await Effect.runPromise(
        admit(
          repository,
          ordinary,
          makeOrdinaryAdmission(ordinary, dotyposCustomerId)
        )
      );

      expect(refused._tag).toBe("Failure");
      expect(admitted.state).toBe("created");
      const [unchanged] = await Effect.runPromise(
        testDatabase.db
          .select({
            activePaymentAttemptId:
              workspaceReservations.activePaymentAttemptId,
            paymentState: workspaceReservations.paymentState,
          })
          .from(workspaceReservations)
          .where(eq(workspaceReservations.id, recovering.id))
      );
      expect(unchanged).toEqual({
        activePaymentAttemptId: null,
        paymentState: recovering.paymentState,
      });
    });
  }
);

describe.skipIf(!testDatabase)(
  "PaymentLifecycleRepository first-use admission on disposable Postgres",
  () => {
    if (!testDatabase) return;
    test("serializes an ordinary first attempt and a referral attempt in either order", async () => {
      const repository = await makeRepository();

      for (const order of ["ordinary-first", "referral-first"] as const) {
        const fixture = await createInvitedCustomer();
        try {
          const ordinaryReservation = await createHeldReservation(
            fixture.invitedDotyposCustomerId
          );
          const referralReservation = await createHeldReservation(
            fixture.invitedDotyposCustomerId
          );
          const ordinary = makeOrdinaryAdmission(
            ordinaryReservation,
            fixture.invitedDotyposCustomerId
          );
          const referral = makeReferralAdmission({
            reservation: referralReservation,
            invitedDotyposCustomerId: fixture.invitedDotyposCustomerId,
            referrerDotyposCustomerId: fixture.referrerDotyposCustomerId,
            promotionCodeId: fixture.promotionCodeId,
          });
          const first = await Effect.runPromise(
            order === "ordinary-first"
              ? admit(repository, ordinaryReservation, ordinary)
              : admit(repository, referralReservation, referral)
          );
          expect(first.state).toBe("created");

          const second = await Effect.runPromise(
            Effect.result(
              order === "ordinary-first"
                ? admit(repository, referralReservation, referral)
                : admit(repository, ordinaryReservation, ordinary)
            )
          );
          expect(second._tag).toBe("Failure");
        } finally {
          await fixture.cleanup();
        }
      }
    });

    test("admits exactly one competing first-use payment under concurrent calls", async () => {
      const repository = await makeRepository();
      const fixture = await createInvitedCustomer();
      try {
        const ordinaryReservation = await createHeldReservation(
          fixture.invitedDotyposCustomerId
        );
        const referralReservation = await createHeldReservation(
          fixture.invitedDotyposCustomerId
        );
        const ordinary = makeOrdinaryAdmission(
          ordinaryReservation,
          fixture.invitedDotyposCustomerId
        );
        const referral = makeReferralAdmission({
          reservation: referralReservation,
          invitedDotyposCustomerId: fixture.invitedDotyposCustomerId,
          referrerDotyposCustomerId: fixture.referrerDotyposCustomerId,
          promotionCodeId: fixture.promotionCodeId,
        });
        const outcomes = await Promise.all([
          Effect.runPromise(
            Effect.result(admit(repository, ordinaryReservation, ordinary))
          ),
          Effect.runPromise(
            Effect.result(admit(repository, referralReservation, referral))
          ),
        ]);

        expect(outcomes.filter(({ _tag }) => _tag === "Success")).toHaveLength(
          1
        );
        expect(outcomes.filter(({ _tag }) => _tag === "Failure")).toHaveLength(
          1
        );
      } finally {
        await fixture.cleanup();
      }
    });

    test("admits a one-minor-unit first booking without an invitation claim, then excludes later invitation pricing", async () => {
      const repository = await makeRepository();
      const referrals = await makeReferralService();
      const fixture = await createInvitedCustomer();
      try {
        const reservation = await createHeldReservation(
          fixture.invitedDotyposCustomerId
        );
        const baseline = Effect.runSync(
          buildCoworkReservationQuote({
            kind: "cowork",
            entryTier: "basic",
            coffee: false,
          })
        );
        const nearFreeCandidate: DiscountCandidate = {
          discount: {
            id: deriveOpaqueDiscountId({
              providerNamespace: "synthetic-customer-credit",
              providerReference: uniqueId(),
            }),
            label: "Synthetic customer credit",
            adjustment: {
              kind: "fixed",
              amount: {
                ...baseline.payment.expectedPrice,
                value: baseline.payment.expectedPrice.value - 1,
              },
            },
          },
          provenance: {
            providerNamespace: "synthetic-customer-credit",
            providerReference: "tiny-first-booking",
          },
        };
        const tiny = makeReferralAdmission({
          reservation,
          invitedDotyposCustomerId: fixture.invitedDotyposCustomerId,
          referrerDotyposCustomerId: fixture.referrerDotyposCustomerId,
          promotionCodeId: fixture.promotionCodeId,
          ordinaryCandidates: [nearFreeCandidate],
        });

        expect(tiny.admission.amount.value).toBe(1);
        const attempt = await Effect.runPromise(
          admit(repository, reservation, tiny)
        );
        const claims = await testDatabase.pool.query(
          "select id from referral_invitation_claims where payment_attempt_id = $1",
          [attempt.id]
        );
        expect(claims.rows).toHaveLength(0);

        const paid = await Effect.runPromise(
          repository.markPaid({
            id: attempt.id,
            orderId: standaloneReservationOrderId(reservation.id),
            paidAt: Temporal.Now.instant(),
          })
        );
        expect(paid.changed).toBe(true);
        const laterInvitation = await Effect.runPromise(
          referrals.resolveInvitationCandidate({
            dotyposCustomerId: fixture.invitedDotyposCustomerId,
            locale: "en-US",
          })
        );
        expect(laterInvitation).toBeUndefined();
      } finally {
        await fixture.cleanup();
      }
    });

    test("preserves ordinary concurrent payments for uninvited and already-paid customers", async () => {
      const repository = await makeRepository();
      for (const alreadyPaid of [false, true]) {
        const fixture = await createInvitedCustomer(alreadyPaid);
        try {
          if (alreadyPaid) {
            await Effect.runPromise(
              workspaceFixtures(testDatabase.db).reservation({
                stage: { reservation: "confirmed", payment: "paid" },
                customer: fixture.invitedDotyposCustomerId,
              })
            );
          }
          const reservations = await Promise.all([
            createHeldReservation(fixture.invitedDotyposCustomerId),
            createHeldReservation(fixture.invitedDotyposCustomerId),
          ]);
          const outcomes = await Promise.all(
            reservations.map((reservation) =>
              Effect.runPromise(
                Effect.result(
                  admit(
                    repository,
                    reservation,
                    makeOrdinaryAdmission(
                      reservation,
                      fixture.invitedDotyposCustomerId
                    )
                  )
                )
              )
            )
          );

          expect(
            outcomes.filter(({ _tag }) => _tag === "Success")
          ).toHaveLength(2);
        } finally {
          await fixture.cleanup();
        }
      }
    });

    test("reserves the invitation independently alongside an ordinary code or voucher", async () => {
      const repository = await makeRepository();
      for (const kind of ["discount-code", "voucher"] as const) {
        const fixture = await createInvitedCustomer();
        const promotion = await (kind === "discount-code"
          ? createOrdinaryDiscountCode(fixture.invitedDotyposCustomerId)
          : createVoucher(fixture.invitedDotyposCustomerId));
        try {
          const reservation = await createHeldReservation(
            fixture.invitedDotyposCustomerId
          );
          const referral = makeReferralAdmission({
            reservation,
            invitedDotyposCustomerId: fixture.invitedDotyposCustomerId,
            referrerDotyposCustomerId: fixture.referrerDotyposCustomerId,
            promotionCodeId: fixture.promotionCodeId,
            ordinaryCandidates: [promotion.candidate],
          });
          const attempt = await Effect.runPromise(
            admit(repository, reservation, referral)
          );
          const invitation = await testDatabase.pool.query(
            "select state from referral_invitation_claims where payment_attempt_id = $1",
            [attempt.id]
          );
          const ordinary = await testDatabase.pool.query(
            kind === "discount-code"
              ? "select state from discount_code_redemptions where payment_attempt_id = $1"
              : "select state from voucher_redemptions where payment_attempt_id = $1",
            [attempt.id]
          );

          expect(invitation.rows).toEqual([{ state: "reserved" }]);
          expect(ordinary.rows).toEqual([{ state: "reserved" }]);
        } finally {
          await fixture.cleanup();
          await promotion.cleanup();
        }
      }
    });

    test("redeems voucher and invitation together on a zero-payable internal payment", async () => {
      const repository = await makeRepository();
      const fixture = await createInvitedCustomer();
      let voucher: Awaited<ReturnType<typeof createVoucher>> | undefined;
      try {
        const reservation = await createHeldReservation(
          fixture.invitedDotyposCustomerId
        );
        const referralOnly = makeReferralAdmission({
          reservation,
          invitedDotyposCustomerId: fixture.invitedDotyposCustomerId,
          referrerDotyposCustomerId: fixture.referrerDotyposCustomerId,
          promotionCodeId: fixture.promotionCodeId,
        });
        voucher = await createVoucher(
          fixture.invitedDotyposCustomerId,
          referralOnly.admission.amount.value
        );
        const fullyCovered = makeReferralAdmission({
          reservation,
          invitedDotyposCustomerId: fixture.invitedDotyposCustomerId,
          referrerDotyposCustomerId: fixture.referrerDotyposCustomerId,
          promotionCodeId: fixture.promotionCodeId,
          creditCandidates: [voucher.candidate],
        });

        expect(fullyCovered.admission.amount.value).toBe(0);
        expect(
          getDiscountCommitmentPayload(
            fullyCovered.admission.commitment
          ).applications.map(({ application }) => application.amount.value)
        ).toEqual([5_250, 29_750]);

        const internal = await Effect.runPromise(
          repository.completeInternalPayment({
            orderId: standaloneReservationOrderId(reservation.id),
            amount: fullyCovered.admission.amount,
            commitment: fullyCovered.admission.commitment,
            locale: fullyCovered.locale,
            accountingSnapshot: fullyCovered.snapshot,
          })
        );
        expect(internal.changed).toBe(true);
        expect(internal.attempt.provider).toBe("internal");
        expect(internal.attempt.state).toBe("paid");
        expect(internal.attempt.amount.value).toBe(0);

        const invitationClaims = await testDatabase.pool.query(
          "select state from referral_invitation_claims where payment_attempt_id = $1",
          [internal.attempt.id]
        );
        const voucherClaims = await testDatabase.pool.query(
          "select state from voucher_redemptions where payment_attempt_id = $1",
          [internal.attempt.id]
        );
        expect(invitationClaims.rows).toEqual([{ state: "redeemed" }]);
        expect(voucherClaims.rows).toEqual([{ state: "redeemed" }]);

        const laterReservation = await createHeldReservation(
          fixture.invitedDotyposCustomerId
        );
        const secondInvitation = makeReferralAdmission({
          reservation: laterReservation,
          invitedDotyposCustomerId: fixture.invitedDotyposCustomerId,
          referrerDotyposCustomerId: fixture.referrerDotyposCustomerId,
          promotionCodeId: fixture.promotionCodeId,
        });
        const rejectedReferral = await Effect.runPromise(
          Effect.result(admit(repository, laterReservation, secondInvitation))
        );
        expect(rejectedReferral._tag).toBe("Failure");

        const ordinaryRepeat = await Effect.runPromise(
          admit(
            repository,
            laterReservation,
            makeOrdinaryAdmission(
              laterReservation,
              fixture.invitedDotyposCustomerId
            )
          )
        );
        const paidRepeat = await Effect.runPromise(
          repository.markPaid({
            id: ordinaryRepeat.id,
            orderId: standaloneReservationOrderId(laterReservation.id),
            paidAt: Temporal.Now.instant(),
          })
        );
        expect(paidRepeat.changed).toBe(true);
      } finally {
        await fixture.cleanup();
        await voucher?.cleanup();
      }
    });

    test("releases failed, cancelled, and expired claims so a new attempt can reserve them", async () => {
      const repository = await makeRepository();
      for (const state of ["failed", "cancelled", "expired"] as const) {
        const fixture = await createInvitedCustomer();
        try {
          const oldReservation = await createHeldReservation(
            fixture.invitedDotyposCustomerId
          );
          const oldReferral = makeReferralAdmission({
            reservation: oldReservation,
            invitedDotyposCustomerId: fixture.invitedDotyposCustomerId,
            referrerDotyposCustomerId: fixture.referrerDotyposCustomerId,
            promotionCodeId: fixture.promotionCodeId,
          });
          const oldAttempt = await Effect.runPromise(
            admit(repository, oldReservation, oldReferral)
          );
          await Effect.runPromise(
            repository.markTerminal({
              id: oldAttempt.id,
              orderId: standaloneReservationOrderId(oldReservation.id),
              state,
              failureCode: "synthetic_terminal",
            })
          );
          const released = await testDatabase.pool.query(
            "select state from referral_invitation_claims where payment_attempt_id = $1",
            [oldAttempt.id]
          );
          expect(released.rows).toEqual([{ state: "released" }]);

          const retryReservation = await createHeldReservation(
            fixture.invitedDotyposCustomerId
          );
          const retry = makeReferralAdmission({
            reservation: retryReservation,
            invitedDotyposCustomerId: fixture.invitedDotyposCustomerId,
            referrerDotyposCustomerId: fixture.referrerDotyposCustomerId,
            promotionCodeId: fixture.promotionCodeId,
          });
          const retryAttempt = await Effect.runPromise(
            admit(repository, retryReservation, retry)
          );
          const reserved = await testDatabase.pool.query(
            "select state from referral_invitation_claims where payment_attempt_id = $1",
            [retryAttempt.id]
          );
          expect(reserved.rows).toEqual([{ state: "reserved" }]);
          await Effect.runPromise(
            repository.markTerminal({
              id: retryAttempt.id,
              orderId: standaloneReservationOrderId(retryReservation.id),
              state: "failed",
              failureCode: "synthetic_retry_cleanup",
            })
          );
        } finally {
          await fixture.cleanup();
        }
      }
    });

    test("does not let late recovery re-admit a released claim after a retry has reserved it", async () => {
      const repository = await makeRepository();
      const lateRecoveries = await makeLateRecoveryRepository();
      const fixture = await createInvitedCustomer();
      try {
        const oldReservation = await createHeldReservation(
          fixture.invitedDotyposCustomerId
        );
        const oldReferral = makeReferralAdmission({
          reservation: oldReservation,
          invitedDotyposCustomerId: fixture.invitedDotyposCustomerId,
          referrerDotyposCustomerId: fixture.referrerDotyposCustomerId,
          promotionCodeId: fixture.promotionCodeId,
        });
        const oldAttempt = await Effect.runPromise(
          admit(repository, oldReservation, oldReferral)
        );
        await Effect.runPromise(
          repository.markTerminal({
            id: oldAttempt.id,
            orderId: standaloneReservationOrderId(oldReservation.id),
            state: "failed",
            failureCode: "synthetic_first_failure",
          })
        );

        const retryReservation = await createHeldReservation(
          fixture.invitedDotyposCustomerId
        );
        const retryReferral = makeReferralAdmission({
          reservation: retryReservation,
          invitedDotyposCustomerId: fixture.invitedDotyposCustomerId,
          referrerDotyposCustomerId: fixture.referrerDotyposCustomerId,
          promotionCodeId: fixture.promotionCodeId,
        });
        const retryAttempt = await Effect.runPromise(
          admit(repository, retryReservation, retryReferral)
        );
        await Effect.runPromise(
          lateRecoveries.start({
            paymentAttemptId: oldAttempt.id,
            workspaceReservationId: oldReservation.id,
            webhookEventId: storedWebhookEventIdSchema.make(
              `webhook-${uniqueId()}`
            ),
            verifiedPaidAt: Temporal.Now.instant(),
          })
        );
        await Effect.runPromise(
          lateRecoveries.claim({
            paymentAttemptId: oldAttempt.id,
            staleProcessingBefore: Temporal.Now.instant(),
          })
        );

        const conflict = await Effect.runPromise(
          Effect.result(
            lateRecoveries.completeUsingOriginalReservation({
              paymentAttemptId: oldAttempt.id,
              workspaceReservationId: oldReservation.id,
              reservationState: "confirmed",
              completedAt: Temporal.Now.instant(),
            })
          )
        );
        expect(conflict).toMatchObject({
          _tag: "Failure",
          failure: { _tag: "DiscountClaimError", reason: "claim_conflict" },
        });

        await Effect.runPromise(
          lateRecoveries.requireRefund({
            paymentAttemptId: oldAttempt.id,
            workspaceReservationId: oldReservation.id,
            failureCode: "late_payment_discount_unavailable",
            completedAt: Temporal.Now.instant(),
          })
        );
        const refund = await testDatabase.pool.query(
          "select refund_state from payment_attempts where id = $1",
          [oldAttempt.id]
        );
        expect(refund.rows).toEqual([{ refund_state: "required" }]);

        await Effect.runPromise(
          repository.markTerminal({
            id: retryAttempt.id,
            orderId: standaloneReservationOrderId(retryReservation.id),
            state: "failed",
            failureCode: "synthetic_retry_cleanup",
          })
        );
      } finally {
        await fixture.cleanup();
      }
    });

    test("late recovery cannot pass a reserved invitation, then can recover after it is locally paid", async () => {
      const repository = await makeRepository();
      const lateRecoveries = await makeLateRecoveryRepository();
      const fixture = await createInvitedCustomer(false);
      try {
        const oldReservation = await createHeldReservation(
          fixture.invitedDotyposCustomerId
        );
        const oldOrdinary = makeOrdinaryAdmission(
          oldReservation,
          fixture.invitedDotyposCustomerId
        );
        const oldAttempt = await Effect.runPromise(
          admit(repository, oldReservation, oldOrdinary)
        );
        await Effect.runPromise(
          repository.markTerminal({
            id: oldAttempt.id,
            orderId: standaloneReservationOrderId(oldReservation.id),
            state: "failed",
            failureCode: "synthetic_provider_failure",
          })
        );

        await fixture.acceptAttribution();
        const referralReservation = await createHeldReservation(
          fixture.invitedDotyposCustomerId
        );
        const referral = makeReferralAdmission({
          reservation: referralReservation,
          invitedDotyposCustomerId: fixture.invitedDotyposCustomerId,
          referrerDotyposCustomerId: fixture.referrerDotyposCustomerId,
          promotionCodeId: fixture.promotionCodeId,
        });
        const referralAttempt = await Effect.runPromise(
          admit(repository, referralReservation, referral)
        );

        await Effect.runPromise(
          lateRecoveries.start({
            paymentAttemptId: oldAttempt.id,
            workspaceReservationId: oldReservation.id,
            webhookEventId: storedWebhookEventIdSchema.make(
              `webhook-${uniqueId()}`
            ),
            verifiedPaidAt: Temporal.Now.instant(),
          })
        );
        const processing = await Effect.runPromise(
          lateRecoveries.claim({
            paymentAttemptId: oldAttempt.id,
            staleProcessingBefore: Temporal.Now.instant(),
          })
        );
        expect(processing?.state).toBe("processing");

        const recoveryInput = {
          paymentAttemptId: oldAttempt.id,
          workspaceReservationId: oldReservation.id,
          reservationState: "confirmed" as const,
          completedAt: Temporal.Now.instant(),
        };
        const blockedRecovery = await Effect.runPromise(
          Effect.result(
            lateRecoveries.completeUsingOriginalReservation(recoveryInput)
          )
        );
        expect(blockedRecovery).toMatchObject({
          _tag: "Failure",
          failure: { _tag: "DiscountClaimError", reason: "claim_conflict" },
        });
        expect(
          (
            await Effect.runPromise(
              lateRecoveries.findByPaymentAttemptId(oldAttempt.id)
            )
          )?.state
        ).toBe("processing");

        await Effect.runPromise(
          repository.markPaid({
            id: referralAttempt.id,
            orderId: standaloneReservationOrderId(referralReservation.id),
            paidAt: Temporal.Now.instant(),
          })
        );
        await Effect.runPromise(
          lateRecoveries.completeUsingOriginalReservation(recoveryInput)
        );

        expect(
          (
            await Effect.runPromise(
              lateRecoveries.findByPaymentAttemptId(oldAttempt.id)
            )
          )?.state
        ).toBe("recovered");
      } finally {
        await fixture.cleanup();
      }
    });
  }
);

const createReferralCode = async (
  referrerDotyposCustomerId: DotyposCustomerId = paymentLifecycleCustomerId()
) => {
  const [promotion] = await Effect.runPromise(
    requireDatabase()
      .db.insert(promotionCodes)
      .values({
        kind: "referral",
        code: canonicalPromotionCodeSchema.make(
          `RFL${uniqueId().replaceAll("-", "").slice(0, 12).toUpperCase()}`
        ),
        enabled: true,
      })
      .returning({ id: promotionCodes.id })
  );
  assert(promotion, "Expected inserted promotion row");
  await Effect.runPromise(
    requireDatabase().db.insert(referralCodes).values({
      promotionCodeId: promotion.id,
      referrerDotyposCustomerId,
    })
  );
  return {
    referrerDotyposCustomerId,
    promotionCodeId: promotion.id,
    attribute: (invitedDotyposCustomerId: DotyposCustomerId) =>
      Effect.runPromise(
        requireDatabase().db.insert(referralAttributions).values({
          invitedDotyposCustomerId,
          referrerDotyposCustomerId,
          promotionCodeId: promotion.id,
        })
      ),
    cleanup: async () => {
      await requireDatabase().pool.query(
        "delete from referral_attributions where promotion_code_id = $1",
        [promotion.id]
      );
      await requireDatabase().pool.query(
        "delete from referral_codes where promotion_code_id = $1",
        [promotion.id]
      );
      await requireDatabase().pool.query(
        "delete from promotion_codes where id = $1",
        [promotion.id]
      );
    },
  };
};

const readAttributions = async (invitedDotyposCustomerId: DotyposCustomerId) =>
  (
    await requireDatabase().pool.query(
      "select referrer_dotypos_customer_id as referrer, promotion_code_id as code from referral_attributions where invited_dotypos_customer_id = $1",
      [invitedDotyposCustomerId]
    )
  ).rows;

const readClaim = async (paymentAttemptId: string) =>
  (
    await requireDatabase().pool.query(
      "select state, referrer_dotypos_customer_id as referrer, promotion_code_id as code from referral_invitation_claims where payment_attempt_id = $1",
      [paymentAttemptId]
    )
  ).rows;

const admitCheckoutReferral = async (
  repository: IPaymentLifecycleRepository,
  fixture: {
    readonly invitedDotyposCustomerId: DotyposCustomerId;
    readonly referrerDotyposCustomerId: DotyposCustomerId;
    readonly promotionCodeId: string;
  },
  reservation?: Reservation
) => {
  const held =
    reservation ??
    (await createHeldReservation(fixture.invitedDotyposCustomerId));
  const attempt = await Effect.runPromise(
    admit(
      repository,
      held,
      makeReferralAdmission({ reservation: held, ...fixture })
    )
  );
  return { reservation: held, attempt };
};

describe.skipIf(!testDatabase)(
  "Checkout referral attribution at payment on disposable Postgres",
  () => {
    if (!testDatabase) return;
    test("reserves a checkout referral without attribution and records the attribution when paid", async () => {
      const repository = await makeRepository();
      const fixture = await createInvitedCustomer(false);
      try {
        const { reservation, attempt } = await admitCheckoutReferral(
          repository,
          fixture
        );
        expect(await readClaim(attempt.id)).toEqual([
          {
            state: "reserved",
            referrer: fixture.referrerDotyposCustomerId,
            code: fixture.promotionCodeId,
          },
        ]);
        expect(
          await readAttributions(fixture.invitedDotyposCustomerId)
        ).toEqual([]);

        const paid = await Effect.runPromise(
          repository.markPaid({
            id: attempt.id,
            orderId: standaloneReservationOrderId(reservation.id),
            paidAt: Temporal.Now.instant(),
          })
        );

        expect(paid.changed).toBe(true);
        const mirror = await readReservationOrderMirror(
          testDatabase.pool,
          reservation.id
        );
        expect(mirror.order).toEqual(mirror.expected);
        expect(mirror.order).toMatchObject({
          payment_state: "paid",
          active_payment_attempt_id: attempt.id,
        });
        expect(mirror.attemptOrderIds).toEqual([reservation.id]);
        expect((await readClaim(attempt.id))[0]?.state).toBe("redeemed");
        expect(
          await readAttributions(fixture.invitedDotyposCustomerId)
        ).toEqual([
          {
            referrer: fixture.referrerDotyposCustomerId,
            code: fixture.promotionCodeId,
          },
        ]);
      } finally {
        await fixture.cleanup();
      }
    });

    test("persists a paid guest referral after a Calendar sale as one invitation application counted in savings", async () => {
      const repository = await makeRepository();
      const fixture = await createInvitedCustomer(false);
      const inviteeAccountId = customerAccountIdSchema.make(
        `referral-guest-savings-${uniqueId()}`
      );
      const occurrenceReference = `guest-referral-sale-${uniqueId()}`;
      const calendarSale: DiscountCandidate = {
        discount: {
          id: deriveOpaqueDiscountId({
            providerNamespace: "google-calendar-sales",
            providerReference: occurrenceReference,
          }),
          label: "Calendar sale",
          staffLabel: "Kalendářová akce",
          adjustment: { kind: "percentage", basisPoints: 2_000 },
        },
        provenance: {
          providerNamespace: "google-calendar-sales",
          providerReference: occurrenceReference,
          details: {
            calendarId: "synthetic-sales-calendar",
            eventReference: occurrenceReference,
            occurrenceDate: "2099-01-01",
            storedDiscountId: storedDiscountIdSchema.make(uniqueId()),
          },
        },
      };
      try {
        // A guest booking: no attribution and no linked account before payment.
        const reservation = await createHeldReservation(
          fixture.invitedDotyposCustomerId
        );
        const referralAdmission = makeReferralAdmission({
          reservation,
          ...fixture,
          ordinaryCandidates: [calendarSale],
        });
        const attempt = await Effect.runPromise(
          admit(repository, reservation, referralAdmission)
        );
        await Effect.runPromise(
          repository.markPaid({
            id: attempt.id,
            orderId: standaloneReservationOrderId(reservation.id),
            paidAt: Temporal.Now.instant(),
          })
        );

        const applications = await Effect.runPromise(
          testDatabase.db
            .select({
              id: discountApplications.id,
              sequence: discountApplications.sequence,
              publicDiscountId: discountApplications.publicDiscountId,
              label: discountApplications.label,
              staffLabel: discountApplications.staffLabel,
              subtotalBefore: discountApplications.subtotalBeforeValue,
              applied: discountApplications.appliedAmountValue,
            })
            .from(discountApplications)
            .where(eq(discountApplications.paymentAttemptId, attempt.id))
            .orderBy(discountApplications.sequence)
        );
        const invitationId = getReferralBenefitIds(
          fixture.invitedDotyposCustomerId
        ).invitation;
        const [sale, invitation] = applications;
        expect(
          applications.filter(
            ({ publicDiscountId }) => publicDiscountId === invitationId
          )
        ).toHaveLength(1);
        expect(applications).toHaveLength(2);
        expect(sale).toMatchObject({
          sequence: 0,
          publicDiscountId: calendarSale.discount.id,
          subtotalBefore: 35_000,
          applied: 7_000,
        });
        // The invitation takes 15% of what the sale leaves.
        expect(invitation).toMatchObject({
          sequence: 1,
          publicDiscountId: invitationId,
          subtotalBefore: 28_000,
          applied: 4_200,
        });
        // Each row keeps the guest label; the staff label is stored only
        // when the accepted application carries one.
        expect(sale).toMatchObject({
          label: calendarSale.discount.label,
          staffLabel: calendarSale.discount.staffLabel,
        });
        expect(invitation?.label).toEqual(expect.any(String));
        expect(invitation?.staffLabel).toBeNull();
        expect(attempt.amount.value).toBe(23_800);
        const [claim] = (
          await testDatabase.pool.query(
            "select state, application_id from referral_invitation_claims where payment_attempt_id = $1",
            [attempt.id]
          )
        ).rows;
        expect(claim).toEqual({
          state: "redeemed",
          application_id: requireValue(invitation, "invitation application").id,
        });
        expect(
          await readAttributions(fixture.invitedDotyposCustomerId)
        ).toEqual([
          {
            referrer: fixture.referrerDotyposCustomerId,
            code: fixture.promotionCodeId,
          },
        ]);

        // Once the guest signs in, the Referrals screen counts the invitation.
        await Effect.runPromise(
          workspaceFixtures(testDatabase.db).account("referral-guest", {
            id: inviteeAccountId,
            verified: false,
            linkedCustomer: fixture.invitedDotyposCustomerId,
          })
        );
        const identity = {
          accountId: inviteeAccountId,
          dotyposCustomerId: fixture.invitedDotyposCustomerId,
        };
        const referrals = await makeReferralService({ identity });
        const summary = await Effect.runPromise(
          referrals.getAccountSummary({
            customerAccountId: inviteeAccountId,
            dotyposCustomerId: fixture.invitedDotyposCustomerId,
          })
        );
        expect(summary.savings).toEqual([
          { value: 4_200, exponent: 2, currency: "CZK" },
        ]);
      } finally {
        await fixture.cleanup();
        const issued = await testDatabase.pool.query<{
          readonly id: string;
        }>(
          "delete from referral_codes where referrer_dotypos_customer_id = $1 returning promotion_code_id as id",
          [fixture.invitedDotyposCustomerId]
        );
        await testDatabase.pool.query(
          "delete from promotion_codes where id = any($1)",
          [issued.rows.map(({ id }) => id)]
        );
        await testDatabase.pool.query('delete from auth."user" where id = $1', [
          inviteeAccountId,
        ]);
        await testDatabase.pool.query(
          "delete from customer_accounts where id = $1",
          [inviteeAccountId]
        );
      }
    });

    test("releases a checkout referral on failed, cancelled, or expired payment and leaves no attribution", async () => {
      const repository = await makeRepository();
      for (const state of ["failed", "cancelled", "expired"] as const) {
        const fixture = await createInvitedCustomer(false);
        try {
          const { reservation, attempt } = await admitCheckoutReferral(
            repository,
            fixture
          );
          await Effect.runPromise(
            repository.markTerminal({
              id: attempt.id,
              orderId: standaloneReservationOrderId(reservation.id),
              state,
              failureCode: "synthetic_terminal",
            })
          );

          const mirror = await readReservationOrderMirror(
            testDatabase.pool,
            reservation.id
          );
          expect(mirror.order).toEqual(mirror.expected);
          expect(mirror.order?.payment_state).toBe(state);
          expect(mirror.attemptOrderIds).toEqual([reservation.id]);
          expect((await readClaim(attempt.id))[0]?.state).toBe("released");
          expect(
            await readAttributions(fixture.invitedDotyposCustomerId)
          ).toEqual([]);
        } finally {
          await fixture.cleanup();
        }
      }
    });

    for (const path of ["card", "public"] as const) {
      test(`rejects a cycle committed while ${path} invitation admission waits for the graph`, async () => {
        const repository = await makeRepository();
        const fixture = await createInvitedCustomer(false);
        const reverse = await createReferralCode(
          fixture.invitedDotyposCustomerId
        );
        const holder = await testDatabase.pool.connect();
        try {
          const reservation = await createHeldReservation(
            fixture.invitedDotyposCustomerId
          );
          const quote = makeReferralAdmission({ reservation, ...fixture });
          await holder.query("begin");
          await holder.query(
            "select pg_advisory_xact_lock(hashtext('referral-attribution'), hashtext('graph'))"
          );
          const pending = Effect.runPromise(
            Effect.result(
              admit(
                repository,
                reservation,
                quote,
                path === "public"
                  ? { accountKey: "synthetic-nexi-account" }
                  : undefined
              )
            )
          );
          await waitForAdvisoryLockWaiter(testDatabase.pool, [
            "referral-attribution",
            "graph",
          ]);
          const booking = await testDatabase.pool.query<{ locked: boolean }>(
            "select pg_try_advisory_xact_lock(hashtext('referral-first-booking'), hashtext($1)) as locked",
            [fixture.invitedDotyposCustomerId]
          );
          expect(booking.rows[0]?.locked).toBe(true);
          await holder.query(
            "insert into referral_attributions (invited_dotypos_customer_id, referrer_dotypos_customer_id, promotion_code_id) values ($1, $2, $3)",
            [
              fixture.referrerDotyposCustomerId,
              fixture.invitedDotyposCustomerId,
              reverse.promotionCodeId,
            ]
          );
          await holder.query("commit");
          expect(await pending).toMatchObject({
            _tag: "Failure",
            failure: { _tag: "DiscountClaimError", reason: "claim_conflict" },
          });
          const mirror = await readReservationOrderMirror(
            testDatabase.pool,
            reservation.id
          );
          expect(mirror.attemptOrderIds).toEqual([]);
        } finally {
          await holder.query("rollback");
          holder.release();
          await reverse.cleanup();
          await fixture.cleanup();
        }
      });
    }

    test("refuses admission when the customer was attributed to a different referrer since pricing", async () => {
      const repository = await makeRepository();
      const fixture = await createInvitedCustomer(false);
      const other = await createReferralCode();
      try {
        await other.attribute(fixture.invitedDotyposCustomerId);
        const reservation = await createHeldReservation(
          fixture.invitedDotyposCustomerId
        );

        const admission = await Effect.runPromise(
          Effect.result(
            admit(
              repository,
              reservation,
              makeReferralAdmission({ reservation, ...fixture })
            )
          )
        );

        expect(admission).toMatchObject({
          _tag: "Failure",
          failure: { _tag: "DiscountClaimError", reason: "claim_conflict" },
        });
      } finally {
        await fixture.cleanup();
        await other.cleanup();
      }
    });

    test("admits exactly one of two concurrent checkout referrals with different codes and attributes its referrer", async () => {
      const repository = await makeRepository();
      const fixture = await createInvitedCustomer(false);
      const other = await createReferralCode();
      try {
        const contenders = [fixture, { ...fixture, ...other }] as const;
        const reservations = await Promise.all(
          contenders.map(() =>
            createHeldReservation(fixture.invitedDotyposCustomerId)
          )
        );
        const outcomes = await Promise.all(
          contenders.map((contender, index) => {
            const reservation = requireValue(
              reservations[index],
              "contender reservation"
            );
            return Effect.runPromise(
              Effect.result(
                admit(
                  repository,
                  reservation,
                  makeReferralAdmission({
                    reservation,
                    invitedDotyposCustomerId: fixture.invitedDotyposCustomerId,
                    referrerDotyposCustomerId:
                      contender.referrerDotyposCustomerId,
                    promotionCodeId: contender.promotionCodeId,
                  })
                )
              )
            );
          })
        );

        const winner = outcomes.findIndex(({ _tag }) => _tag === "Success");
        expect(outcomes.filter(({ _tag }) => _tag === "Success")).toHaveLength(
          1
        );
        expect(outcomes[1 - winner]).toMatchObject({
          _tag: "Failure",
          failure: { _tag: "DiscountClaimError", reason: "claim_conflict" },
        });

        const admitted = requireValue(outcomes[winner], "winning admission");
        if (admitted._tag !== "Success") throw new Error("No admission won");
        const winnerReservation = requireValue(
          reservations[winner],
          "winning reservation"
        );
        const winnerContender = requireValue(
          contenders[winner],
          "winning contender"
        );
        await Effect.runPromise(
          repository.markPaid({
            id: admitted.success.id,
            orderId: standaloneReservationOrderId(winnerReservation.id),
            paidAt: Temporal.Now.instant(),
          })
        );
        expect(
          await readAttributions(fixture.invitedDotyposCustomerId)
        ).toEqual([
          {
            referrer: winnerContender.referrerDotyposCustomerId,
            code: winnerContender.promotionCodeId,
          },
        ]);
      } finally {
        await fixture.cleanup();
        await other.cleanup();
      }
    });

    test("blocks an ordinary first payment while a checkout referral holds the invitation", async () => {
      const repository = await makeRepository();
      const fixture = await createInvitedCustomer(false);
      try {
        await admitCheckoutReferral(repository, fixture);
        const ordinaryReservation = await createHeldReservation(
          fixture.invitedDotyposCustomerId
        );

        const ordinary = await Effect.runPromise(
          Effect.result(
            admit(
              repository,
              ordinaryReservation,
              makeOrdinaryAdmission(
                ordinaryReservation,
                fixture.invitedDotyposCustomerId
              )
            )
          )
        );

        expect(ordinary).toMatchObject({
          _tag: "Failure",
          failure: { _tag: "PaymentLifecycleStateError" },
        });
      } finally {
        await fixture.cleanup();
      }
    });

    test("late recovery to paid records the checkout referral's attribution", async () => {
      const repository = await makeRepository();
      const lateRecoveries = await makeLateRecoveryRepository();
      const fixture = await createInvitedCustomer(false);
      try {
        const { reservation, attempt } = await admitCheckoutReferral(
          repository,
          fixture
        );
        await Effect.runPromise(
          repository.markTerminal({
            id: attempt.id,
            orderId: standaloneReservationOrderId(reservation.id),
            state: "failed",
            failureCode: "synthetic_provider_failure",
          })
        );
        await Effect.runPromise(
          lateRecoveries.start({
            paymentAttemptId: attempt.id,
            workspaceReservationId: reservation.id,
            webhookEventId: storedWebhookEventIdSchema.make(
              `webhook-${uniqueId()}`
            ),
            verifiedPaidAt: Temporal.Now.instant(),
          })
        );
        await Effect.runPromise(
          lateRecoveries.claim({
            paymentAttemptId: attempt.id,
            staleProcessingBefore: Temporal.Now.instant(),
          })
        );

        await Effect.runPromise(
          lateRecoveries.completeUsingOriginalReservation({
            paymentAttemptId: attempt.id,
            workspaceReservationId: reservation.id,
            reservationState: "confirmed",
            completedAt: Temporal.Now.instant(),
          })
        );

        expect((await readClaim(attempt.id))[0]?.state).toBe("redeemed");
        expect(
          await readAttributions(fixture.invitedDotyposCustomerId)
        ).toEqual([
          {
            referrer: fixture.referrerDotyposCustomerId,
            code: fixture.promotionCodeId,
          },
        ]);
      } finally {
        await fixture.cleanup();
      }
    });

    test("completes payment and keeps the graph when a different referrer or a cycle appeared after admission", async () => {
      const repository = await makeRepository();
      for (const conflict of ["different-referrer", "cycle"] as const) {
        const fixture = await createInvitedCustomer(false);
        const other = await createReferralCode(
          conflict === "cycle" ? fixture.invitedDotyposCustomerId : undefined
        );
        try {
          const { reservation, attempt } = await admitCheckoutReferral(
            repository,
            fixture
          );
          // Synthetic graph change between admission and payment.
          await other.attribute(
            conflict === "cycle"
              ? fixture.referrerDotyposCustomerId
              : fixture.invitedDotyposCustomerId
          );

          const paid = await Effect.runPromise(
            repository.markPaid({
              id: attempt.id,
              orderId: standaloneReservationOrderId(reservation.id),
              paidAt: Temporal.Now.instant(),
            })
          );

          expect(paid.changed).toBe(true);
          expect((await readClaim(attempt.id))[0]?.state).toBe("redeemed");
          expect(
            await readAttributions(fixture.invitedDotyposCustomerId)
          ).toEqual(
            conflict === "cycle"
              ? []
              : [
                  {
                    referrer: other.referrerDotyposCustomerId,
                    code: other.promotionCodeId,
                  },
                ]
          );
        } finally {
          await fixture.cleanup();
          await other.cleanup();
        }
      }
    });

    test("records the attribution on a zero-payable internal payment", async () => {
      const repository = await makeRepository();
      const fixture = await createInvitedCustomer(false);
      let voucher: Awaited<ReturnType<typeof createVoucher>> | undefined;
      try {
        const reservation = await createHeldReservation(
          fixture.invitedDotyposCustomerId
        );
        const referralOnly = makeReferralAdmission({ reservation, ...fixture });
        voucher = await createVoucher(
          fixture.invitedDotyposCustomerId,
          referralOnly.admission.amount.value
        );
        const fullyCovered = makeReferralAdmission({
          reservation,
          ...fixture,
          creditCandidates: [voucher.candidate],
        });

        const internal = await Effect.runPromise(
          repository.completeInternalPayment({
            orderId: standaloneReservationOrderId(reservation.id),
            amount: fullyCovered.admission.amount,
            commitment: fullyCovered.admission.commitment,
            locale: fullyCovered.locale,
            accountingSnapshot: fullyCovered.snapshot,
          })
        );

        expect(internal.attempt.state).toBe("paid");
        const mirror = await readReservationOrderMirror(
          testDatabase.pool,
          reservation.id
        );
        expect(mirror.order).toEqual(mirror.expected);
        expect(mirror.order).toMatchObject({
          payment_state: "paid",
          active_payment_attempt_id: internal.attempt.id,
        });
        expect(mirror.attemptOrderIds).toEqual([reservation.id]);
        expect(
          await readAttributions(fixture.invitedDotyposCustomerId)
        ).toEqual([
          {
            referrer: fixture.referrerDotyposCustomerId,
            code: fixture.promotionCodeId,
          },
        ]);
      } finally {
        await fixture.cleanup();
        await voucher?.cleanup();
      }
    });

    test("takes the referral graph lock before the invitee's first-booking lock when payment records an attribution", async () => {
      const repository = await makeRepository();
      const fixture = await createInvitedCustomer(false);
      const graphHolder = await testDatabase.pool.connect();
      try {
        const { reservation, attempt } = await admitCheckoutReferral(
          repository,
          fixture
        );
        await graphHolder.query("begin");
        await graphHolder.query(
          "select pg_advisory_xact_lock(hashtext('referral-attribution'), hashtext('graph'))"
        );

        let settled = false;
        const payment = Effect.runPromise(
          repository.markPaid({
            id: attempt.id,
            orderId: standaloneReservationOrderId(reservation.id),
            paidAt: Temporal.Now.instant(),
          })
        ).finally(() => {
          settled = true;
        });
        await new Promise((resolve) => setTimeout(resolve, 300));

        // Still waiting on the graph lock, so it cannot hold first-booking.
        const firstBooking = await testDatabase.pool.query<{
          readonly locked: boolean;
        }>(
          "select pg_try_advisory_xact_lock(hashtext('referral-first-booking'), hashtext($1)) as locked",
          [fixture.invitedDotyposCustomerId]
        );
        expect(firstBooking.rows[0]?.locked).toBe(true);
        expect(settled).toBe(false);

        await graphHolder.query("rollback");
        expect((await payment).changed).toBe(true);
        expect(
          await readAttributions(fixture.invitedDotyposCustomerId)
        ).toHaveLength(1);
      } finally {
        graphHolder.release();
        await fixture.cleanup();
      }
    });

    // Checkout completes a signed-in payment inside the account guard, which
    // holds the account lock in a section on another connection; a guest's
    // payment has no account section. The bound applies to both.
    for (const [checkout, inAccountSection] of [
      ["inside the account guard", true],
      ["for a guest, with no account section", false],
    ] as const) {
      test(`fails a zero-payable internal payment ${checkout} cleanly after the bounded graph-lock wait, then lets it retry`, async () => {
        const repository = await makeRepository();
        const fixture = await createInvitedCustomer(false);
        const graphHolder = await testDatabase.pool.connect();
        let voucher: Awaited<ReturnType<typeof createVoucher>> | undefined;
        try {
          const reservation = await createHeldReservation(
            fixture.invitedDotyposCustomerId
          );
          const referralOnly = makeReferralAdmission({
            reservation,
            ...fixture,
          });
          voucher = await createVoucher(
            fixture.invitedDotyposCustomerId,
            referralOnly.admission.amount.value
          );
          const fullyCovered = makeReferralAdmission({
            reservation,
            ...fixture,
            creditCandidates: [voucher.candidate],
          });
          const completeInternalPayment = () => {
            const payment = repository.completeInternalPayment({
              orderId: standaloneReservationOrderId(reservation.id),
              amount: fullyCovered.admission.amount,
              commitment: fullyCovered.admission.commitment,
              locale: fullyCovered.locale,
              accountingSnapshot: fullyCovered.snapshot,
            });
            return inAccountSection ? inAccountGuard(payment) : payment;
          };
          const readPaymentRows = async () => ({
            reservation: (
              await testDatabase.pool.query(
                "select payment_state, active_payment_attempt_id, paid_at from workspace_reservations where id = $1",
                [reservation.id]
              )
            ).rows,
            attempts: (
              await testDatabase.pool.query(
                "select state from payment_attempts where workspace_reservation_id = $1",
                [reservation.id]
              )
            ).rows,
            snapshots: (
              await testDatabase.pool.query(
                "select payment_attempt_id from accounting_document_snapshots where workspace_reservation_id = $1",
                [reservation.id]
              )
            ).rows,
            applications: (
              await testDatabase.pool.query(
                "select public_discount_id from discount_applications where workspace_reservation_id = $1",
                [reservation.id]
              )
            ).rows,
            invitationClaims: (
              await testDatabase.pool.query(
                "select state from referral_invitation_claims where invited_dotypos_customer_id = $1",
                [fixture.invitedDotyposCustomerId]
              )
            ).rows,
            voucherClaims: (
              await testDatabase.pool.query(
                "select state from voucher_redemptions where dotypos_customer_id = $1",
                [fixture.invitedDotyposCustomerId]
              )
            ).rows,
            attributions: await readAttributions(
              fixture.invitedDotyposCustomerId
            ),
          });
          const before = await readPaymentRows();
          expect(before).toEqual({
            reservation: [
              {
                payment_state: "not_started",
                active_payment_attempt_id: null,
                paid_at: null,
              },
            ],
            attempts: [],
            snapshots: [],
            applications: [],
            invitationClaims: [],
            voucherClaims: [],
            attributions: [],
          });

          // A concurrent acceptReferral holds the graph lock past the bound.
          await graphHolder.query("begin");
          await graphHolder.query(
            "select pg_advisory_xact_lock(hashtext('referral-attribution'), hashtext('graph'))"
          );
          const startedAt = performance.now();
          const timedOut = await Effect.runPromise(
            Effect.exit(completeInternalPayment())
          );
          const waitedMillis = performance.now() - startedAt;
          await graphHolder.query("rollback");

          // The graph lock wait gives up at the 5s bound with a lock timeout,
          // well before the pool's 10s query timeouts would cancel it.
          expect(waitedMillis).toBeGreaterThanOrEqual(4_900);
          const failure = Exit.isFailure(timedOut)
            ? Cause.squash(timedOut.cause)
            : undefined;
          expect(failure).toMatchObject({
            _tag: "EffectDrizzleQueryError",
            params: ["referral-attribution", "graph"],
          });
          const queryCause = Predicate.hasProperty(failure, "cause")
            ? failure.cause
            : undefined;
          expect(
            Cause.isCause(queryCause) ? Cause.squash(queryCause) : queryCause
          ).toMatchObject({
            _tag: "SqlError",
            reason: { _tag: "LockTimeoutError" },
          });
          expect(await readPaymentRows()).toEqual(before);

          const retried = await Effect.runPromise(completeInternalPayment());
          expect(retried.changed).toBe(true);
          expect(retried.attempt.state).toBe("paid");
          const after = await readPaymentRows();
          expect(after.reservation[0]?.payment_state).toBe("paid");
          expect(after.attempts).toEqual([{ state: "paid" }]);
          expect(after.invitationClaims).toEqual([{ state: "redeemed" }]);
          expect(after.voucherClaims).toEqual([{ state: "redeemed" }]);
          expect(after.attributions).toEqual([
            {
              referrer: fixture.referrerDotyposCustomerId,
              code: fixture.promotionCodeId,
            },
          ]);
        } finally {
          await graphHolder.query("rollback").catch(() => {});
          graphHolder.release();
          await fixture.cleanup();
          await voucher?.cleanup();
        }
      });
    }

    test("restores the transaction's previous lock_timeout after the bounded graph-lock wait", async () => {
      const repository = await makeRepository();
      const fixture = await createInvitedCustomer(false);
      let voucher: Awaited<ReturnType<typeof createVoucher>> | undefined;
      try {
        const reservation = await createHeldReservation(
          fixture.invitedDotyposCustomerId
        );
        const referralOnly = makeReferralAdmission({ reservation, ...fixture });
        voucher = await createVoucher(
          fixture.invitedDotyposCustomerId,
          referralOnly.admission.amount.value
        );
        const fullyCovered = makeReferralAdmission({
          reservation,
          ...fixture,
          creditCandidates: [voucher.candidate],
        });

        const [transition, lockTimeout] = await Effect.runPromise(
          inAccountGuard(
            Effect.gen(function* () {
              const { db, transaction } = yield* WorkspaceDatabase;
              return yield* transaction(
                Effect.gen(function* () {
                  yield* db.execute(sql`set local lock_timeout = '7s'`);
                  const transition = yield* repository.completeInternalPayment({
                    orderId: standaloneReservationOrderId(reservation.id),
                    amount: fullyCovered.admission.amount,
                    commitment: fullyCovered.admission.commitment,
                    locale: fullyCovered.locale,
                    accountingSnapshot: fullyCovered.snapshot,
                  });
                  const { rows } = yield* db.execute<{
                    readonly lock_timeout: string;
                  }>(
                    sql`select current_setting('lock_timeout') as lock_timeout`
                  );
                  return [transition, rows[0]?.lock_timeout] as const;
                })
              );
            }).pipe(Effect.provide(testDatabase.layer))
          )
        );

        expect(transition.changed).toBe(true);
        expect(transition.attempt.state).toBe("paid");
        expect(lockTimeout).toBe("7s");
        expect(
          await readAttributions(fixture.invitedDotyposCustomerId)
        ).toEqual([
          {
            referrer: fixture.referrerDotyposCustomerId,
            code: fixture.promotionCodeId,
          },
        ]);
      } finally {
        await fixture.cleanup();
        await voucher?.cleanup();
      }
    });
  }
);

describe.skipIf(!testDatabase)(
  "Checkout referral payments after the referral program was withheld",
  () => {
    if (!testDatabase) return;
    const holdGraphLock = async () => {
      const holder = await testDatabase.pool.connect();
      await holder.query("begin");
      await holder.query(
        "select pg_advisory_xact_lock(hashtext('referral-attribution'), hashtext('graph'))"
      );
      return {
        release: async () => {
          await holder.query("rollback").catch(() => {});
          holder.release();
        },
      };
    };

    test.each(withheldReferralFlags)(
      "attributes a referral admitted while released when it is paid with the flag %s, taking the graph lock first",
      async (_flag, flagLayer) => {
        const repository = await makeRepository();
        const fixture = await createInvitedCustomer(false);
        let graphLock: Awaited<ReturnType<typeof holdGraphLock>> | undefined;
        try {
          // Admitted while the program was released.
          const { reservation, attempt } = await admitCheckoutReferral(
            repository,
            fixture
          );
          graphLock = await holdGraphLock();

          const payment = Effect.runPromise(
            repository
              .markPaid({
                id: attempt.id,
                orderId: standaloneReservationOrderId(reservation.id),
                paidAt: Temporal.Now.instant(),
              })
              .pipe(Effect.provide(flagLayer))
          );
          // The admitted referral is honored: payment waits for the graph.
          await waitForAdvisoryLockWaiter(testDatabase.pool, [
            "referral-attribution",
            "graph",
          ]);
          await graphLock.release();
          graphLock = undefined;

          expect((await payment).changed).toBe(true);
          expect((await readClaim(attempt.id))[0]?.state).toBe("redeemed");
          expect(
            await readAttributions(fixture.invitedDotyposCustomerId)
          ).toEqual([
            {
              referrer: fixture.referrerDotyposCustomerId,
              code: fixture.promotionCodeId,
            },
          ]);
        } finally {
          await graphLock?.release();
          await fixture.cleanup();
        }
      }
    );

    test("attributes a zero-payable internal payment admitted with a referral while the flag is off", async () => {
      const repository = await makeRepository();
      const fixture = await createInvitedCustomer(false);
      let voucher: Awaited<ReturnType<typeof createVoucher>> | undefined;
      try {
        const reservation = await createHeldReservation(
          fixture.invitedDotyposCustomerId
        );
        const referralOnly = makeReferralAdmission({ reservation, ...fixture });
        voucher = await createVoucher(
          fixture.invitedDotyposCustomerId,
          referralOnly.admission.amount.value
        );
        const fullyCovered = makeReferralAdmission({
          reservation,
          ...fixture,
          creditCandidates: [voucher.candidate],
        });

        const internal = await Effect.runPromise(
          repository
            .completeInternalPayment({
              orderId: standaloneReservationOrderId(reservation.id),
              amount: fullyCovered.admission.amount,
              commitment: fullyCovered.admission.commitment,
              locale: fullyCovered.locale,
              accountingSnapshot: fullyCovered.snapshot,
            })
            .pipe(Effect.provide(referralFeatureFlag(false)))
        );

        expect(internal.attempt.state).toBe("paid");
        expect((await readClaim(internal.attempt.id))[0]?.state).toBe(
          "redeemed"
        );
        expect(
          await readAttributions(fixture.invitedDotyposCustomerId)
        ).toEqual([
          {
            referrer: fixture.referrerDotyposCustomerId,
            code: fixture.promotionCodeId,
          },
        ]);
      } finally {
        await fixture.cleanup();
        await voucher?.cleanup();
      }
    });

    test("late recovery to paid attributes a referral admitted while released, while the flag is off", async () => {
      const repository = await makeRepository();
      const lateRecoveries = await makeLateRecoveryRepository();
      const fixture = await createInvitedCustomer(false);
      try {
        const { reservation, attempt } = await admitCheckoutReferral(
          repository,
          fixture
        );
        await Effect.runPromise(
          repository.markTerminal({
            id: attempt.id,
            orderId: standaloneReservationOrderId(reservation.id),
            state: "failed",
            failureCode: "synthetic_provider_failure",
          })
        );
        await Effect.runPromise(
          lateRecoveries.start({
            paymentAttemptId: attempt.id,
            workspaceReservationId: reservation.id,
            webhookEventId: storedWebhookEventIdSchema.make(
              `webhook-${uniqueId()}`
            ),
            verifiedPaidAt: Temporal.Now.instant(),
          })
        );
        await Effect.runPromise(
          lateRecoveries.claim({
            paymentAttemptId: attempt.id,
            staleProcessingBefore: Temporal.Now.instant(),
          })
        );

        await Effect.runPromise(
          lateRecoveries
            .completeUsingOriginalReservation({
              paymentAttemptId: attempt.id,
              workspaceReservationId: reservation.id,
              reservationState: "confirmed",
              completedAt: Temporal.Now.instant(),
            })
            .pipe(Effect.provide(referralFeatureFlag(false)))
        );

        expect((await readClaim(attempt.id))[0]?.state).toBe("redeemed");
        expect(
          await readAttributions(fixture.invitedDotyposCustomerId)
        ).toEqual([
          {
            referrer: fixture.referrerDotyposCustomerId,
            code: fixture.promotionCodeId,
          },
        ]);
      } finally {
        await fixture.cleanup();
      }
    });

    test("writes no attribution for a payment without an admitted referral while the flag is off", async () => {
      const repository = await makeRepository();
      const fixture = await createInvitedCustomer(false);
      try {
        const reservation = await createHeldReservation(
          fixture.invitedDotyposCustomerId
        );
        const attempt = await Effect.runPromise(
          admit(
            repository,
            reservation,
            makeOrdinaryAdmission(reservation, fixture.invitedDotyposCustomerId)
          )
        );

        const paid = await Effect.runPromise(
          repository
            .markPaid({
              id: attempt.id,
              orderId: standaloneReservationOrderId(reservation.id),
              paidAt: Temporal.Now.instant(),
            })
            .pipe(Effect.provide(referralFeatureFlag(false)))
        );

        expect(paid.changed).toBe(true);
        expect(await readClaim(attempt.id)).toEqual([]);
        expect(
          await readAttributions(fixture.invitedDotyposCustomerId)
        ).toEqual([]);
      } finally {
        await fixture.cleanup();
      }
    });
  }
);

describe.skipIf(!testDatabase)(
  "Referral acceptance with admission waiters in a bounded pool",
  () => {
    if (!testDatabase) return;
    for (const max of [2, 10] as const) {
      test(`completes acceptance while ${max - 1} referral admissions wait on its lock in a pool of ${max}`, {
        timeout: 30_000,
      }, async () => {
        const fixture = await createInvitedCustomer(false);
        const inviteeAccountId = customerAccountIdSchema.make(
          `referral-pool-invitee-${uniqueId()}`
        );
        const referrerAccountId = customerAccountIdSchema.make(
          `referral-pool-referrer-${uniqueId()}`
        );
        const applicationName = `referral-pool-${max}-${uniqueId().slice(0, 8)}`;
        const pool = await openDatabasePool({
          connectionString: requireValue(
            process.env.WORKSPACE_TEST_DATABASE_URL,
            "Postgres test database URL"
          ),
          connectTimeout: "1500 millis",
          applicationName,
          maxConnections: max,
        });
        const { promise: historyGate, resolve: releaseHistory } =
          Promise.withResolvers<void>();
        const { promise: historyStarted, resolve: notifyHistoryStarted } =
          Promise.withResolvers<void>();
        let acceptancePromise: Promise<unknown> | undefined;
        const admissionPromises: Promise<{
          readonly _tag: "Success" | "Failure";
        }>[] = [];

        try {
          const accounts = workspaceFixtures(testDatabase.db);
          await Effect.runPromise(
            Effect.all([
              accounts.account("referral-pool-invitee", {
                id: inviteeAccountId,
                verified: false,
                linkedCustomer: fixture.invitedDotyposCustomerId,
              }),
              accounts.account("referral-pool-referrer", {
                id: referrerAccountId,
                verified: false,
                linkedCustomer: fixture.referrerDotyposCustomerId,
              }),
            ])
          );

          const db = await Effect.runPromise(makeDatabaseClient(pool));
          const databaseLayer = Layer.succeed(
            WorkspaceDatabase,
            WorkspaceDatabase.make(db)
          );
          const repository = await makeRepository(databaseLayer);
          const referrals = await makeReferralService({
            databaseLayer,
            pool,
            identity: {
              accountId: inviteeAccountId,
              dotyposCustomerId: fixture.invitedDotyposCustomerId,
            },
            listReservations: () =>
              Effect.promise(async () => {
                notifyHistoryStarted();
                await historyGate;
                return [];
              }),
          });

          acceptancePromise = Effect.runPromise(
            Effect.result(
              referrals.acceptReferral({
                code: fixture.code,
                customerAccountId: inviteeAccountId,
                dotyposCustomerId: fixture.invitedDotyposCustomerId,
              })
            )
          );
          await Promise.race([
            historyStarted,
            new Promise<never>((_, reject) =>
              setTimeout(
                () =>
                  reject(new Error("Referral history gate was not reached")),
                5_000
              )
            ),
          ]);

          const waiterCount = max - 1;
          const reservations = await Promise.all(
            Array.from({ length: waiterCount }, () =>
              createHeldReservation(fixture.invitedDotyposCustomerId)
            )
          );
          for (const reservation of reservations) {
            const referralAdmission = makeReferralAdmission({
              reservation,
              invitedDotyposCustomerId: fixture.invitedDotyposCustomerId,
              referrerDotyposCustomerId: fixture.referrerDotyposCustomerId,
              promotionCodeId: fixture.promotionCodeId,
            });
            admissionPromises.push(
              Effect.runPromise(
                Effect.result(admit(repository, reservation, referralAdmission))
              )
            );
          }

          const deadline = Date.now() + 5_000;
          let blockedWaiters = 0;
          while (Date.now() < deadline && blockedWaiters < waiterCount) {
            const activity = await testDatabase.pool.query<{
              readonly count: number;
            }>(
              `select count(*)::int as count
                 from pg_stat_activity
                 where application_name = $1
                   and state = 'active'
                   and wait_event_type = 'Lock'
                   and query ilike '%pg_advisory_xact_lock%'`,
              [applicationName]
            );
            blockedWaiters = activity.rows[0]?.count ?? 0;
            if (blockedWaiters < waiterCount) {
              await new Promise((resolve) => setTimeout(resolve, 50));
            }
          }
          expect(blockedWaiters).toBe(waiterCount);

          releaseHistory();
          const acceptance = await acceptancePromise;
          expect(acceptance).toMatchObject({
            _tag: "Success",
            success: { kind: "accepted" },
          });

          const admissionOutcomes = await Promise.all(admissionPromises);
          expect(
            admissionOutcomes.filter(({ _tag }) => _tag === "Success")
          ).toHaveLength(1);
          const stats = await Effect.runPromise(
            Context.get(pool.postgres, PgClient.PgClient).poolStats
          );
          expect(stats.pending).toBe(0);
          expect(stats.used).toBe(0);
        } finally {
          releaseHistory();
          if (acceptancePromise) {
            await Promise.allSettled([acceptancePromise]);
          }
          await Promise.allSettled(admissionPromises);
          await fixture.cleanup();
          await testDatabase.pool.query(
            'delete from auth."user" where id = any($1)',
            [[inviteeAccountId, referrerAccountId]]
          );
          await testDatabase.pool.query(
            "delete from customer_accounts where id = any($1)",
            [[inviteeAccountId, referrerAccountId]]
          );
          await pool.close();
        }
      });
    }
  }
);

describe.skipIf(!testDatabase)(
  "PaymentLifecycleRepository on disposable Postgres",
  () => {
    if (!testDatabase) return;
    const reservationIds: WorkspaceReservationId[] = [];
    const discountIds: StoredDiscountId[] = [];

    const voucherIds: string[] = [];

    afterAll(async () => {
      await testDatabase.pool.query(
        "delete from voucher_redemptions where voucher_id = any($1)",
        [voucherIds]
      );
      await testDatabase.pool.query(
        "delete from promotion_codes where id in (select promotion_code_id from vouchers where id = any($1))",
        [voucherIds]
      );
      // Snapshots may only be deleted once their attempt is terminal.
      await testDatabase.pool.query(
        "update payment_attempts set state = 'expired', failure_code = 'synthetic_cleanup' where workspace_reservation_id = any($1)",
        [reservationIds]
      );
      await testDatabase.pool.query(
        "delete from accounting_document_snapshots where workspace_reservation_id = any($1)",
        [reservationIds]
      );
      await testDatabase.pool.query(
        "delete from discount_code_redemptions where application_id in (select id from discount_applications where workspace_reservation_id = any($1))",
        [reservationIds]
      );
      await testDatabase.pool.query(
        "delete from discount_applications where workspace_reservation_id = any($1)",
        [reservationIds]
      );
      await testDatabase.pool.query(
        "delete from payment_attempts where workspace_reservation_id = any($1)",
        [reservationIds]
      );
      await testDatabase.pool.query(
        "delete from workspace_reservations where id = any($1)",
        [reservationIds]
      );
      await testDatabase.pool.query(
        "delete from promotion_codes where id in (select promotion_code_id from discount_codes where discount_id = any($1))",
        [discountIds]
      );
      await testDatabase.pool.query(
        "delete from discounts where id = any($1)",
        [discountIds]
      );
    });

    const runResult = <A, E>(
      operation: (
        repository: typeof PaymentLifecycleRepository.Service
      ) => Effect.Effect<A, E>
    ) =>
      Effect.runPromise(
        Effect.gen(function* () {
          return yield* operation(yield* PaymentLifecycleRepository);
        }).pipe(
          Effect.provide(
            PaymentLifecycleRepository.Default.pipe(
              Layer.provide(
                Layer.merge(
                  testDatabase.layer,
                  testAccountingStorage(
                    testDatabase.layer,
                    AccountingSnapshotKeyService.Default
                  )
                )
              )
            )
          ),
          Effect.provide(testDatabase.layer),
          Effect.provide(referralFeatureFlag(true)),
          Effect.result
        )
      );

    /** Inserts a synthetic held reservation that has not started payment. */
    const insertHeldReservation = async () => {
      const id = crypto.randomUUID();
      const dotyposReservationId = DotyposReservationIdSchema.make(
        `dotypos-${id}`
      );
      const { id: reservationId, dotyposCustomerId } = await Effect.runPromise(
        workspaceFixtures(testDatabase.db).reservation({
          stage: { reservation: "held" },
          overrides: { dotyposReservationId },
        })
      );
      reservationIds.push(reservationId);
      return { id, reservationId, dotyposCustomerId, dotyposReservationId };
    };

    const makeSnapshot = (reservation: {
      readonly reservationId: WorkspaceReservationId;
      readonly dotyposCustomerId: string;
      readonly dotyposReservationId: string;
    }): AccountingDocumentSnapshot => {
      const {
        fulfilledAt: _fulfilledAt,
        invoiceNumber: _invoiceNumber,
        issuedAt: _issuedAt,
        paidAt: _paidAt,
        paymentAttemptId: _paymentAttemptId,
        supplier: invoiceSupplier,
        ...identity
      } = makeCoworkInvoiceDocument("en-US");
      const { commercialRegister: _commercialRegister, ...supplier } =
        invoiceSupplier;

      return Schema.decodeUnknownSync(accountingDocumentSnapshotSchema)({
        ...identity,
        workspaceReservationId: reservation.reservationId,
        dotyposCustomerId: reservation.dotyposCustomerId,
        dotyposReservationId: reservation.dotyposReservationId,
        supplier,
        billing: { purpose: "personal", invoice: "none" },
        delivery: { email: testEmailAddress("synthetic") },
      });
    };

    const createPendingProviderAttempt = (input: {
      readonly reservationId: WorkspaceReservationId;
      readonly id: string;
      readonly snapshot: AccountingDocumentSnapshot;
      readonly commitment: DiscountCommitment;
    }) =>
      runResult((repository) =>
        repository.createPendingProviderAttempt({
          provider: "nexi",
          orderId: standaloneReservationOrderId(input.reservationId),
          providerOrderId: NexiOrderIdSchema.make(`order-${input.id}`),
          amount: input.snapshot.quote.payment.expectedPrice,
          commitment: input.commitment,
          locale: "en-US",
          accountingSnapshot: input.snapshot,
        })
      );

    const readRows = async (reservationId: WorkspaceReservationId) => {
      const [reservation] = await Effect.runPromise(
        testDatabase.db
          .select()
          .from(workspaceReservations)
          .where(eq(workspaceReservations.id, reservationId))
      );
      const attempts = await Effect.runPromise(
        testDatabase.db
          .select()
          .from(paymentAttempts)
          .where(eq(paymentAttempts.workspaceReservationId, reservationId))
      );
      const snapshots = await Effect.runPromise(
        testDatabase.db
          .select({
            paymentAttemptId: accountingDocumentSnapshots.paymentAttemptId,
          })
          .from(accountingDocumentSnapshots)
          .where(
            eq(
              accountingDocumentSnapshots.workspaceReservationId,
              reservationId
            )
          )
      );
      const applications = await Effect.runPromise(
        testDatabase.db
          .select({ id: discountApplications.id })
          .from(discountApplications)
          .where(eq(discountApplications.workspaceReservationId, reservationId))
      );
      return { reservation, attempts, snapshots, applications };
    };

    /** Inserts a synthetic enabled, unrestricted discount code for the products. */
    const insertDiscountCode = async (
      products: readonly [WorkspaceProductTarget, ...WorkspaceProductTarget[]]
    ) => {
      const storedDiscountId = storedDiscountIdSchema.make(crypto.randomUUID());
      const codeId = discountCodeIdSchema.make(crypto.randomUUID());
      const promotionCodeId = promotionCodeIdSchema.make(codeId);
      const code = canonicalPromotionCodeSchema.make(
        `TIER-${codeId.slice(0, 8).toUpperCase()}`
      );
      discountIds.push(storedDiscountId);
      await Effect.runPromise(
        Effect.flatMap(WorkspaceDatabase, ({ db, transaction }) =>
          transaction(
            Effect.gen(function* () {
              yield* db.insert(discounts).values({
                id: storedDiscountId,
                labels: { "cs-CZ": "Tarifní sleva", "en-US": "Tier discount" },
                percentageBasisPoints: 1000,
              });
              yield* db.insert(discountProductTargets).values(
                products.map((productTarget) => ({
                  discountId: storedDiscountId,
                  productTarget,
                }))
              );
              yield* db.insert(promotionCodes).values({
                id: promotionCodeId,
                kind: "discount",
                code,
                enabled: true,
              });
              yield* db.insert(discountCodes).values({
                id: codeId,
                promotionCodeId,
                discountId: storedDiscountId,
              });
            })
          )
        ).pipe(Effect.provide(testDatabase.layer))
      );
      return { codeId, storedDiscountId };
    };

    const claimTierDiscountCode = async (input: {
      readonly products: readonly [
        WorkspaceProductTarget,
        ...WorkspaceProductTarget[],
      ];
      readonly product: {
        readonly kind: "cowork";
        readonly tier: "open-space" | "reserved-desk";
      };
    }) => {
      const reservation = await insertHeldReservation();
      const { codeId, storedDiscountId } = await insertDiscountCode(
        input.products
      );
      const snapshot = makeSnapshot(reservation);
      const discount = {
        id: Schema.decodeUnknownSync(discountIdSchema)(`code-${codeId}`),
        label: "Tier discount",
        adjustment: { kind: "percentage" as const, basisPoints: 1000 },
      };
      const subtotalBefore = snapshot.quote.payment.expectedPrice;
      const amount = { ...subtotalBefore, value: subtotalBefore.value / 10 };

      return createPendingProviderAttempt({
        ...reservation,
        snapshot,
        commitment: makeDiscountCommitment({
          product: input.product,
          firstServiceDate: "2099-01-01",
          applications: [
            {
              application: {
                discount,
                subtotalBefore,
                amount,
                subtotalAfter: {
                  ...subtotalBefore,
                  value: subtotalBefore.value - amount.value,
                },
              },
              candidate: {
                discount,
                provenance: {
                  providerNamespace: "synthetic",
                  providerReference: "synthetic",
                },
                claim: {
                  kind: "discount_code",
                  codeId,
                  storedDiscountId,
                  dotyposCustomerId: reservation.dotyposCustomerId,
                  product: input.product,
                },
              },
            },
          ],
        }),
      });
    };

    test("claims a discount code through a broad or matching cowork tier target", async () => {
      const broad = await claimTierDiscountCode({
        products: [{ kind: "cowork" }],
        product: { kind: "cowork", tier: "open-space" },
      });
      const tier = await claimTierDiscountCode({
        products: [{ kind: "cowork", tier: "reserved-desk" }],
        product: { kind: "cowork", tier: "reserved-desk" },
      });

      expect(broad._tag).toBe("Success");
      expect(tier._tag).toBe("Success");
    });

    test("refuses a discount code claim for a cowork tier its targets omit", async () => {
      const result = await claimTierDiscountCode({
        products: [{ kind: "cowork", tier: "reserved-desk" }],
        product: { kind: "cowork", tier: "open-space" },
      });

      expect(result).toMatchObject({
        _tag: "Failure",
        failure: { _tag: "DiscountClaimError", reason: "product_ineligible" },
      });
    });

    test("admits the attempt, its accounting snapshot, and the reservation link together", async () => {
      const reservation = await insertHeldReservation();

      const result = await createPendingProviderAttempt({
        ...reservation,
        snapshot: makeSnapshot(reservation),
        commitment: makeDiscountCommitment({
          product: { kind: "cowork", tier: "basic" },
          firstServiceDate: "2099-01-01",
          applications: [],
        }),
      });

      expect(result._tag).toBe("Success");
      const rows = await readRows(reservation.reservationId);
      expect(rows.attempts).toHaveLength(1);
      const attempt = requireValue(rows.attempts[0], "created payment attempt");
      expect(attempt.state).toBe("created");
      expect(rows.snapshots).toEqual([{ paymentAttemptId: attempt.id }]);
      expect(rows.reservation?.activePaymentAttemptId).toBe(attempt.id);
      expect(rows.reservation?.paymentState).toBe("pending");
    });

    test("rolls back the attempt, snapshot, and link when the discount claim is refused", async () => {
      const reservation = await insertHeldReservation();
      const snapshot = makeSnapshot(reservation);
      const discount = {
        id: Schema.decodeUnknownSync(discountIdSchema)("public-discount"),
        label: "Synthetic discount",
        adjustment: { kind: "percentage" as const, basisPoints: 1000 },
      };
      const subtotalBefore = snapshot.quote.payment.expectedPrice;
      const amount = { ...subtotalBefore, value: subtotalBefore.value / 10 };
      const product = { kind: "cowork", tier: "basic" } as const;

      const result = await createPendingProviderAttempt({
        ...reservation,
        snapshot,
        commitment: makeDiscountCommitment({
          product,
          firstServiceDate: "2099-01-01",
          applications: [
            {
              application: {
                discount,
                subtotalBefore,
                amount,
                subtotalAfter: {
                  ...subtotalBefore,
                  value: subtotalBefore.value - amount.value,
                },
              },
              candidate: {
                discount,
                provenance: {
                  providerNamespace: "synthetic",
                  providerReference: "synthetic",
                },
                // The claim names another customer, which the claim admission
                // refuses after the attempt rows are written.
                claim: {
                  kind: "discount_code",
                  codeId: discountCodeIdSchema.make(`code-${reservation.id}`),
                  storedDiscountId: storedDiscountIdSchema.make(
                    crypto.randomUUID()
                  ),
                  dotyposCustomerId: DotyposCustomerIdSchema.make(
                    `other-customer-${reservation.id}`
                  ),
                  product,
                },
              },
            },
          ],
        }),
      });

      expect(result).toMatchObject({
        _tag: "Failure",
        failure: { _tag: "DiscountClaimError", reason: "customer_ineligible" },
      });
      const rows = await readRows(reservation.reservationId);
      expect(rows.attempts).toEqual([]);
      expect(rows.snapshots).toEqual([]);
      expect(rows.applications).toEqual([]);
      expect(rows.reservation?.activePaymentAttemptId).toBeNull();
      expect(rows.reservation?.paymentState).toBe("not_started");
    });

    /**
     * Seeds a voucher whose earlier claim by the customer, on another
     * checkout, has been released.
     */
    const seedReleasedVoucherClaim = async (customerId: DotyposCustomerId) => {
      const id = crypto.randomUUID();
      const voucherId = voucherIdSchema.make(`lifecycle-voucher-${id}`);
      voucherIds.push(voucherId);
      const { id: reservationId } = await Effect.runPromise(
        workspaceFixtures(testDatabase.db).reservation({
          stage: { reservation: "cancelled", payment: "expired" },
          customer: customerId,
        })
      );
      reservationIds.push(reservationId);
      await testDatabase.pool.query(
        `insert into payment_attempts (id, workspace_reservation_id, provider, provider_order_id, state, failure_code, unpaid_outcome, refund_state, amount_value, amount_exponent, currency)
         values ($1, $1, 'nexi', $1, 'expired', 'payment_abandoned_after_provider_cutoff', 'abandoned', 'not_required', 29000, 2, 'CZK')`,
        [reservationId]
      );
      await testDatabase.pool.query(
        `insert into discount_applications (id, payment_attempt_id, workspace_reservation_id, sequence, public_discount_id, label, adjustment, product_identity, subtotal_before_value, subtotal_before_exponent, subtotal_before_currency, applied_amount_value, applied_amount_exponent, applied_amount_currency, subtotal_after_value, subtotal_after_exponent, subtotal_after_currency, provenance)
         values ($1, $1, $1, 0, 'synthetic-discount', 'Synthetic', '{}', '{}', 29000, 2, 'CZK', 1000, 2, 'CZK', 28000, 2, 'CZK', '{}')`,
        [reservationId]
      );
      await testDatabase.pool.query(
        `insert into promotion_codes (id, kind, code, enabled)
         values ($1, 'voucher', $2, true)`,
        [voucherId, `SYNTHETIC_${id.replaceAll("-", "_").toUpperCase()}`]
      );
      await testDatabase.pool.query(
        `insert into vouchers (id, promotion_code_id, issued_amount_value, issued_amount_exponent, issued_amount_currency)
         values ($1, $1, 1000, 2, 'CZK')`,
        [voucherId]
      );
      await testDatabase.pool.query(
        `insert into voucher_redemptions (id, voucher_id, application_id, payment_attempt_id, dotypos_customer_id, state, reservation_expires_at, released_at, release_reason)
         values ($1, $1, $2, $2, $3, 'released', now() + interval '1 hour', now(), 'expired')`,
        [voucherId, reservationId, customerId]
      );
      return voucherId;
    };

    test("reports an active voucher claim that wins the race as a claim conflict", async () => {
      const reservation = await insertHeldReservation();
      const voucherId = await seedReleasedVoucherClaim(
        reservation.dotyposCustomerId
      );
      const snapshot = makeSnapshot(reservation);
      const subtotalBefore = snapshot.quote.payment.expectedPrice;
      const voucherCredit = { ...subtotalBefore, value: 1000 };
      const provenance = {
        providerNamespace: "database-voucher",
        providerReference: voucherId,
      };
      const discount = {
        id: deriveOpaqueDiscountId(provenance),
        label: m.checkoutVoucherLabel({}, { locale: "en-US" }),
        adjustment: { kind: "fixed" as const, amount: voucherCredit },
      };

      // Another checkout re-activates the customer's claim but has not
      // committed, so this attempt's claim checks still see it released and
      // only the active-claim unique index stops the second claim.
      const competingCheckout = await testDatabase.pool.connect();
      try {
        await competingCheckout.query("begin");
        await competingCheckout.query(
          "update voucher_redemptions set state = 'reserved', released_at = null, release_reason = null where voucher_id = $1",
          [voucherId]
        );

        const attempt = createPendingProviderAttempt({
          ...reservation,
          snapshot,
          commitment: makeDiscountCommitment({
            product: { kind: "cowork", tier: "basic" },
            firstServiceDate: "2099-01-01",
            applications: [
              {
                application: {
                  discount,
                  subtotalBefore,
                  amount: voucherCredit,
                  subtotalAfter: {
                    ...subtotalBefore,
                    value: subtotalBefore.value - voucherCredit.value,
                  },
                },
                candidate: {
                  discount,
                  provenance,
                  claim: {
                    kind: "voucher",
                    voucherId,
                    availableAmount: voucherCredit,
                    dotyposCustomerId: reservation.dotyposCustomerId,
                  },
                },
              },
            ],
          }),
        });
        await waitForPostgresLockWaiter(testDatabase.pool, {
          condition: "locktype = 'transactionid'",
          description: "the second voucher claim waiting on the first",
        });
        await competingCheckout.query("commit");

        expect(await attempt).toMatchObject({
          _tag: "Failure",
          failure: {
            _tag: "DiscountClaimError",
            operation: "reserve",
            reason: "claim_conflict",
          },
        });
      } finally {
        await competingCheckout.query("rollback").catch(() => {});
        competingCheckout.release();
      }

      const rows = await readRows(reservation.reservationId);
      expect(rows.attempts).toEqual([]);
      expect(rows.snapshots).toEqual([]);
      expect(rows.applications).toEqual([]);
      expect(rows.reservation?.activePaymentAttemptId).toBeNull();
      expect(rows.reservation?.paymentState).toBe("not_started");
    });
  }
);

const makeCodeAdmission = (input: {
  readonly reservation: Reservation;
  readonly dotyposCustomerId: DotyposCustomerId;
  readonly candidate: DiscountCandidate;
  readonly firstServiceDate: string;
}) => {
  const baseQuote = Effect.runSync(
    buildCoworkReservationQuote({
      kind: "cowork",
      entryTier: "basic",
      coffee: false,
    })
  );
  const calculation = Effect.runSync(
    calculateDiscounts({
      product,
      discountableSubtotal: baseQuote.payment.expectedPrice,
      candidates: [input.candidate],
    })
  );
  const snapshot = makeSnapshot(
    input.reservation,
    input.dotyposCustomerId,
    calculation.quote
  );

  return {
    locale: "en-US" as const,
    snapshot,
    admission: {
      amount: snapshot.quote.payment.expectedPrice,
      commitment: makeDiscountCommitment({
        product,
        firstServiceDate: input.firstServiceDate,
        applications: calculation.applications,
      }),
    } satisfies Admission,
  };
};

const setCodeServiceDates = (
  codeId: string,
  serviceDateFrom: string | null,
  serviceDateUntil: string | null
) =>
  requireDatabase().pool.query(
    "update discount_codes set service_date_from = $2, service_date_until = $3 where id = $1",
    [codeId, serviceDateFrom, serviceDateUntil]
  );

/**
 * Admits while another transaction holds the allowlist table, so an allowlist
 * read would block. Reports whether admission tried to read it.
 */
const admitWithAllowlistUnreadable = async (
  repository: IPaymentLifecycleRepository,
  reservation: Reservation,
  admission: ReturnType<typeof makeCodeAdmission>
) => {
  const allowlist = await holdPostgresTransaction(
    requireDatabase().pool,
    "lock table promotion_code_customers in access exclusive mode",
    []
  );
  const result = Effect.runPromise(
    Effect.result(admit(repository, reservation, admission))
  );
  try {
    const readAllowlist = await Promise.race([
      result.then(() => false),
      waitForPostgresLockWaiter(requireDatabase().pool, {
        condition: "relation = 'promotion_code_customers'::regclass",
        description: "an allowlist read",
      }).then(
        () => true,
        () => false
      ),
    ]);
    return { readAllowlist, result };
  } finally {
    await allowlist.commit();
  }
};

const getCandidateCodeId = (candidate: DiscountCandidate) => {
  if (candidate.claim?.kind !== "discount_code") {
    throw new Error("Expected a discount-code candidate.");
  }
  return candidate.claim.codeId;
};

describe.skipIf(!testDatabase)(
  "PaymentLifecycleRepository discount-code service dates on disposable Postgres",
  () => {
    if (!testDatabase) return;
    // makeSnapshot books the cowork reservation for 2099-01-01.
    const reservationStartDate = "2099-01-01";

    test("admits a code whose current service dates cover the reservation start date", async () => {
      const repository = await makeRepository();
      const dotyposCustomerId = paymentLifecycleCustomerId();
      const promotion = await createOrdinaryDiscountCode(dotyposCustomerId);
      try {
        await setCodeServiceDates(
          getCandidateCodeId(promotion.candidate),
          reservationStartDate,
          reservationStartDate
        );
        const reservation = await createHeldReservation(dotyposCustomerId);
        const attempt = await Effect.runPromise(
          admit(
            repository,
            reservation,
            makeCodeAdmission({
              reservation,
              dotyposCustomerId,
              candidate: promotion.candidate,
              firstServiceDate: reservationStartDate,
            })
          )
        );
        const redemptions = await testDatabase.pool.query(
          "select state from discount_code_redemptions where payment_attempt_id = $1",
          [attempt.id]
        );

        expect(redemptions.rows).toEqual([{ state: "reserved" }]);
      } finally {
        await testDatabase.pool.query(
          "delete from discount_code_redemptions where code_id = $1",
          [getCandidateCodeId(promotion.candidate)]
        );
        await promotion.cleanup();
      }
    });

    test("refuses a code whose service dates changed after it was affirmed", async () => {
      const repository = await makeRepository();
      const dotyposCustomerId = paymentLifecycleCustomerId();
      const promotion = await createOrdinaryDiscountCode(dotyposCustomerId);
      try {
        const reservation = await createHeldReservation(dotyposCustomerId);
        const admission = makeCodeAdmission({
          reservation,
          dotyposCustomerId,
          candidate: promotion.candidate,
          firstServiceDate: reservationStartDate,
        });
        await setCodeServiceDates(
          getCandidateCodeId(promotion.candidate),
          "2099-01-02",
          "2099-01-31"
        );

        const result = await Effect.runPromise(
          Effect.result(admit(repository, reservation, admission))
        );
        const attempts = await testDatabase.pool.query(
          "select id from payment_attempts where workspace_reservation_id = $1",
          [reservation.id]
        );

        expect(result).toMatchObject({
          _tag: "Failure",
          failure: {
            _tag: "DiscountClaimError",
            reason: "service_date_ineligible",
          },
        });
        expect(attempts.rows).toEqual([]);
      } finally {
        await promotion.cleanup();
      }
    });

    test("refuses a code outside its service dates before reading the allowlist", async () => {
      const repository = await makeRepository();
      const dotyposCustomerId = paymentLifecycleCustomerId();
      const promotion = await createOrdinaryDiscountCode(dotyposCustomerId);
      try {
        const reservation = await createHeldReservation(dotyposCustomerId);
        const admission = makeCodeAdmission({
          reservation,
          dotyposCustomerId,
          candidate: promotion.candidate,
          firstServiceDate: reservationStartDate,
        });
        await setCodeServiceDates(
          getCandidateCodeId(promotion.candidate),
          "2099-01-02",
          "2099-01-31"
        );

        const { readAllowlist, result } = await admitWithAllowlistUnreadable(
          repository,
          reservation,
          admission
        );

        expect(readAllowlist).toBe(false);
        expect(await result).toMatchObject({
          _tag: "Failure",
          failure: {
            _tag: "DiscountClaimError",
            reason: "service_date_ineligible",
          },
        });
      } finally {
        await promotion.cleanup();
      }
    });

    test("refuses an expired voucher before reading the allowlist", async () => {
      const repository = await makeRepository();
      const dotyposCustomerId = paymentLifecycleCustomerId();
      const voucher = await createVoucher(dotyposCustomerId);
      try {
        const reservation = await createHeldReservation(dotyposCustomerId);
        const admission = makeCodeAdmission({
          reservation,
          dotyposCustomerId,
          candidate: voucher.candidate,
          firstServiceDate: reservationStartDate,
        });
        await testDatabase.pool.query(
          "update promotion_codes set valid_until = now() - interval '1 hour' where id = (select promotion_code_id from vouchers where id = $1)",
          [voucher.candidate.provenance.providerReference]
        );

        const { readAllowlist, result } = await admitWithAllowlistUnreadable(
          repository,
          reservation,
          admission
        );

        expect(readAllowlist).toBe(false);
        expect(await result).toMatchObject({
          _tag: "Failure",
          failure: { _tag: "DiscountClaimError", reason: "expired" },
        });
      } finally {
        await voucher.cleanup();
      }
    });

    test("refuses a fully discounting code whose service dates changed before an internal payment", async () => {
      const repository = await makeRepository();
      const dotyposCustomerId = paymentLifecycleCustomerId();
      const promotion = await createOrdinaryDiscountCode(
        dotyposCustomerId,
        10_000
      );
      try {
        const reservation = await createHeldReservation(dotyposCustomerId);
        const admission = makeCodeAdmission({
          reservation,
          dotyposCustomerId,
          candidate: promotion.candidate,
          firstServiceDate: reservationStartDate,
        });
        expect(admission.admission.amount.value).toBe(0);
        await setCodeServiceDates(
          getCandidateCodeId(promotion.candidate),
          "2098-12-01",
          "2098-12-31"
        );

        const result = await Effect.runPromise(
          Effect.result(
            repository.completeInternalPayment({
              orderId: standaloneReservationOrderId(reservation.id),
              amount: admission.admission.amount,
              commitment: admission.admission.commitment,
              locale: admission.locale,
              accountingSnapshot: admission.snapshot,
            })
          )
        );
        const attempts = await testDatabase.pool.query(
          "select id from payment_attempts where workspace_reservation_id = $1",
          [reservation.id]
        );
        const applications = await testDatabase.pool.query(
          "select id from discount_applications where workspace_reservation_id = $1",
          [reservation.id]
        );
        const claims = await testDatabase.pool.query(
          "select id from discount_code_redemptions where code_id = $1",
          [getCandidateCodeId(promotion.candidate)]
        );
        const [reservationRow] = await Effect.runPromise(
          testDatabase.db
            .select({ paymentState: workspaceReservations.paymentState })
            .from(workspaceReservations)
            .where(eq(workspaceReservations.id, reservation.id))
        );

        expect(result).toMatchObject({
          _tag: "Failure",
          failure: {
            _tag: "DiscountClaimError",
            reason: "service_date_ineligible",
          },
        });
        expect(attempts.rows).toEqual([]);
        expect(applications.rows).toEqual([]);
        expect(claims.rows).toEqual([]);
        expect(reservationRow?.paymentState).toBe(reservation.paymentState);
      } finally {
        await promotion.cleanup();
      }
    });

    test("refuses a commitment affirmed for another reservation start date", async () => {
      const repository = await makeRepository();
      const dotyposCustomerId = paymentLifecycleCustomerId();
      const promotion = await createOrdinaryDiscountCode(dotyposCustomerId);
      try {
        const reservation = await createHeldReservation(dotyposCustomerId);

        const result = await Effect.runPromise(
          Effect.result(
            admit(
              repository,
              reservation,
              makeCodeAdmission({
                reservation,
                dotyposCustomerId,
                candidate: promotion.candidate,
                firstServiceDate: "2099-01-02",
              })
            )
          )
        );

        expect(result).toMatchObject({
          _tag: "Failure",
          failure: { _tag: "DiscountClaimError", reason: "claim_conflict" },
        });
      } finally {
        await promotion.cleanup();
      }
    });
  }
);

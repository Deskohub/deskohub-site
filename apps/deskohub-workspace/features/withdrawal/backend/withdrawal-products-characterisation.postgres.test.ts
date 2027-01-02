import "@/shared/testing/workspace-test-env";

import { afterAll, describe, expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import {
  type DotyposReservationId,
  DotyposReservationSchema,
  DotyposService,
} from "@deskohub/dotypos";
import { EmailDeliveryIdSchema } from "@deskohub/email";
import {
  AlgoPinSchema,
  IgloohomeDeviceIdSchema,
  IgloohomePinIdSchema,
} from "@deskohub/igloohome";
import { NexiContractIdSchema } from "@deskohub/nexi";
import { testEmailAddress } from "@deskohub/test-email";
import { InvoiceCancellationService } from "@deskohub/workspace-backend/features/accounting/invoice-cancellation.service";
import { FulfillmentLedger } from "@deskohub/workspace-backend/features/checkout/backend/fulfillment/fulfillment-ledger.repository";
import { LegalEvidenceEventRepository } from "@deskohub/workspace-backend/features/checkout/backend/repositories/legal-evidence-event.repository";
import { PaymentAttemptRepository } from "@deskohub/workspace-backend/features/checkout/backend/repositories/payment-attempt.repository";
import { EntryPackWithdrawalContracts } from "@deskohub/workspace-backend/features/passes/backend/entry-pack-withdrawal-contracts";
import { EntryPackWithdrawals } from "@deskohub/workspace-backend/features/passes/backend/entry-pack-withdrawals";
import { UnlimitedPassWithdrawalContracts } from "@deskohub/workspace-backend/features/passes/backend/unlimited-pass-withdrawal-contracts";
import { UnlimitedPassWithdrawals } from "@deskohub/workspace-backend/features/passes/backend/unlimited-pass-withdrawals";
import { ReservationAccessService } from "@deskohub/workspace-backend/features/reservation/backend/reservation-access.service";
import { ReservationAuthorizationService } from "@deskohub/workspace-backend/features/reservation/backend/reservation-authorization.service";
import { ReservationBookingDetails } from "@deskohub/workspace-backend/features/reservation/backend/reservation-booking-details";
import { ReservationCancellation } from "@deskohub/workspace-backend/features/reservation/backend/reservation-cancellation.service";
import { ReservationWithdrawalContracts } from "@deskohub/workspace-backend/features/reservation/backend/reservation-withdrawal-contracts";
import { ReservationWithdrawals } from "@deskohub/workspace-backend/features/reservation/backend/reservation-withdrawals";
import { WorkspaceReservationRepository } from "@deskohub/workspace-backend/features/reservation/backend/workspace-reservation.repository";
import { WorkspaceReservationService } from "@deskohub/workspace-backend/features/reservation/backend/workspace-reservation.service";
import { WithdrawableContractFamilies } from "@deskohub/workspace-backend/features/withdrawal/backend/withdrawable-contract-families";
import { WithdrawableContractReaders } from "@deskohub/workspace-backend/features/withdrawal/backend/withdrawable-contract-readers";
import { WithdrawalRepository } from "@deskohub/workspace-backend/features/withdrawal/backend/withdrawal.repository";
import { WithdrawalService } from "@deskohub/workspace-backend/features/withdrawal/backend/withdrawal.service";
import { WithdrawalEmails } from "@deskohub/workspace-backend/features/withdrawal/backend/withdrawal-emails.service";
import { WithdrawalRecording } from "@deskohub/workspace-backend/features/withdrawal/backend/withdrawal-recording";
import {
  type CustomerAccountId,
  customerAccountIdSchema,
} from "@deskohub/workspace-domain/features/account/customer-account";
import { InvoiceCancellationError } from "@deskohub/workspace-domain/features/accounting/invoice-cancellation";
import type { OrderId } from "@deskohub/workspace-domain/features/order/order";
import { getCoworkReservationInterval } from "@deskohub/workspace-domain/features/reservation/cowork-reservation-time";
import type { WorkspaceReservationId } from "@deskohub/workspace-domain/features/reservation/persistence-contracts";
import { getWorkspaceDate } from "@deskohub/workspace-domain/features/reservation/reservation-date";
import { plainDateStringSchema } from "@deskohub/workspace-domain/shared/utils/temporal";
import { eq } from "drizzle-orm";
import { Effect, Layer, Option, Schema } from "effect";
import { WorkspaceDatabaseAdvisoryLock } from "@/db/postgres-advisory-lock";
import {
  legalEvidenceEvents,
  orders,
  passEntryClaims,
  passPurchases,
  paymentAttempts,
  reservationAccessGrants,
  unlimitedRenewalAgreements,
  workspaceReservations,
} from "@/db/schema";
import {
  CustomerAccountContactService,
  CustomerAccountSections,
  HeldCustomerAccount,
} from "@/features/account";
import { InvoiceRepository } from "@/features/accounting/backend/invoice.repository";
import { InvoiceCancellationRepository } from "@/features/accounting/backend/invoice-cancellation.repository";
import { makeInvoiceCancellationTestKit } from "@/features/accounting/backend/invoice-cancellation.test-utils";
import { InvoiceCancellationNotices } from "@/features/accounting/backend/invoice-cancellation-notices";
import { WorkspaceCheckoutAccessCodeService } from "@/features/checkout/backend/reservation/access-code.service";
import { redeemPassPromotions } from "@/shared/testing/redeemed-promotions.test-utils";
import { workspaceFixtures } from "@/shared/testing/workspace-fixtures.test-utils";
import { createWorkspacePostgresSuiteDatabase } from "@/shared/testing/workspace-postgres-test-database.test-utils";

const database = await createWorkspacePostgresSuiteDatabase(
  "withdrawal_products_characterisation"
);
afterAll(() => database?.close());

const kit = makeInvoiceCancellationTestKit(database);

const addDays = (date: Temporal.PlainDate, days: number) =>
  plainDateStringSchema.make(date.add({ days }).toString());

describe.skipIf(!database)(
  "Withdrawal characterisation across all three products on real Postgres",
  () => {
    if (!database) return;
    const { db, pool } = database;

    const makeHarness = () => {
      const receiptEmail = testEmailAddress("withdrawal-char");
      const sectionCalls: Array<{
        readonly accountId: CustomerAccountId;
        readonly passPurchaseOrderId: OrderId | undefined;
      }> = [];
      const cancelledInDotypos: DotyposReservationId[] = [];
      const providerBookings = new Map<
        WorkspaceReservationId,
        {
          readonly dotyposReservationId: DotyposReservationId;
          readonly startsAt: Temporal.Instant;
          readonly endsAt: Temporal.Instant;
        }
      >();
      let failInvoiceCancellation = false;

      const noticesLayer = Layer.effect(
        InvoiceCancellationNotices,
        Effect.gen(function* () {
          const ledger = yield* InvoiceCancellationRepository;
          return InvoiceCancellationNotices.of({
            deliver: ({ invoiceId, claims }) =>
              Effect.gen(function* () {
                for (const claim of claims) {
                  yield* ledger
                    .markNoticeAccepted({
                      invoiceId,
                      ...claim,
                      providerDeliveryId: EmailDeliveryIdSchema.make(
                        `full-${randomUUID()}`
                      ),
                      acceptedAt: Temporal.Now.instant(),
                    })
                    .pipe(Effect.orDie);
                }
                const record = yield* ledger.find(invoiceId).pipe(Effect.orDie);
                return {
                  changed: claims.length > 0,
                  notices: record?.notices ?? {
                    customer: "not_owed",
                    internal: "accepted",
                    needsAttention: false,
                  },
                };
              }),
            deliverPartialCredit: ({ partialCreditId, claims }) =>
              Effect.gen(function* () {
                for (const claim of claims) {
                  yield* ledger
                    .markPartialCreditNoticeAccepted({
                      partialCreditId,
                      ...claim,
                      providerDeliveryId: EmailDeliveryIdSchema.make(
                        `partial-${randomUUID()}`
                      ),
                      acceptedAt: Temporal.Now.instant(),
                    })
                    .pipe(Effect.orDie);
                }
                const record = yield* ledger
                  .findPartialCredit(partialCreditId)
                  .pipe(Effect.orDie);
                return {
                  changed: claims.length > 0,
                  notices: record?.notices ?? {
                    customer: "not_owed",
                    internal: "accepted",
                    needsAttention: false,
                  },
                };
              }),
            ensureOwed: () => Effect.void,
          });
        })
      ).pipe(Layer.provide(kit.layer()));

      const realInvoiceCancellations = InvoiceCancellationService.Default.pipe(
        Layer.provide(Layer.mergeAll(kit.layer(), noticesLayer))
      );

      const invoiceCancellations = Layer.effect(
        InvoiceCancellationService,
        Effect.gen(function* () {
          const real = yield* InvoiceCancellationService;
          const failWhenConfigured = <A, E, R>(
            effect: Effect.Effect<A, E, R>
          ) =>
            Effect.suspend(() =>
              failInvoiceCancellation
                ? Effect.fail(
                    new InvoiceCancellationError({
                      code: "persistence_failed",
                      invoiceId: null,
                      message: "Synthetic credit-note failure",
                    })
                  )
                : effect
            );
          return {
            ...real,
            reconcileForWithdrawal: (input) =>
              failWhenConfigured(real.reconcileForWithdrawal(input)),
            reconcileForPassWithdrawal: (input) =>
              failWhenConfigured(real.reconcileForPassWithdrawal(input)),
          };
        })
      ).pipe(Layer.provide(realInvoiceCancellations));

      const dotyposLayer = Layer.mock(DotyposService, {
        cancelReservation: (id) =>
          Effect.sync(() => {
            cancelledInDotypos.push(id);
          }),
        getReservation: (dotyposId) =>
          Effect.sync(() => {
            const match = [...providerBookings.values()].find(
              (entry) => entry.dotyposReservationId === dotyposId
            );
            if (!match) return Option.none();
            const reservation = Schema.decodeSync(DotyposReservationSchema)({
              id: dotyposId,
              _branchId: "1",
              _cloudId: "1",
              _customerId: "1",
              _tableId: "9",
              status: cancelledInDotypos.includes(dotyposId)
                ? "CANCELLED"
                : "CONFIRMED",
              startDate: match.startsAt.toString(),
              endDate: match.endsAt.toString(),
              seats: "1",
            });
            return Option.some({ reservation, etag: null });
          }),
        getReservationsByIds: () => Effect.succeed([]),
        getTables: () => Effect.succeed([]),
      });

      const storage = Layer.mergeAll(
        WithdrawalRepository.Default,
        WorkspaceReservationRepository.Default,
        LegalEvidenceEventRepository.Default,
        PaymentAttemptRepository.Default,
        FulfillmentLedger.Default
      ).pipe(Layer.provideMerge(database.layer));

      const bookingDetails = ReservationBookingDetails.Default.pipe(
        Layer.provide(Layer.mergeAll(storage, dotyposLayer))
      );

      const readerFamilies = Layer.mergeAll(
        ReservationWithdrawalContracts.Default,
        EntryPackWithdrawalContracts.Default,
        UnlimitedPassWithdrawalContracts.Default
      ).pipe(
        Layer.provide(
          Layer.mergeAll(storage, bookingDetails, kit.layer(), dotyposLayer)
        )
      );

      const readers = WithdrawableContractReaders.Default.pipe(
        Layer.provide(readerFamilies)
      );

      const reservationService = Layer.mock(WorkspaceReservationService, {
        getReservation: (reservationId) =>
          Effect.sync(() => {
            const match = providerBookings.get(reservationId);
            if (!match) {
              throw new Error(`Missing provider booking for ${reservationId}`);
            }
            return {
              id: reservationId,
              dotyposReservationId: match.dotyposReservationId,
              providerStatus: cancelledInDotypos.includes(
                match.dotyposReservationId
              )
                ? "CANCELLED"
                : "CONFIRMED",
            };
          }),
      });

      const cancellation = ReservationCancellation.Default.pipe(
        Layer.provide(Layer.mergeAll(storage, dotyposLayer, reservationService))
      );

      const families = WithdrawableContractFamilies.Default.pipe(
        Layer.provide(
          Layer.mergeAll(
            ReservationWithdrawals.Default,
            EntryPackWithdrawals.Default,
            UnlimitedPassWithdrawals.Default
          ).pipe(
            Layer.provide(
              Layer.mergeAll(
                storage,
                readerFamilies,
                cancellation,
                invoiceCancellations,
                dotyposLayer,
                kit.layer(),
                WorkspaceDatabaseAdvisoryLock.makeLayer(database.databasePool)
              )
            )
          )
        )
      );

      const sections = Layer.mock(CustomerAccountSections, {
        withActiveAccount: (accountId, section, options) =>
          Effect.suspend(() => {
            sectionCalls.push({
              accountId,
              passPurchaseOrderId: options?.passPurchaseOrderId,
            });
            return section.pipe(
              Effect.provideService(HeldCustomerAccount, {
                accountId,
                email: receiptEmail,
              })
            );
          }),
      });

      const contacts = Layer.mock(CustomerAccountContactService, {
        current: Effect.succeed({
          accountId: customerAccountIdSchema.make("unused"),
          name: "Synthetic Customer",
          email: receiptEmail,
          phone: "+420000000000",
        }),
      });

      const recording = WithdrawalRecording.Default.pipe(
        Layer.provide(Layer.mergeAll(storage, readers, sections, contacts))
      );

      const service = WithdrawalService.Default.pipe(
        Layer.provide(
          Layer.mergeAll(
            storage,
            families,
            recording,
            sections,
            Layer.mock(WithdrawalEmails, {
              sendReceipt: () => Effect.void,
              sendOperatorNotice: () => Effect.void,
              sendHeldUpNotice: () => Effect.void,
            })
          )
        )
      );

      const access = ReservationAccessService.Default.pipe(
        Layer.provide(
          Layer.mergeAll(
            storage,
            dotyposLayer,
            Layer.succeed(WorkspaceCheckoutAccessCodeService, {
              resolveCustomerAccessCode: () =>
                Effect.die(
                  new Error("Withdrawn booking must never resolve a door code")
                ),
            }),
            Layer.succeed(ReservationAuthorizationService, {
              isAuthorized: () => Effect.succeed(true),
              authorizeViewer: () => Effect.succeed(Option.some("customer")),
            })
          )
        )
      );

      const layer = Layer.mergeAll(
        service,
        recording,
        storage,
        access,
        kit.layer()
      );

      const run = <A, E>(
        effect: Effect.Effect<A, E, Layer.Success<typeof layer>>
      ) => Effect.runPromise(effect.pipe(Effect.provide(layer)));

      return {
        receiptEmail,
        sectionCalls,
        cancelledInDotypos,
        providerBookings,
        setFailInvoiceCancellation: (fail: boolean) => {
          failInvoiceCancellation = fail;
        },
        run,
      };
    };

    const preparePassForWithdrawal = async (
      orderId: OrderId,
      deliveredAt: Temporal.Instant,
      earlyPerformanceConsent = true
    ) => {
      const [purchase] = await Effect.runPromise(
        db
          .select({ buyerAccountId: passPurchases.buyerAccountId })
          .from(passPurchases)
          .where(eq(passPurchases.id, orderId))
          .limit(1)
      );
      if (!purchase) throw new Error("Missing pass purchase");
      const [orderRow] = await Effect.runPromise(
        db
          .select({ attemptId: orders.activePaymentAttemptId })
          .from(orders)
          .where(eq(orders.id, orderId))
          .limit(1)
      );
      if (!orderRow?.attemptId) throw new Error("Missing pass payment attempt");
      await Effect.runPromise(
        db
          .update(passPurchases)
          .set({ buyerConfirmationDeliveredAt: deliveredAt })
          .where(eq(passPurchases.id, orderId))
      );
      await Effect.runPromise(
        db.insert(legalEvidenceEvents).values({
          orderId,
          documentKey: "termsAndConditions",
          documentPath: "/terms",
          documentHash: "synthetic-hash",
          hashAlgorithm: "sha256",
          accepted: true,
          acceptedAt: deliveredAt,
          locale: "en-US",
          source: "payment_submit",
          acknowledgements: { earlyPerformanceConsent },
        })
      );
      return {
        buyerAccountId: purchase.buyerAccountId,
        paymentAttemptId: orderRow.attemptId,
      };
    };

    test("reservation: quote, record, hide door code before settlement, serialize locks, commit cancel/refund before credit note, and retry to settled", async () => {
      const harness = makeHarness();
      const today = getWorkspaceDate(Temporal.Now.instant());
      const futureDay = addDays(today, 5);
      const { startsAt, endsAt } = getCoworkReservationInterval(
        "open-space",
        futureDay
      );
      const { invoice, paymentAttemptId, reservation } =
        await kit.issueReservationInvoice({ serviceDate: futureDay });
      const { accountId } = await Effect.runPromise(
        workspaceFixtures(db).account("res-char")
      );
      const deliveredAt = Temporal.Now.instant().subtract({ hours: 2 });
      await Effect.runPromise(
        db
          .update(workspaceReservations)
          .set({
            authorAccountId: accountId,
            reservationState: "confirmed",
            paymentState: "paid",
            fulfillmentState: "fulfilled",
            reservationPurpose: "personal",
            activePaymentAttemptId: paymentAttemptId,
            paidAt: deliveredAt,
            fulfilledAt: deliveredAt,
          })
          .where(eq(workspaceReservations.id, reservation.id))
      );
      await Effect.runPromise(
        db.insert(legalEvidenceEvents).values({
          workspaceReservationId: reservation.id,
          documentKey: "termsAndConditions",
          documentPath: "/terms",
          documentHash: "synthetic-hash",
          hashAlgorithm: "sha256",
          accepted: true,
          acceptedAt: deliveredAt,
          locale: "en-US",
          source: "payment_submit",
          acknowledgements: { earlyPerformanceConsent: true },
        })
      );
      await Effect.runPromise(
        db.insert(reservationAccessGrants).values({
          workspaceReservationId: reservation.id,
          deviceId: IgloohomeDeviceIdSchema.make("synthetic-keypad"),
          state: "issued",
          providerCredentialId: IgloohomePinIdSchema.make(randomUUID()),
          accessCode: AlgoPinSchema.make("7654321"),
          issuedAt: deliveredAt,
          accessStartsAt: Temporal.Instant.from(startsAt),
          accessEndsAt: Temporal.Instant.from(endsAt),
        })
      );
      if (!reservation.dotyposReservationId) {
        throw new Error("Missing provider reservation");
      }
      harness.providerBookings.set(reservation.id, {
        dotyposReservationId: reservation.dotyposReservationId,
        startsAt: Temporal.Instant.from(startsAt),
        endsAt: Temporal.Instant.from(endsAt),
      });

      const contract = {
        kind: "reservation" as const,
        id: reservation.id,
      };
      const quote = await harness.run(
        Effect.flatMap(WithdrawalRecording, (recording) =>
          recording.quote({ accountId, contract, locale: "en-US" })
        )
      );
      expect(quote.refundBasis).toEqual({ kind: "full" });

      const recorded = await harness.run(
        Effect.flatMap(WithdrawalRecording, (recording) =>
          recording.record({
            accountId,
            contract,
            locale: "en-US",
            refundTermsKey: quote.refundTermsKey,
          })
        )
      );
      expect(recorded.recorded).toBe(true);
      expect(harness.sectionCalls.at(-1)?.passPurchaseOrderId).toBeUndefined();

      // Right after recording, while cancellation has not run yet:
      // the booking is withdrawn, hidden from door-code access, and blocks operator cancellation.
      const [rowBeforeSettle] = await Effect.runPromise(
        db
          .select({ state: workspaceReservations.reservationState })
          .from(workspaceReservations)
          .where(eq(workspaceReservations.id, reservation.id))
      );
      expect(rowBeforeSettle?.state).toBe("confirmed");
      expect(
        await harness.run(
          Effect.flatMap(WorkspaceReservationRepository, (repo) =>
            repo.isWithdrawn(reservation.id)
          )
        )
      ).toBe(true);
      expect(
        await harness.run(
          Effect.flatMap(ReservationAccessService, (access) =>
            access.getAccess({ orderId: reservation.id, locale: "en-US" })
          )
        )
      ).toEqual({ state: "unavailable", reason: "reservation-state" });
      expect(
        await harness.run(
          Effect.flatMap(WorkspaceReservationRepository, (repo) =>
            repo.claimRequestedCancellation({
              id: reservation.id,
              cause: "operator",
              staleCancellingBefore: Temporal.Now.instant(),
            })
          )
        )
      ).toBeNull();

      // Duplicate submission answers the existing withdrawal without re-recording.
      const duplicate = await harness.run(
        Effect.flatMap(WithdrawalRecording, (recording) =>
          recording.record({ accountId, contract, locale: "en-US" })
        )
      );
      expect(duplicate.recorded).toBe(false);
      expect(duplicate.withdrawal.id).toBe(recorded.withdrawal.id);

      // Settlement attempt 1 fails during credit-note issuance:
      // booking cancellation and refund obligation commit first; withdrawal stays unsettled.
      harness.setFailInvoiceCancellation(true);
      await harness.run(
        Effect.flatMap(WithdrawalService, (service) =>
          service.settleRecorded({
            contract,
            receiptEmail: recorded.receiptEmail,
            submittedAt: recorded.withdrawal.submittedAt,
          })
        )
      );
      expect(harness.cancelledInDotypos).toEqual([
        reservation.dotyposReservationId,
      ]);
      const [resAfterFail] = await Effect.runPromise(
        db
          .select({
            state: workspaceReservations.reservationState,
            cause: workspaceReservations.cancellationCause,
          })
          .from(workspaceReservations)
          .where(eq(workspaceReservations.id, reservation.id))
      );
      expect(resAfterFail).toEqual({
        state: "cancelled",
        cause: "customer_withdrawal",
      });
      const [attemptAfterFail] = await Effect.runPromise(
        db
          .select({
            refundState: paymentAttempts.refundState,
            refundTargetValue: paymentAttempts.refundTargetValue,
          })
          .from(paymentAttempts)
          .where(eq(paymentAttempts.id, paymentAttemptId))
      );
      expect(attemptAfterFail).toEqual({
        refundState: "required",
        refundTargetValue: quote.paidAmount.value,
      });
      const unsettled = Option.getOrThrow(
        await harness.run(
          Effect.flatMap(WithdrawalRepository, (repo) =>
            repo.findByContract(contract)
          )
        )
      );
      expect(unsettled.settledAt).toBeNull();
      expect(unsettled.stepRetries.contract_cancellation.attempts).toBe(1);

      // Settlement retry succeeds: Dotypos is not called again, credit note is issued, withdrawal settles.
      harness.setFailInvoiceCancellation(false);
      const retried = Option.getOrThrow(
        await harness.run(
          Effect.flatMap(WithdrawalService, (service) =>
            service.settleNow(contract)
          )
        )
      );
      expect(retried.outcome).toBe("settled");
      expect(retried.withdrawal.settledAt).not.toBeNull();
      expect(harness.cancelledInDotypos).toHaveLength(1);

      const reloadedInvoice = await harness.run(
        Effect.flatMap(InvoiceRepository, (repo) => repo.findById(invoice.id))
      );
      expect(reloadedInvoice?.cancellation?.cause).toBe("customer_withdrawal");
      expect(reloadedInvoice?.partialCredits).toEqual([]);

      // Reverse lock order check: an operator-claimed reservation cannot be recorded as withdrawn.
      const operatorRes = await kit.issueReservationInvoice({
        serviceDate: futureDay,
      });
      const opDeliveredAt = Temporal.Now.instant().subtract({ hours: 2 });
      await Effect.runPromise(
        db
          .update(workspaceReservations)
          .set({
            authorAccountId: accountId,
            reservationState: "confirmed",
            paymentState: "paid",
            fulfillmentState: "fulfilled",
            reservationPurpose: "personal",
            activePaymentAttemptId: operatorRes.paymentAttemptId,
            paidAt: opDeliveredAt,
            fulfilledAt: opDeliveredAt,
          })
          .where(eq(workspaceReservations.id, operatorRes.reservation.id))
      );
      await Effect.runPromise(
        db.insert(legalEvidenceEvents).values({
          workspaceReservationId: operatorRes.reservation.id,
          documentKey: "termsAndConditions",
          documentPath: "/terms",
          documentHash: "synthetic-hash",
          hashAlgorithm: "sha256",
          accepted: true,
          acceptedAt: opDeliveredAt,
          locale: "en-US",
          source: "payment_submit",
          acknowledgements: { earlyPerformanceConsent: true },
        })
      );
      if (!operatorRes.reservation.dotyposReservationId) {
        throw new Error("Missing provider reservation");
      }
      harness.providerBookings.set(operatorRes.reservation.id, {
        dotyposReservationId: operatorRes.reservation.dotyposReservationId,
        startsAt: Temporal.Instant.from(startsAt),
        endsAt: Temporal.Instant.from(endsAt),
      });
      const opContract = {
        kind: "reservation" as const,
        id: operatorRes.reservation.id,
      };
      const opQuote = await harness.run(
        Effect.flatMap(WithdrawalRecording, (recording) =>
          recording.quote({ accountId, contract: opContract, locale: "en-US" })
        )
      );
      expect(
        await harness.run(
          Effect.flatMap(WorkspaceReservationRepository, (repo) =>
            repo.claimRequestedCancellation({
              id: operatorRes.reservation.id,
              cause: "operator",
              staleCancellingBefore: Temporal.Now.instant(),
            })
          )
        )
      ).not.toBeNull();
      const refused = await harness.run(
        Effect.flatMap(WithdrawalRecording, (recording) =>
          recording.record({
            accountId,
            contract: opContract,
            locale: "en-US",
            refundTermsKey: opQuote.refundTermsKey,
          })
        ).pipe(Effect.flip)
      );
      expect(refused).toMatchObject({
        _tag: "WithdrawalRefusedError",
        reason: "not_withdrawable",
      });
    });

    test("entry pack: holds passPurchaseOrderId, releases discounts, hides future booking door code before settlement, preserves bookingIntervals for partial refund, and retries to settled", async () => {
      const harness = makeHarness();
      const today = getWorkspaceDate(Temporal.Now.instant());
      const validFrom = addDays(today, -3);
      const validUntil = addDays(today, 57);
      const deliveredAt = Temporal.Now.instant().subtract({ hours: 48 });

      // 1. Full withdrawal with future booking + promotions + credit-note failure retry
      const fullPack = await kit.issuePassInvoice({
        product: "entry-pack",
        status: "active",
        validFrom,
        validUntil,
      });
      const { buyerAccountId, paymentAttemptId } =
        await preparePassForWithdrawal(fullPack.orderId, deliveredAt);
      const promotions = await redeemPassPromotions(database, {
        orderId: fullPack.orderId,
        paymentAttemptId,
        promotion: "voucher",
      });
      expect(await promotions.canUseInvitation()).toBe(false);

      const futureDate = addDays(today, 3);
      const futureInterval = getCoworkReservationInterval(
        "open-space",
        futureDate
      );
      const futureBooking = await Effect.runPromise(
        workspaceFixtures(db).reservation({
          author: buyerAccountId,
          at: deliveredAt,
          stage: {
            reservation: "confirmed",
            payment: "paid",
            fulfillment: "fulfilled",
          },
        })
      );
      await Effect.runPromise(
        db.insert(passEntryClaims).values({
          reservationId: futureBooking.id,
          passId: fullPack.orderId,
          date: futureDate,
          status: "consumed",
        })
      );
      await Effect.runPromise(
        db.insert(reservationAccessGrants).values({
          workspaceReservationId: futureBooking.id,
          deviceId: IgloohomeDeviceIdSchema.make("synthetic-keypad"),
          state: "issued",
          providerCredentialId: IgloohomePinIdSchema.make(randomUUID()),
          accessCode: AlgoPinSchema.make("3344556"),
          issuedAt: deliveredAt,
          accessStartsAt: Temporal.Instant.from(futureInterval.startsAt),
          accessEndsAt: Temporal.Instant.from(futureInterval.endsAt),
        })
      );
      if (!futureBooking.dotyposReservationId) {
        throw new Error("Missing provider reservation");
      }
      harness.providerBookings.set(futureBooking.id, {
        dotyposReservationId: futureBooking.dotyposReservationId,
        startsAt: Temporal.Instant.from(futureInterval.startsAt),
        endsAt: Temporal.Instant.from(futureInterval.endsAt),
      });

      const fullContract = {
        kind: "entry-pack" as const,
        id: fullPack.orderId,
      };
      const fullQuote = await harness.run(
        Effect.flatMap(WithdrawalRecording, (recording) =>
          recording.quote({
            accountId: buyerAccountId,
            contract: fullContract,
            locale: "en-US",
          })
        )
      );
      expect(fullQuote.refundBasis).toEqual({ kind: "full" });

      const fullRecorded = await harness.run(
        Effect.flatMap(WithdrawalRecording, (recording) =>
          recording.record({
            accountId: buyerAccountId,
            contract: fullContract,
            locale: "en-US",
            refundTermsKey: fullQuote.refundTermsKey,
          })
        )
      );
      expect(fullRecorded.recorded).toBe(true);
      // Entry pack recording coordinates on the account + passPurchase section.
      expect(harness.sectionCalls.at(-1)?.passPurchaseOrderId).toBe(
        fullPack.orderId
      );

      // Atomically committed with recording: pass withdrawn, refund marked, discounts released.
      const [packAfterRecord] = await Effect.runPromise(
        db
          .select({ status: passPurchases.status })
          .from(passPurchases)
          .where(eq(passPurchases.id, fullPack.orderId))
      );
      expect(packAfterRecord?.status).toBe("withdrawn");
      const [attemptAfterRecord] = await Effect.runPromise(
        db
          .select({
            refundState: paymentAttempts.refundState,
            refundTargetValue: paymentAttempts.refundTargetValue,
          })
          .from(paymentAttempts)
          .where(eq(paymentAttempts.id, paymentAttemptId))
      );
      expect(attemptAfterRecord).toEqual({
        refundState: "required",
        refundTargetValue: fullQuote.paidAmount.value,
      });
      expect(await promotions.claims()).toEqual([
        {
          state: "released",
          releaseReason: "customer_withdrawal",
          releasedAt: expect.any(String),
        },
        {
          state: "released",
          releaseReason: "customer_withdrawal",
          releasedAt: expect.any(String),
        },
      ]);
      expect(await promotions.canUseInvitation()).toBe(true);

      // Right after recording, before settlement cancels the future booking:
      // future redeemed booking is withdrawn and refuses door-code access.
      expect(
        await harness.run(
          Effect.flatMap(WorkspaceReservationRepository, (repo) =>
            repo.isWithdrawn(futureBooking.id)
          )
        )
      ).toBe(true);
      expect(
        await harness.run(
          Effect.flatMap(ReservationAccessService, (access) =>
            access.getAccess({ orderId: futureBooking.id, locale: "en-US" })
          )
        )
      ).toEqual({ state: "unavailable", reason: "reservation-state" });

      // Settlement attempt 1 fails during credit-note issuance:
      // future booking cancellation and claim release commit before credit note.
      // The backend and the website both settle what was just recorded.
      harness.setFailInvoiceCancellation(true);
      const settleFull = () =>
        harness.run(
          Effect.flatMap(WithdrawalService, (service) =>
            service.settleRecorded({
              contract: fullContract,
              receiptEmail: fullRecorded.receiptEmail,
              submittedAt: fullRecorded.withdrawal.submittedAt,
            })
          )
        );
      await Promise.all([settleFull(), settleFull()]);
      // A website that is told late leaves the rest to the scheduled retry.
      await settleFull();
      expect(harness.cancelledInDotypos).toEqual([
        futureBooking.dotyposReservationId,
      ]);
      const [claimAfterFail] = await Effect.runPromise(
        db
          .select({ status: passEntryClaims.status })
          .from(passEntryClaims)
          .where(eq(passEntryClaims.reservationId, futureBooking.id))
      );
      expect(claimAfterFail?.status).toBe("released");
      const [bookingAfterFail] = await Effect.runPromise(
        db
          .select({
            state: workspaceReservations.reservationState,
            cause: workspaceReservations.cancellationCause,
          })
          .from(workspaceReservations)
          .where(eq(workspaceReservations.id, futureBooking.id))
      );
      expect(bookingAfterFail).toEqual({
        state: "cancelled",
        cause: "customer_withdrawal",
      });
      const unsettledPack = Option.getOrThrow(
        await harness.run(
          Effect.flatMap(WithdrawalRepository, (repo) =>
            repo.findByContract(fullContract)
          )
        )
      );
      expect(unsettledPack.settledAt).toBeNull();

      // Retry settles pass credit note and stamps settledAt.
      harness.setFailInvoiceCancellation(false);
      const settledPack = Option.getOrThrow(
        await harness.run(
          Effect.flatMap(WithdrawalService, (service) =>
            service.settleNow(fullContract)
          )
        )
      );
      expect(settledPack.outcome).toBe("settled");
      expect(settledPack.withdrawal.settledAt).not.toBeNull();
      const reloadedFullInvoice = await harness.run(
        Effect.flatMap(InvoiceRepository, (repo) => repo.findById(fullPack.id))
      );
      expect(reloadedFullInvoice?.cancellation?.cause).toBe(
        "customer_withdrawal"
      );

      // 2. Partial withdrawal where past consumed booking has no access grant:
      // bookingIntervals from ReservationBookingDetails must flow through recording intact.
      const partialPack = await kit.issuePassInvoice({
        product: "entry-pack",
        status: "active",
        validFrom,
        validUntil,
      });
      const partialSetup = await preparePassForWithdrawal(
        partialPack.orderId,
        deliveredAt
      );
      const pastDate = addDays(today, -1);
      const pastInterval = getCoworkReservationInterval("open-space", pastDate);
      const pastBooking = await Effect.runPromise(
        workspaceFixtures(db).reservation({
          author: partialSetup.buyerAccountId,
          at: deliveredAt,
          stage: {
            reservation: "confirmed",
            payment: "paid",
            fulfillment: "fulfilled",
          },
        })
      );
      await Effect.runPromise(
        db.insert(passEntryClaims).values({
          reservationId: pastBooking.id,
          passId: partialPack.orderId,
          date: pastDate,
          status: "consumed",
        })
      );
      if (!pastBooking.dotyposReservationId) {
        throw new Error("Missing provider reservation");
      }
      harness.providerBookings.set(pastBooking.id, {
        dotyposReservationId: pastBooking.dotyposReservationId,
        startsAt: Temporal.Instant.from(pastInterval.startsAt),
        endsAt: Temporal.Instant.from(pastInterval.endsAt),
      });

      const partialContract = {
        kind: "entry-pack" as const,
        id: partialPack.orderId,
      };
      const partialQuote = await harness.run(
        Effect.flatMap(WithdrawalRecording, (recording) =>
          recording.quote({
            accountId: partialSetup.buyerAccountId,
            contract: partialContract,
            locale: "en-US",
          })
        )
      );
      expect(partialQuote.refundBasis).toEqual({
        kind: "partial",
        unit: "entry",
        unstarted: 4,
        total: 5,
      });
      expect(partialQuote.refundAmount.value).toBe(280_000);

      const partialRecorded = await harness.run(
        Effect.flatMap(WithdrawalRecording, (recording) =>
          recording.record({
            accountId: partialSetup.buyerAccountId,
            contract: partialContract,
            locale: "en-US",
            refundTermsKey: partialQuote.refundTermsKey,
          })
        )
      );
      expect(partialRecorded.recorded).toBe(true);
      const settlePartial = () =>
        harness.run(
          Effect.flatMap(WithdrawalService, (service) =>
            service.settleRecorded({
              contract: partialContract,
              receiptEmail: partialRecorded.receiptEmail,
              submittedAt: partialRecorded.withdrawal.submittedAt,
            })
          )
        );
      await Promise.all([settlePartial(), settlePartial()]);
      const [partialAttempt] = await Effect.runPromise(
        db
          .select({
            refundState: paymentAttempts.refundState,
            refundTargetValue: paymentAttempts.refundTargetValue,
          })
          .from(paymentAttempts)
          .where(eq(paymentAttempts.id, partialSetup.paymentAttemptId))
      );
      expect(partialAttempt).toEqual({
        refundState: "required",
        refundTargetValue: partialQuote.refundAmount.value,
      });
      const reloadedPartialInvoice = await harness.run(
        Effect.flatMap(InvoiceRepository, (repo) =>
          repo.findById(partialPack.id)
        )
      );
      expect(reloadedPartialInvoice?.cancellation).toBeNull();
      expect(reloadedPartialInvoice?.partialCredits).toHaveLength(1);
      expect(reloadedPartialInvoice?.partialCredits[0]?.creditedAmount).toBe(
        "2800.00"
      );

      // 3. Pending pass change blocks recording under lock.
      const blockedPack = await kit.issuePassInvoice({
        product: "entry-pack",
        status: "active",
        validFrom,
        validUntil,
      });
      const blockedSetup = await preparePassForWithdrawal(
        blockedPack.orderId,
        deliveredAt
      );
      const blockedContract = {
        kind: "entry-pack" as const,
        id: blockedPack.orderId,
      };
      const blockedQuote = await harness.run(
        Effect.flatMap(WithdrawalRecording, (recording) =>
          recording.quote({
            accountId: blockedSetup.buyerAccountId,
            contract: blockedContract,
            locale: "en-US",
          })
        )
      );
      await pool.query(
        `insert into pass_administration_changes (
           request_id, pass_id, actor_account_id, actor_account_email, reason, change, requested_at
         ) values ($1, $2, $3, $4, $5, $6::jsonb, $7)`,
        [
          randomUUID(),
          blockedPack.orderId,
          blockedSetup.buyerAccountId,
          testEmailAddress("admin-char"),
          "Synthetic pending pass change",
          JSON.stringify({ _tag: "CancelPass", refundAmountValue: 0 }),
          Temporal.Now.instant().toString(),
        ]
      );
      const blockedError = await harness.run(
        Effect.flatMap(WithdrawalRecording, (recording) =>
          recording.record({
            accountId: blockedSetup.buyerAccountId,
            contract: blockedContract,
            locale: "en-US",
            refundTermsKey: blockedQuote.refundTermsKey,
          })
        ).pipe(Effect.flip)
      );
      expect(blockedError).toMatchObject({
        _tag: "WithdrawalRefusedError",
        reason: "not_withdrawable",
      });
    });

    test("unlimited pass: ends renewal agreement, releases discounts, commits refund before credit note, waits for day release, and retries to settled", async () => {
      const harness = makeHarness();
      const today = getWorkspaceDate(Temporal.Now.instant());
      const validFrom = addDays(today, 3);
      const validUntil = addDays(today, 33);
      const deliveredAt = Temporal.Now.instant().subtract({ hours: 2 });

      const pass = await kit.issuePassInvoice({
        product: "unlimited",
        status: "active",
        validFrom,
        validUntil,
      });
      const { buyerAccountId, paymentAttemptId } =
        await preparePassForWithdrawal(pass.orderId, deliveredAt);

      await Effect.runPromise(
        db.insert(unlimitedRenewalAgreements).values({
          acceptedAttemptId: paymentAttemptId,
          accountId: buyerAccountId,
          currentPassId: pass.orderId,
          providerContractId: NexiContractIdSchema.make(
            `ur${randomUUID().replaceAll("-", "").slice(0, 12)}`
          ),
          nextRenewalOn: addDays(today, 32),
          amountValue: 350_000,
          amountExponent: 2,
          currency: "CZK",
          termsPath: "/en-US/terms-and-conditions#section-16",
          termsHash: "a".repeat(64),
          quoteFingerprint: "b".repeat(64),
          acceptedAt: deliveredAt,
        })
      );
      const promotions = await redeemPassPromotions(database, {
        orderId: pass.orderId,
        paymentAttemptId,
        promotion: "discount",
      });
      expect(await promotions.canUseInvitation()).toBe(false);

      // Seed one confirmed pass day on or after cutoff so initial settlement waits for day release.
      await pool.query(
        `insert into workspace_reservations (
           checkout_attempt_key, dotypos_customer_id, dotypos_reservation_id,
           author_account_id, reservation_state, payment_state, fulfillment_state,
           reservation_details, locale, pass_id, service_date, pass_day_table_id,
           paid_at, fulfilled_at)
         values (uuid_generate_v7(), $1, uuid_generate_v7()::text, $2,
           'confirmed', 'paid', 'fulfilled', '{}', 'en-US', $3, $4::date, '9', $5, $5)`,
        [
          promotions.customer,
          buyerAccountId,
          pass.orderId,
          validFrom,
          deliveredAt.toString(),
        ]
      );

      const contract = {
        kind: "unlimited-pass" as const,
        id: pass.orderId,
      };
      const quote = await harness.run(
        Effect.flatMap(WithdrawalRecording, (recording) =>
          recording.quote({
            accountId: buyerAccountId,
            contract,
            locale: "en-US",
          })
        )
      );
      expect(quote.refundBasis).toEqual({ kind: "full" });

      const recorded = await harness.run(
        Effect.flatMap(WithdrawalRecording, (recording) =>
          recording.record({
            accountId: buyerAccountId,
            contract,
            locale: "en-US",
            refundTermsKey: quote.refundTermsKey,
          })
        )
      );
      expect(recorded.recorded).toBe(true);
      expect(harness.sectionCalls.at(-1)?.passPurchaseOrderId).toBeUndefined();

      // Atomically committed with recording: pass status + cutoff, renewal ended,
      // refund marked, and discounts released.
      const [passAfterRecord] = await Effect.runPromise(
        db
          .select({
            status: passPurchases.status,
            accessEndsOn: passPurchases.accessEndsOn,
          })
          .from(passPurchases)
          .where(eq(passPurchases.id, pass.orderId))
      );
      expect(passAfterRecord).toEqual({
        status: "withdrawn",
        accessEndsOn: validFrom,
      });
      const [agreementAfterRecord] = await Effect.runPromise(
        db
          .select({
            endedAt: unlimitedRenewalAgreements.endedAt,
            endReason: unlimitedRenewalAgreements.endReason,
          })
          .from(unlimitedRenewalAgreements)
          .where(
            eq(unlimitedRenewalAgreements.acceptedAttemptId, paymentAttemptId)
          )
      );
      expect(agreementAfterRecord?.endedAt).not.toBeNull();
      expect(agreementAfterRecord?.endReason).toBe("withdrawn");
      const [attemptAfterRecord] = await Effect.runPromise(
        db
          .select({
            refundState: paymentAttempts.refundState,
            refundTargetValue: paymentAttempts.refundTargetValue,
          })
          .from(paymentAttempts)
          .where(eq(paymentAttempts.id, paymentAttemptId))
      );
      expect(attemptAfterRecord).toEqual({
        refundState: "required",
        refundTargetValue: quote.paidAmount.value,
      });
      expect(await promotions.claims()).toEqual([
        {
          state: "released",
          releaseReason: "customer_withdrawal",
          releasedAt: expect.any(String),
        },
        {
          state: "released",
          releaseReason: "customer_withdrawal",
          releasedAt: expect.any(String),
        },
      ]);
      expect(await promotions.canUseInvitation()).toBe(true);

      // First settlement waits because pass day has not been released yet.
      await harness.run(
        Effect.flatMap(WithdrawalService, (service) =>
          service.settleRecorded({
            contract,
            receiptEmail: recorded.receiptEmail,
            submittedAt: recorded.withdrawal.submittedAt,
          })
        )
      );
      const pendingRelease = Option.getOrThrow(
        await harness.run(
          Effect.flatMap(WithdrawalRepository, (repo) =>
            repo.findByContract(contract)
          )
        )
      );
      expect(pendingRelease.settledAt).toBeNull();
      expect(pendingRelease.stepRetries.contract_cancellation.failureCode).toBe(
        "unlimited_pass_release_pending"
      );

      // Once pass day is released, credit-note failure still keeps withdrawal unsettled
      // while pass withdrawal, renewal end, discount release, and refund remain committed.
      await pool.query(
        "update workspace_reservations set reservation_state = 'cancelled' where pass_id = $1",
        [pass.orderId]
      );
      harness.setFailInvoiceCancellation(true);
      const failedCreditNote = Option.getOrThrow(
        await harness.run(
          Effect.flatMap(WithdrawalService, (service) =>
            service.settleNow(contract)
          )
        )
      );
      expect(failedCreditNote.outcome).toBe("failed");
      expect(failedCreditNote.withdrawal.settledAt).toBeNull();

      // Retry creates the full credit note once and settles the withdrawal.
      harness.setFailInvoiceCancellation(false);
      const settled = Option.getOrThrow(
        await harness.run(
          Effect.flatMap(WithdrawalService, (service) =>
            service.settleNow(contract)
          )
        )
      );
      expect(settled.outcome).toBe("settled");
      expect(settled.withdrawal.settledAt).not.toBeNull();

      const reloadedInvoice = await harness.run(
        Effect.flatMap(InvoiceRepository, (repo) => repo.findById(pass.id))
      );
      expect(reloadedInvoice?.cancellation?.cause).toBe("customer_withdrawal");
      expect(reloadedInvoice?.partialCredits).toEqual([]);

      // Pending pass change refuses recording under lock.
      const blockedPass = await kit.issuePassInvoice({
        product: "unlimited",
        status: "active",
        validFrom,
        validUntil,
      });
      const blockedSetup = await preparePassForWithdrawal(
        blockedPass.orderId,
        deliveredAt
      );
      const blockedContract = {
        kind: "unlimited-pass" as const,
        id: blockedPass.orderId,
      };
      const blockedQuote = await harness.run(
        Effect.flatMap(WithdrawalRecording, (recording) =>
          recording.quote({
            accountId: blockedSetup.buyerAccountId,
            contract: blockedContract,
            locale: "en-US",
          })
        )
      );
      await pool.query(
        `insert into pass_administration_changes (
           request_id, pass_id, actor_account_id, actor_account_email, reason, change, requested_at
         ) values ($1, $2, $3, $4, $5, $6::jsonb, $7)`,
        [
          randomUUID(),
          blockedPass.orderId,
          blockedSetup.buyerAccountId,
          testEmailAddress("admin-char"),
          "Synthetic pending pass change",
          JSON.stringify({ _tag: "CancelPass", refundAmountValue: 0 }),
          Temporal.Now.instant().toString(),
        ]
      );
      const blockedError = await harness.run(
        Effect.flatMap(WithdrawalRecording, (recording) =>
          recording.record({
            accountId: blockedSetup.buyerAccountId,
            contract: blockedContract,
            locale: "en-US",
            refundTermsKey: blockedQuote.refundTermsKey,
          })
        ).pipe(Effect.flip)
      );
      expect(blockedError).toMatchObject({
        _tag: "WithdrawalRefusedError",
        reason: "not_withdrawable",
      });
    });
  }
);

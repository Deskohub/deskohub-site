import { DotyposService } from "@deskohub/dotypos";
import { EmailConfigTag, EmailServiceTag } from "@deskohub/email";
import type { OrderId } from "@deskohub/workspace-domain/features/order/order";
import { getEntryPackEndDate } from "@deskohub/workspace-domain/features/passes/pass-offer";
import { getUnlimitedPassEndDate } from "@deskohub/workspace-domain/features/passes/unlimited-pass";
import { currentInstant } from "@deskohub/workspace-domain/shared/utils/temporal";
import {
  and,
  eq,
  gt,
  inArray,
  isNotNull,
  isNull,
  lte,
  ne,
  or,
  sql,
} from "drizzle-orm";
import { Context, Effect, Option, Result } from "effect";
import { WorkspaceDatabase } from "../../../db/database.service";
import { WorkspaceDatabaseAdvisoryLock } from "../../../db/postgres-advisory-lock";
import {
  contractWithdrawals,
  entryPackGiftInvitations,
  orders,
  passAdministrationChanges,
  passPurchases,
  paymentAttempts,
  unlimitedRenewalAgreements,
} from "../../../db/schema";
import { WorkspaceLockSections } from "../../../db/workspace-locks";
import { SealedStateKeys } from "../../../shared/sealed-state-keys.service";
import { findPurchaseLoginEmail } from "../../account/backend/customer-account-by-email";
import { CustomerAccountSections } from "../../account/backend/customer-account-sections";
import { AccountingDocumentSnapshots } from "../../accounting/accounting-document-snapshots";
import { InvoiceEmailDeliveryService } from "../../accounting/backend/invoice-email-delivery.service";
import { InvoiceRepository } from "../../accounting/invoice.repository";
import { InvoiceCancellationService } from "../../accounting/invoice-cancellation.service";
import { InvoiceEmailDeliveryRepository } from "../../accounting/invoice-email-delivery.repository";
import { lifecycleStateError } from "../../checkout/backend/repositories/payment-lifecycle-state";
import { passContractKinds } from "../../withdrawal/backend/withdrawn-contracts";
import { recordConfirmationInvitationState } from "./entry-pack-gift";
import { deliverPendingEntryPackInvitation } from "./entry-pack-gift-delivery";
import { sendEntryPackPurchaseEmail } from "./entry-pack-purchase-email";
import {
  canConfirmUnlimitedPass,
  settlePassPurchase,
} from "./entry-pack-settlement";
import { readPassEarlyPerformanceConsent } from "./pass-withdrawal-payment";
import { confirmUnlimitedPassDays } from "./unlimited-pass-holds";

type AttemptRow = typeof paymentAttempts.$inferSelect;

const paymentError = (orderId: OrderId, message: string) =>
  lifecycleStateError(
    "entryPackPayment",
    { type: "orderId", id: orderId },
    message
  );

/**
 * Pass-purchase fulfillment: the Unlimited days, the gift invitation, and the
 * buyer's receipt and invoice. It runs where the emails and invoices render.
 */
export const makePassPurchaseFulfillment = Effect.gen(function* () {
  const { db, transaction } = yield* WorkspaceDatabase;
  const advisoryLock = yield* WorkspaceDatabaseAdvisoryLock;
  const dotypos = yield* Effect.serviceOption(DotyposService);
  const customerAccounts = yield* CustomerAccountSections;
  const email = yield* EmailServiceTag;
  const emailConfig = yield* EmailConfigTag;
  const snapshots = yield* AccountingDocumentSnapshots;
  const invoices = yield* InvoiceRepository;
  const invoiceDelivery = yield* InvoiceEmailDeliveryService;
  const invoiceDeliveryLedger = yield* InvoiceEmailDeliveryRepository;
  const invoiceCancellations = yield* Effect.serviceOption(
    InvoiceCancellationService
  );
  const services = Context.make(WorkspaceDatabase, { db, transaction });
  const sendingServices = services.pipe(
    Context.add(EmailServiceTag, email),
    Context.add(EmailConfigTag, emailConfig),
    Context.add(AccountingDocumentSnapshots, snapshots)
  );

  const readOrder = (orderId: OrderId) =>
    db
      .select()
      .from(orders)
      .where(and(eq(orders.id, orderId), eq(orders.kind, "pass-purchase")));
  const readAttempt = (orderId: OrderId, id: AttemptRow["id"]) =>
    db
      .select()
      .from(paymentAttempts)
      .where(
        and(eq(paymentAttempts.orderId, orderId), eq(paymentAttempts.id, id))
      );

  const findReceiptHolder = Effect.fn("passPurchase.findReceiptHolder")(
    function* (purchase: typeof passPurchases.$inferSelect) {
      if (purchase.holderVersion === 0) return purchase.holderAccountId;
      const [original] = yield* db
        .select({ change: passAdministrationChanges.change })
        .from(passAdministrationChanges)
        .where(
          and(
            eq(passAdministrationChanges.passId, purchase.id),
            isNotNull(passAdministrationChanges.completedAt),
            sql`${passAdministrationChanges.change}->>'_tag' = 'reassign'`,
            sql`${passAdministrationChanges.change}->>'expectedHolderVersion' = '0'`
          )
        )
        .orderBy(
          passAdministrationChanges.requestedAt,
          passAdministrationChanges.requestId
        )
        .limit(1);
      if (original?.change._tag !== "reassign") {
        return yield* paymentError(
          purchase.id,
          "Pass purchase has no original holder change."
        );
      }
      return original.change.expectedHolderAccountId;
    }
  );

  const fulfillBuyer = Effect.fn("entryPack.fulfillBuyer")(
    function* (orderId: OrderId) {
      const [paid] = yield* db
        .select({ order: orders, purchase: passPurchases })
        .from(orders)
        .innerJoin(passPurchases, eq(orders.id, passPurchases.id))
        .where(and(eq(orders.id, orderId), eq(orders.paymentState, "paid")));
      if (!paid) return;
      const {
        purchase,
        order: { paidAt, activePaymentAttemptId, fulfillmentState },
      } = paid;
      if (!paidAt || !activePaymentAttemptId)
        return yield* paymentError(
          orderId,
          "Paid Entry pack has no active payment attempt."
        );
      if (
        fulfillmentState !== "not_started" &&
        fulfillmentState !== "awaiting_delivery"
      ) {
        return;
      }
      if (purchase.product === "unlimited" && purchase.status === "cancelled") {
        const [attempt] = yield* readAttempt(orderId, activePaymentAttemptId);
        if (attempt?.state !== "paid")
          return yield* paymentError(
            orderId,
            "Cancelled Unlimited pass has no active paid attempt."
          );
      }
      const attemptIsActive = and(
        eq(orders.id, orderId),
        eq(orders.paymentState, "paid"),
        eq(orders.activePaymentAttemptId, activePaymentAttemptId)
      );
      const confirmation = yield* Effect.gen(function* () {
        if (fulfillmentState !== "not_started") return;
        const snapshot = yield* snapshots.findPassPurchase(
          activePaymentAttemptId
        );
        if (!snapshot) {
          return yield* paymentError(
            orderId,
            "Paid Entry pack has no accounting snapshot."
          );
        }
        const buyer = yield* findPurchaseLoginEmail(
          purchase.buyerAccountId
        ).pipe(Effect.provide(services));
        if (buyer) {
          const holderAccountId = yield* findReceiptHolder(purchase);
          const gift = purchase.buyerAccountId !== holderAccountId;
          const holderEmail = gift
            ? ((yield* findPurchaseLoginEmail(holderAccountId).pipe(
                Effect.provide(services)
              )) ?? null)
            : null;
          const invitationSent = gift
            ? yield* recordConfirmationInvitationState(orderId).pipe(
                Effect.provide(services)
              )
            : false;
          const validFrom = snapshot.serviceDate;
          const validUntil =
            snapshot.product.kind === "unlimited"
              ? getUnlimitedPassEndDate(validFrom)
              : getEntryPackEndDate(validFrom, snapshot.product.size);
          const earlyStartRequested =
            (yield* readPassEarlyPerformanceConsent(db, orderId)) === true;
          const [renewal] = purchase.renewalAgreementId
            ? yield* db
                .select({
                  termsHash: unlimitedRenewalAgreements.termsHash,
                  acceptedAt: unlimitedRenewalAgreements.acceptedAt,
                  value: unlimitedRenewalAgreements.amountValue,
                  exponent: unlimitedRenewalAgreements.amountExponent,
                  currency: unlimitedRenewalAgreements.currency,
                })
                .from(unlimitedRenewalAgreements)
                .where(
                  and(
                    eq(
                      unlimitedRenewalAgreements.id,
                      purchase.renewalAgreementId
                    ),
                    // Turned off while its charge was under way, it renews no
                    // more. A retried email has to say the same, so a later
                    // stop doesn't change it.
                    or(
                      isNull(unlimitedRenewalAgreements.endedAt),
                      gt(unlimitedRenewalAgreements.endedAt, paidAt)
                    )
                  )
                )
            : [];
          yield* sendEntryPackPurchaseEmail({
            renewal: renewal && { ...renewal, nextRenewalOn: validUntil },
            purchase: { ...purchase, holderAccountId, validFrom, validUntil },
            price: snapshot,
            paymentAttemptId: activePaymentAttemptId,
            buyer: { email: buyer },
            holderEmail,
            gift,
            invitationSent,
            paidAt,
            invoiceRequested: snapshot.billing.invoice !== "none",
            earlyStartRequested,
          }).pipe(Effect.provide(sendingServices));
        }
        // Confirmation settled. Any remaining work belongs to the invoice ledger.
        yield* db
          .update(orders)
          .set({
            fulfillmentState: "awaiting_delivery",
            updatedAt: yield* currentInstant,
          })
          .where(
            and(attemptIsActive, eq(orders.fulfillmentState, "not_started"))
          );
      }).pipe(Effect.result);
      const invoicing = yield* Effect.gen(function* () {
        const invoiceId = yield* invoices.issueEntryPack({
          orderId,
          paymentAttemptId: activePaymentAttemptId,
        });
        if (!invoiceId) return true;
        const delivery = yield* invoiceDelivery.deliverByInvoiceId({
          invoiceId,
        });
        // If a partial withdrawal was recorded while pass invoicing was
        // delayed, issue its partial credit note now that the invoice exists.
        // Never mark the order fulfilled if credit-note reconciliation fails so
        // `reconcilePassPurchases` retries until the credit note exists.
        let withdrawalCreditNoteReconciled = true;
        if (Option.isSome(invoiceCancellations)) {
          const [recordedWithdrawal] = yield* db
            .select({
              id: contractWithdrawals.id,
              accountId: contractWithdrawals.customerAccountId,
              submittedAt: contractWithdrawals.submittedAt,
              refundAmountValue: contractWithdrawals.refundAmountValue,
              amountExponent: contractWithdrawals.amountExponent,
              refundUnit: contractWithdrawals.refundUnit,
            })
            .from(contractWithdrawals)
            .where(
              and(
                inArray(contractWithdrawals.contractKind, [
                  ...passContractKinds,
                ]),
                eq(contractWithdrawals.contractId, orderId)
              )
            )
            .limit(1);
          if (recordedWithdrawal) {
            withdrawalCreditNoteReconciled = yield* invoiceCancellations.value
              .reconcileForPassWithdrawal({
                orderId,
                withdrawalId: recordedWithdrawal.id,
                accountId: recordedWithdrawal.accountId,
                refundAmount: {
                  value: recordedWithdrawal.refundAmountValue,
                  exponent: recordedWithdrawal.amountExponent,
                },
                isFullWithdrawal: recordedWithdrawal.refundUnit === null,
                submittedAt: recordedWithdrawal.submittedAt,
              })
              .pipe(
                Effect.as(true),
                Effect.catch((error) =>
                  Effect.logWarning(
                    "Pass withdrawal credit note reconciliation failed after late invoicing",
                    { orderId, invoiceId, code: error.code }
                  ).pipe(Effect.as(false))
                )
              );
          }
        }
        if (!withdrawalCreditNoteReconciled) return false;
        if (delivery.status === "cancelled") return true;
        const ledger = (yield* invoiceDeliveryLedger.status([invoiceId])).get(
          invoiceId
        );
        return (
          ledger?.sentTo.includes("customer") === true &&
          ledger.sentTo.includes("internal")
        );
      }).pipe(Effect.result);
      if (Result.isFailure(confirmation))
        return yield* Effect.fail(confirmation.failure);
      if (Result.isFailure(invoicing))
        return yield* Effect.fail(invoicing.failure);
      if (!invoicing.success) return;
      const now = yield* currentInstant;
      yield* db
        .update(orders)
        .set({
          fulfillmentState: "fulfilled",
          fulfilledAt: now,
          updatedAt: now,
        })
        .where(
          and(attemptIsActive, eq(orders.fulfillmentState, "awaiting_delivery"))
        );
    },
    (effect, orderId) =>
      effect.pipe(
        WorkspaceLockSections.passPurchaseFulfillment(orderId),
        Effect.provideService(WorkspaceDatabaseAdvisoryLock, advisoryLock)
      )
  );

  const fulfillGift = Effect.fn("entryPack.fulfillGift")(function* (
    orderId: OrderId
  ) {
    const [target] = yield* db
      .select({
        generation: entryPackGiftInvitations.generation,
        holderAccountId: passPurchases.holderAccountId,
        paymentAttemptId: orders.activePaymentAttemptId,
        paymentState: orders.paymentState,
      })
      .from(entryPackGiftInvitations)
      .innerJoin(
        passPurchases,
        eq(passPurchases.id, entryPackGiftInvitations.orderId)
      )
      .innerJoin(orders, eq(orders.id, passPurchases.id))
      .where(
        and(
          eq(orders.id, orderId),
          inArray(orders.paymentState, ["paid", "complimentary"]),
          eq(
            entryPackGiftInvitations.holderAccountId,
            passPurchases.holderAccountId
          ),
          ne(passPurchases.buyerAccountId, passPurchases.holderAccountId),
          lte(entryPackGiftInvitations.nextAttemptAt, yield* currentInstant)
        )
      );
    if (
      !target ||
      (!target.paymentAttemptId && target.paymentState !== "complimentary")
    )
      return;

    // Account deletion takes this same section. Acquire it before the order
    // section, and release it before the buyer's independent fulfillment.
    yield* customerAccounts
      .withActiveAccount(
        target.holderAccountId,
        deliverPendingEntryPackInvitation(orderId, target).pipe(
          Effect.provide(sendingServices),
          Effect.provide(SealedStateKeys.Default),
          Effect.timeout("10 seconds")
        ),
        { recheck: "active", passPurchaseOrderId: orderId }
      )
      .pipe(
        Effect.catchTag("CustomerAccountAccessError", (failure) =>
          failure.reason === "unauthenticated" ||
          failure.linkReason === "deletion-requested"
            ? db
                .update(entryPackGiftInvitations)
                .set({ nextAttemptAt: null })
                .where(
                  and(
                    eq(entryPackGiftInvitations.orderId, orderId),
                    eq(entryPackGiftInvitations.generation, target.generation),
                    eq(
                      entryPackGiftInvitations.holderAccountId,
                      target.holderAccountId
                    )
                  )
                )
                .pipe(Effect.asVoid)
            : Effect.logWarning("Entry pack gift holder could not be rechecked")
        )
      );
  });

  const fulfillUnlimited = Effect.fn("unlimitedPass.fulfillDays")(
    function* (orderId: OrderId) {
      const [purchase] = yield* db
        .select()
        .from(passPurchases)
        .where(eq(passPurchases.id, orderId));
      if (
        purchase?.product !== "unlimited" ||
        purchase.status === "active" ||
        purchase.status === "withdrawn"
      )
        return "buyer-and-gift" as const;
      if (purchase.status === "cancelled") {
        // Stop holder retries and keep the buyer's original receipt details.
        yield* db
          .update(entryPackGiftInvitations)
          .set({ nextAttemptAt: null })
          .where(
            and(
              eq(entryPackGiftInvitations.orderId, orderId),
              isNotNull(entryPackGiftInvitations.nextAttemptAt)
            )
          );
        return "buyer-only" as const;
      }
      if (purchase.status !== "pending_payment") return "blocked" as const;
      const [order] = yield* readOrder(orderId);
      if (order?.paymentState !== "paid" || !order.activePaymentAttemptId)
        return "blocked" as const;
      const attemptId = order.activePaymentAttemptId;
      if (!(yield* canConfirmUnlimitedPass(orderId, attemptId)))
        return "blocked" as const;
      if (Option.isNone(dotypos))
        return yield* paymentError(
          orderId,
          "Pass day provider is unavailable."
        );
      const confirmation = yield* confirmUnlimitedPassDays(purchase).pipe(
        Effect.provideService(DotyposService, dotypos.value),
        Effect.result
      );
      if (Result.isFailure(confirmation)) {
        const cause = confirmation.failure;
        const rejected =
          cause._tag === "DotyposReservationCancelledError" ||
          (cause._tag === "DotyposRejected" && cause.reason === "not-found") ||
          (cause._tag === "UnlimitedPassHoldsUnavailable" &&
            cause.reason === "changed");
        if (!(yield* canConfirmUnlimitedPass(orderId, attemptId, rejected)))
          return "blocked" as const;
        return yield* paymentError(
          orderId,
          "Unlimited pass day confirmation needs reconciliation."
        );
      }
      return (yield* settlePassPurchase(orderId, attemptId)) === undefined
        ? ("blocked" as const)
        : ("buyer-and-gift" as const);
    },
    (effect, orderId) =>
      effect.pipe(
        WorkspaceLockSections.passPurchaseFulfillment(orderId),
        Effect.provideService(WorkspaceDatabaseAdvisoryLock, advisoryLock),
        Effect.provide(services)
      )
  );

  const fulfill = Effect.fn("passPurchase.fulfill")(function* (
    orderId: OrderId
  ) {
    const next = yield* fulfillUnlimited(orderId);
    if (next === "blocked") return;
    yield* fulfillGift(orderId).pipe(
      Effect.when(Effect.succeed(next === "buyer-and-gift")),
      Effect.catch((cause) =>
        Effect.logWarning("Entry pack gift fulfillment could not complete", {
          cause,
        })
      )
    );
    yield* fulfillBuyer(orderId);
  });

  return fulfill;
});

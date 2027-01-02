import { randomUUID } from "node:crypto";
import {
  DotyposCustomerIdSchema,
  DotyposReservationIdSchema,
} from "@deskohub/dotypos";
import { EmailDeliveryIdSchema } from "@deskohub/email";
import { NexiOrderIdSchema } from "@deskohub/nexi";
import { testEmailAddress } from "@deskohub/test-email";
import type { ReservationBillingSelection } from "@deskohub/workspace-domain/features/accounting/reservation-billing-selection.i18n";
import { orderIdSchema } from "@deskohub/workspace-domain/features/order/order";
import type { PassStatus } from "@deskohub/workspace-domain/features/passes/pass";
import { passPurchaseQuoteCodec } from "@deskohub/workspace-domain/features/passes/pass-purchase-quote";
import { normalizedCoworkReservationOrderSchema } from "@deskohub/workspace-domain/features/reservation/normalized-reservation-order";
import { currencyCZK } from "@deskohub/workspace-domain/shared/money/currencies";
import { eq } from "drizzle-orm";
import { Effect, Layer, Schema } from "effect";
import type { Pool, QueryResultRow } from "pg";
import { WorkspaceDatabase, WorkspaceTransaction } from "@/db/database.service";
import { orders, passPurchases, paymentAttempts } from "@/db/schema";
import {
  accountingSnapshotKeyIdSchema,
  makeAccountingDocumentSnapshot,
  workspaceAccountingSupplier,
} from "@/features/accounting/accounting-document-snapshot";
import type { InvoiceEmailDeliveryAudience } from "@/features/accounting/invoice-email-delivery";
import {
  type InvoiceId,
  manualInvoiceInputSchema,
} from "@/features/accounting/manual-invoice";
import type { AdministrationActor } from "@/features/administrators/administration-source";
import type { PreparedCustomerQuote } from "@/features/checkout/backend/checkout/checkout-pricing.service";
import { paymentAttemptIdSchema } from "@/features/checkout/checkout-identifiers";
import { buildCoworkReservationQuote } from "@/features/checkout/checkout-quote.test-utils";
import { standaloneReservationOrderId } from "@/features/reservation/reservation-order-id.test-utils";
import { workspaceFixtures } from "@/shared/testing/workspace-fixtures.test-utils";
import { holdPostgresTransaction } from "@/shared/testing/workspace-postgres-lock-waiters.test-utils";
import {
  requireTestDatabase,
  type WorkspacePostgresTestDatabase,
} from "@/shared/testing/workspace-postgres-test-database.test-utils";
import {
  plainDateStringSchema,
  temporalInstantToIsoString,
} from "@/shared/utils/temporal";
import { AccountingDocumentSnapshots } from "./accounting-document-snapshots";
import { recordAccountingDocumentSnapshot } from "./accounting-document-snapshots.test-utils";
import {
  type AccountingSnapshotKey,
  AccountingSnapshotKeyService,
  type IAccountingSnapshotKeyService,
} from "./accounting-snapshot-key.service";
import { testAccountingStorage } from "./accounting-storage.test-utils";
import { InvoiceRepository } from "./invoice.repository";
import { InvoiceArchiveRepository } from "./invoice-archive.repository";
import { InvoiceCancellationRepository } from "./invoice-cancellation.repository";
import { InvoiceEmailDeliveryRepository } from "./invoice-email-delivery.repository";

/**
 * Issues manual invoices and cancels them through the real repositories on a
 * disposable Postgres, for suites about cancellation, archive and visibility.
 */
/**
 * `keys` that take an exclusive lock on `table` from another connection the
 * first time a key is looked up: between a read's key lookup and its
 * decrypting statement, so on a pool with a statement timeout the decrypting
 * statement waits until the timeout cancels it. `release` drops the lock.
 */
export const lockingAfterKeyLookup = (input: {
  readonly pool: Pick<Pool, "connect">;
  readonly table: string;
  readonly keys: IAccountingSnapshotKeyService;
}) => {
  let held: ReturnType<typeof holdPostgresTransaction> | undefined;
  const keys: IAccountingSnapshotKeyService = {
    ...input.keys,
    getById: (keyId) =>
      Effect.promise(() => {
        held ??= holdPostgresTransaction(
          input.pool,
          `lock table ${input.table} in access exclusive mode`,
          []
        );
        return held;
      }).pipe(Effect.andThen(input.keys.getById(keyId))),
  };
  const release = async () => {
    await (await held)?.commit();
  };
  return { keys, release };
};

export const makeInvoiceCancellationTestKit = (
  database: WorkspacePostgresTestDatabase | null
) => {
  const requireDatabase = () => requireTestDatabase(database);
  const testKey: AccountingSnapshotKey = {
    id: accountingSnapshotKeyIdSchema.make("K202611"),
    secret: "synthetic corrective document secret!",
  };

  // Runs before the active key is handed out. `record` reads it after its
  // delivery read, under its invoice row lock, so a test can pause it there.
  let beforeActiveKey: (() => Promise<void>) | undefined;
  const pauseBeforeActiveKey = (hook: (() => Promise<void>) | undefined) => {
    beforeActiveKey = hook;
  };

  /** The repositories over the suite database; `keys` replaces the test key. */
  const layer = (
    keys: IAccountingSnapshotKeyService = {
      getActive: Effect.promise(() =>
        beforeActiveKey ? beforeActiveKey() : Promise.resolve()
      ).pipe(Effect.as(testKey)),
      getById: () => Effect.succeed(testKey),
    }
  ) => {
    const keyLayer = Layer.succeed(
      AccountingSnapshotKeyService,
      AccountingSnapshotKeyService.of(keys)
    );
    const resolvedDatabase = requireDatabase();
    const base = Layer.merge(resolvedDatabase.layer, keyLayer);
    return Layer.mergeAll(
      base,
      InvoiceArchiveRepository.Default.pipe(Layer.provide(base)),
      InvoiceEmailDeliveryRepository.Default.pipe(Layer.provide(base)),
      testAccountingStorage(resolvedDatabase.layer, keyLayer)
    );
  };

  const run = <A, E>(
    effect: Effect.Effect<
      A,
      E,
      | AccountingDocumentSnapshots
      | InvoiceArchiveRepository
      | InvoiceCancellationRepository
      | InvoiceEmailDeliveryRepository
      | InvoiceRepository
      | WorkspaceDatabase
    >,
    keys?: IAccountingSnapshotKeyService
  ) => Effect.runPromise(effect.pipe(Effect.provide(layer(keys))));

  const makeActor = async (label: string): Promise<AdministrationActor> => ({
    source: "dhw-cli",
    administrator: await Effect.runPromise(
      workspaceFixtures(requireDatabase().db).account(label)
    ),
  });

  /**
   * Issues a manual invoice, paid unless `terms` say otherwise, sealed under
   * `keys`' active key when given.
   */
  const issueManualInvoice = async (
    actor: AdministrationActor,
    keys?: IAccountingSnapshotKeyService,
    terms: {
      readonly dotyposCustomerId?: string;
      readonly payment?: { readonly status: "due"; readonly date: string };
      readonly lines?: readonly {
        readonly description: string;
        readonly price: string;
      }[];
    } = {}
  ) => {
    const input = Schema.decodeUnknownSync(manualInvoiceInputSchema)({
      invoiceId: randomUUID(),
      dotyposCustomerId: `invoice-cancellation-customer-${randomUUID()}`,
      buyer: {
        kind: "person",
        legalName: "Synthetic Cancelled Customer",
        address: {
          line1: "Synthetic 1",
          city: "Praha",
          postalCode: "100 00",
          country: "CZ",
        },
      },
      deliveryEmail: testEmailAddress("invoice-cancellation"),
      locale: "cs-CZ",
      serviceDate: "2099-01-01",
      payment: { status: "paid", date: "2099-01-01" },
      currency: "CZK",
      lines: [
        { description: "Synthetic rental", price: "1200.00" },
        { description: "Synthetic discount", price: "-200" },
      ],
      ...terms,
      provenance: { source: "admin-ui", actor: actor.administrator.email },
    });
    const { invoice } = await run(
      Effect.flatMap(InvoiceRepository, (invoices) =>
        invoices.issueManual({ ...input, issuedBy: actor.administrator })
      ),
      keys
    );
    return invoice;
  };

  /**
   * A confirmed, paid and fulfilled cowork reservation with its accounting
   * snapshot; `issueInvoice` issues (or, on retry, returns) its invoice.
   * Without `billing`, the snapshot asks for no invoice, as when the customer
   * requests one after the order.
   */
  const createPaidReservation = async (
    options: { readonly billing?: ReservationBillingSelection } = {}
  ) => {
    const paymentAttemptId = paymentAttemptIdSchema.make(randomUUID());
    const dotyposCustomerId = DotyposCustomerIdSchema.make(
      `invoice-cancellation-customer-${randomUUID()}`
    );
    const dotyposReservationId = DotyposReservationIdSchema.make(
      `synthetic-reservation-${randomUUID()}`
    );
    const now = Temporal.Instant.from(
      temporalInstantToIsoString(Temporal.Now.instant())
    );
    const order = { entryTier: "open-space", coffee: true } as const;
    const prepared: PreparedCustomerQuote = {
      kind: "cowork",
      reservation: Schema.decodeUnknownSync(
        normalizedCoworkReservationOrderSchema
      )({
        kind: "cowork",
        ...order,
        date: "2099-01-01",
        name: "Synthetic Reservation Customer",
        email: testEmailAddress("invoice-cancellation-reservation"),
        phone: "+420 700 000 000",
        ...(options.billing && { billing: options.billing }),
      }),
      quote: buildCoworkReservationQuote(order),
    };
    const reservation = await run(
      Effect.flatMap(WorkspaceDatabase, ({ db, transaction }) =>
        transaction(
          Effect.gen(function* () {
            const created = yield* workspaceFixtures(db).reservation({
              stage: {
                reservation: "confirmed",
                payment: "paid",
                fulfillment: "fulfilled",
              },
              customer: dotyposCustomerId,
              at: now,
              overrides: {
                dotyposReservationId,
                activePaymentAttemptId: paymentAttemptId,
              },
            });
            const source = makeAccountingDocumentSnapshot({
              workspaceReservationId: created.id,
              dotyposReservationId,
              dotyposCustomerId,
              locale: "en-US",
              prepared,
            });
            yield* db.insert(paymentAttempts).values({
              id: paymentAttemptId,
              workspaceReservationId: created.id,
              orderId: standaloneReservationOrderId(created.id),
              provider: "nexi",
              providerOrderId: NexiOrderIdSchema.make(
                `synthetic-order-${randomUUID()}`
              ),
              state: "paid",
              amountValue: source.quote.payment.expectedPrice.value,
              amountExponent: source.quote.payment.expectedPrice.exponent,
              currency: source.quote.payment.expectedPrice.currency,
            });
            yield* recordAccountingDocumentSnapshot({
              paymentAttemptId,
              snapshot: source,
            });
            return created;
          })
        )
      )
    );
    const issueInvoice = () =>
      Effect.flatMap(InvoiceRepository, (invoices) =>
        invoices.issue({
          paymentAttemptId,
          buyer: {
            kind: "person",
            legalName: "Synthetic Reservation Customer",
            address: {
              line1: "Synthetic 1",
              city: "Praha",
              postalCode: "100 00",
              country: "CZ",
            },
          },
        })
      ).pipe(Effect.provide(layer()));
    return { issueInvoice, paymentAttemptId, reservation };
  };

  /** A paid reservation, as `createPaidReservation` makes, with its invoice. */
  const issueReservationInvoice = async (
    options: Parameters<typeof createPaidReservation>[0] = {}
  ) => {
    const paid = await createPaidReservation(options);
    const { invoice } = await Effect.runPromise(paid.issueInvoice());
    return { ...paid, invoice };
  };

  /** A paid pass purchase as it stands, with the invoice its buyer asked for. */
  const createPaidPassOrder = async (pass: {
    readonly product: "entry-pack" | "unlimited";
    readonly status: PassStatus;
    readonly validFrom: string;
    readonly validUntil: string;
    readonly fulfillmentState?: "not_started" | "awaiting_delivery";
  }) => {
    const orderId = orderIdSchema.make(randomUUID());
    const paymentAttemptId = paymentAttemptIdSchema.make(randomUUID());
    const dotyposCustomerId = DotyposCustomerIdSchema.make(
      `invoice-cancellation-customer-${randomUUID()}`
    );
    const { accountId } = await Effect.runPromise(
      workspaceFixtures(requireDatabase().db).account("pass-invoice-buyer")
    );
    const now = Temporal.Now.instant();
    const price = currencyCZK(350_000);
    const validFrom = plainDateStringSchema.make(pass.validFrom);
    const validUntil = plainDateStringSchema.make(pass.validUntil);
    const product =
      pass.product === "unlimited"
        ? ({ kind: "unlimited", tier: "open-space" } as const)
        : ({ kind: "entry-pack", tier: "open-space", size: 5 } as const);
    const quote = {
      discountableSubtotal: price,
      discountedSubtotal: price,
      totalDiscount: currencyCZK(0),
      discounts: [],
    };
    const purchase = {
      orderId,
      dotyposCustomerId,
      paymentAttemptId,
      amount: price,
      locale: "en-US",
    } as const;
    await run(
      Effect.gen(function* () {
        const { transaction } = yield* WorkspaceDatabase;
        const snapshots = yield* AccountingDocumentSnapshots;
        yield* transaction(
          Effect.gen(function* () {
            const { db } = yield* WorkspaceTransaction;
            yield* db.insert(orders).values({
              id: orderId,
              kind: "pass-purchase",
              dotyposCustomerId,
              paymentState: "not_started",
              fulfillmentState: pass.fulfillmentState ?? "not_started",
            });
            yield* db.insert(passPurchases).values({
              id: orderId,
              product: pass.product,
              tier: "open-space",
              ...(pass.product === "unlimited"
                ? { unlimitedCoffee: false }
                : { entryCount: 5 as const }),
              status: pass.status,
              buyerAccountId: accountId,
              holderAccountId: accountId,
              validFrom,
              validUntil,
              quote: Schema.encodeSync(passPurchaseQuoteCodec)({
                product,
                ...quote,
              }),
              locale: "en-US",
              createdAt: now,
            });
            yield* db.insert(paymentAttempts).values({
              id: paymentAttemptId,
              orderId,
              provider: "nexi",
              providerOrderId: NexiOrderIdSchema.make(
                `synthetic-order-${randomUUID()}`
              ),
              state: "created",
              amountValue: price.value,
              amountExponent: price.exponent,
              currency: price.currency,
            });
            yield* snapshots.recordPassPurchase({
              ...purchase,
              snapshot: {
                orderId,
                dotyposCustomerId,
                locale: "en-US",
                supplier: workspaceAccountingSupplier,
                buyer: { kind: "person", legalName: "Synthetic Pass Buyer" },
                billing: {
                  purpose: "personal",
                  invoice: "requested",
                  address: {
                    line1: "Synthetic 1",
                    city: "Praha",
                    postalCode: "100 00",
                    country: "CZ",
                  },
                },
                delivery: { email: testEmailAddress("pass-invoice-buyer") },
                product,
                serviceDate: validFrom,
                quote: { product, ...quote },
              },
            });
            yield* db
              .update(paymentAttempts)
              .set({ state: "paid" })
              .where(eq(paymentAttempts.id, paymentAttemptId));
            yield* db
              .update(orders)
              .set({
                paymentState: "paid",
                paidAt: now,
                activePaymentAttemptId: paymentAttemptId,
                ...(pass.fulfillmentState && {
                  fulfillmentState: pass.fulfillmentState,
                }),
              })
              .where(eq(orders.id, orderId));
          })
        );
      })
    );
    return { orderId, paymentAttemptId, dotyposCustomerId, accountId };
  };

  const issuePassInvoice = async (pass: {
    readonly product: "entry-pack" | "unlimited";
    readonly status: PassStatus;
    readonly validFrom: string;
    readonly validUntil: string;
  }) => {
    const { orderId, paymentAttemptId } = await createPaidPassOrder(pass);
    const invoiceId = await run(
      Effect.flatMap(InvoiceRepository, (invoices) =>
        invoices.issueEntryPack({ orderId, paymentAttemptId })
      )
    );
    if (!invoiceId) throw new Error("The pass fixture has no invoice.");
    return { id: invoiceId, orderId };
  };

  const cancel = (input: {
    readonly invoiceId: InvoiceId;
    readonly actor: AdministrationActor;
    readonly confirmedCustomerNotice?: boolean;
  }) =>
    Effect.flatMap(WorkspaceDatabase, ({ transaction }) =>
      transaction(
        Effect.flatMap(InvoiceCancellationRepository, (cancellations) =>
          cancellations.record({
            invoiceId: input.invoiceId,
            cause: "invoice_cancellation",
            actor: input.actor,
            confirmedCustomerNotice: input.confirmedCustomerNotice ?? false,
          })
        )
      )
    );

  const acceptInvoiceEmail = (
    invoiceId: InvoiceId,
    audience: InvoiceEmailDeliveryAudience
  ) =>
    Effect.flatMap(InvoiceEmailDeliveryRepository, (deliveries) =>
      Effect.gen(function* () {
        const claim = yield* deliveries.claim({ invoiceId, audience });
        if (claim === null || claim === "cancelled") {
          return yield* Effect.die(
            new Error("The invoice email fixture could not be claimed.")
          );
        }
        yield* deliveries.markAccepted({
          invoiceId,
          audience,
          ...claim,
          providerDeliveryId: EmailDeliveryIdSchema.make(
            `email-${randomUUID()}`
          ),
          acceptedAt: Temporal.Now.instant(),
        });
      })
    );

  const query = async <Row extends QueryResultRow>(
    text: string,
    values: readonly unknown[] = []
  ) => (await requireDatabase().pool.query<Row>(text, [...values])).rows;

  return {
    testKey,
    acceptInvoiceEmail,
    cancel,
    createPaidPassOrder,
    createPaidReservation,
    issueManualInvoice,
    issuePassInvoice,
    issueReservationInvoice,
    layer,
    makeActor,
    pauseBeforeActiveKey,
    query,
    run,
  };
};

import "@/shared/polyfills/temporal";
import "@/shared/testing/workspace-test-env";

import { afterAll, describe, expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import {
  DotyposReservationSchema,
  DotyposService,
  DotyposUnavailable,
  DotyposUncertain,
  DotyposVersionConflict,
  RestoreCancelledReservationResult,
} from "@deskohub/dotypos";
import {
  restorableReservationStatus,
  settleCheckedReservationStatus,
} from "@deskohub/dotypos/testing";
import {
  EmailConfigTag,
  EmailServiceTag,
} from "@deskohub/email/backend/service";
import { makeEmailProviderFake } from "@deskohub/email/testing";
import * as m from "@deskohub/i18n/paraglide/messages";
import { testEmailAddress } from "@deskohub/test-email";
import { passReservationCancellerOver } from "@deskohub/workspace-backend/features/administration/pass-reservation-cancellation";
import { getReservationFactsVersion } from "@deskohub/workspace-backend/features/administration/reservation-facts-version";
import { applyPackAdjustment } from "@deskohub/workspace-backend/features/passes/admin/apply-pass-adjustment";
import { completePassChange } from "@deskohub/workspace-backend/features/passes/admin/complete-pass-change";
import { listHeldPassChanges } from "@deskohub/workspace-backend/features/passes/admin/held-pass-changes";
import { reserveEntryPackClaim } from "@deskohub/workspace-backend/features/passes/backend/entry-pack-redemption";
import { listHeldEntryPacks } from "@deskohub/workspace-backend/features/passes/backend/held-entry-packs";
import { readReservationPaymentFacts } from "@deskohub/workspace-backend/features/reservation/backend/reservation-payment-facts";
import { WorkspaceReservationRepository } from "@deskohub/workspace-backend/features/reservation/backend/workspace-reservation.repository";
import { getCoworkReservationInterval } from "@deskohub/workspace-domain/features/reservation/cowork-reservation-time";
import { formatMoney } from "@deskohub/workspace-domain/shared/money/money";
import { formatPlainDate } from "@deskohub/workspace-domain/shared/utils/date-time-format";
import {
  Duration,
  Effect,
  Layer,
  ManagedRuntime,
  Option,
  Result,
  Schema,
} from "effect";
import { WorkspaceDatabase } from "@/db/database.service";
import { WorkspaceDatabaseAdvisoryLock } from "@/db/postgres-advisory-lock";
import { CustomerEmailLocaleService } from "@/features/account/backend/customer-email-locale.service";
import { customerAccountIdSchema } from "@/features/account/customer-account";
import { InvoiceAdministrationService } from "@/features/accounting/admin/invoice-administration.service";
import { ManualInvoiceCreationRequests } from "@/features/accounting/admin/manual-invoice-creation-requests.service";
import { InvoiceRepository } from "@/features/accounting/backend/invoice.repository";
import { InvoiceArchiveRepository } from "@/features/accounting/backend/invoice-archive.repository";
import { InvoiceCancellationRepository } from "@/features/accounting/backend/invoice-cancellation.repository";
import { InvoiceCancellationService } from "@/features/accounting/backend/invoice-cancellation.service";
import { makeInvoiceCancellationTestKit } from "@/features/accounting/backend/invoice-cancellation.test-utils";
import { InvoiceEmailDeliveryRepository } from "@/features/accounting/backend/invoice-email-delivery.repository";
import { InvoiceEmailDeliveryService } from "@/features/accounting/backend/invoice-email-delivery.service";
import { ReservationInvoiceService } from "@/features/accounting/backend/reservation-invoice.service";
import { formatInvoiceNumber } from "@/features/accounting/invoice";
import { invoiceIdSchema } from "@/features/accounting/manual-invoice";
import { CurrentAdministrator } from "@/features/administrators/backend/current-administrator";
import { WorkspaceCheckoutNetworkDetailsService } from "@/features/checkout/backend/fulfillment/network-details.service";
import { PaidFulfillmentQueueService } from "@/features/checkout/backend/fulfillment/paid-fulfillment-queue.service";
import { WorkspaceReservationEmailService } from "@/features/checkout/backend/fulfillment/workspace-reservation-email.service";
import { PaymentRefundService } from "@/features/checkout/backend/payment/payment-refund.service";
import { WorkspaceTableAssignmentService } from "@/features/checkout/backend/reservation/workspace-table-assignment.service";
import { orderIdSchema } from "@/features/order";
import {
  WorkspaceReservationDetailsError,
  WorkspaceReservationService,
} from "@/features/reservation/backend/workspace-reservation.service";
import { workspaceReservationDetailsFixture } from "@/features/reservation/backend/workspace-reservation.test-utils";
import { getWorkspaceDate } from "@/features/reservation/reservation-date";
import { ReservationAccessService } from "@/features/reservation-access";
import { NoReservationInvitations } from "@/features/reservation-invitees/backend/reservation-invitees.test-utils";
import { dotyposCustomerFixture } from "@/shared/testing/dotypos-customer.test-utils";
import { requireValue } from "@/shared/testing/require-value.test-utils";
import { workspaceFixtures } from "@/shared/testing/workspace-fixtures.test-utils";
import {
  createWorkspacePostgresSuiteDatabase,
  requireTestDatabase,
} from "@/shared/testing/workspace-postgres-test-database.test-utils";
import { plainDateStringSchema } from "@/shared/utils/temporal";
import {
  ReservationAdministrationService,
  type ReservationCancellationInput,
} from "./reservation-administration.service";
import { ReservationRestorationService } from "./reservation-restoration.service";

const testDatabase =
  await createWorkspacePostgresSuiteDatabase("entry_pack_return");
afterAll(() => testDatabase?.close());

const date = plainDateStringSchema.make;
const today = getWorkspaceDate(Temporal.Now.instant());
const yesterday = date(today.subtract({ days: 1 }).toString());
const tomorrow = date(today.add({ days: 1 }).toString());

/** The day the kit's accounting snapshot books, which a restore checks. */
const snapshotDay = date("2099-01-01");

/**
 * A booking paid with one entry of a pack, which staff cancel and restore
 * through the real services, claim ledger and emails. Dotypos, the door and
 * Nexi's refunds are faked.
 */
const setUp = async ({
  day = snapshotDay,
  usedBefore = 0,
}: {
  readonly day?: ReturnType<typeof date>;
  /** Entries of the pack that earlier visits used. */
  readonly usedBefore?: number;
} = {}) => {
  const database = requireTestDatabase(testDatabase);
  const kit = makeInvoiceCancellationTestKit(database);
  const { reservation } = await kit.createPaidReservation();
  const actor = await kit.makeActor(`entry-return-${reservation.id}`);
  const holder = customerAccountIdSchema.make(randomUUID());
  const passId = orderIdSchema.make(randomUUID());
  const entryCount = 5;
  await kit.query("insert into customer_accounts (id) values ($1)", [holder]);
  await kit.query(
    "update workspace_reservations set author_account_id = $2 where id = $1",
    [reservation.id, holder]
  );
  await kit.query(
    `insert into orders (id, kind, dotypos_customer_id, payment_state, fulfillment_state, paid_at, fulfilled_at)
     values ($1, 'pass-purchase', $2, 'paid', 'fulfilled', now(), now())`,
    [passId, reservation.dotyposCustomerId]
  );
  await kit.query(
    `insert into pass_purchases
       (id, buyer_account_id, holder_account_id, product, tier, entry_count, status, valid_from, valid_until, quote, locale, created_at)
     values ($1, $2, $2, 'entry-pack', 'open-space', $3, $4, '2020-01-01', '2099-02-01', '{}', 'en-US', now())`,
    [
      passId,
      holder,
      entryCount,
      usedBefore + 1 === entryCount ? "depleted" : "active",
    ]
  );
  const bookAnother = () =>
    Effect.runPromise(
      workspaceFixtures(database.db).reservation({
        stage: { reservation: "draft" },
        author: holder,
      })
    );
  const insertClaim = (
    reservationId: string,
    claimDate: string,
    status = "consumed"
  ) =>
    kit.query(
      "insert into pass_entry_claims (reservation_id, pass_id, date, status) values ($1, $2, $3, $4)",
      [reservationId, passId, claimDate, status]
    );
  await insertClaim(reservation.id, day);
  for (let index = 0; index < usedBefore; index++) {
    await insertClaim((await bookAnother()).id, `2021-01-0${index + 1}`);
  }

  const dotyposReservationId = requireValue(
    reservation.dotyposReservationId,
    "Expected a Dotypos reservation"
  );
  let status: "CONFIRMED" | "CANCELLED" = "CONFIRMED";
  let interval = getCoworkReservationInterval("open-space", day);
  let dotyposFailures = 0;
  let dotyposReadsFail = false;
  let detailsReadTime = Duration.zero;
  /** What becomes of the next cancellation Dotypos accepts. */
  let nextCancellation: "answered" | "answer lost" | "conflicting" = "answered";
  let dotyposCancellations = 0;
  /** Dotypos versions a booking on every change. */
  let version = Temporal.Instant.from("2026-01-01T08:00:00Z");
  let hidesVersion = false;
  const changeInDotypos = (to: typeof status) => {
    status = to;
    version = version.add({ minutes: 1 });
  };
  let duringRestore = async () => {};
  let afterDetailsRead = () => {};
  let duringTableCheck = () => {};
  let duringConflict = () => {};
  const dotyposReservation = () =>
    Schema.decodeSync(DotyposReservationSchema)({
      id: dotyposReservationId,
      _branchId: "branch",
      _cloudId: "cloud",
      _customerId: reservation.dotyposCustomerId,
      _tableId: "table",
      startDate: interval.startsAt,
      endDate: interval.endsAt,
      seats: "1",
      status,
      ...(!hidesVersion && { versionDate: version.toString() }),
    });
  const provider = makeEmailProviderFake();
  const cancelInDotypos = Effect.suspend(() => {
    if (dotyposFailures > 0) {
      dotyposFailures--;
      return Effect.fail(
        new DotyposUnavailable({
          operation: "setReservationStatusIf",
          reason: "server",
        })
      );
    }
    const outcome = nextCancellation;
    nextCancellation = "answered";
    if (outcome === "conflicting") {
      duringConflict();
      return Effect.fail(
        new DotyposVersionConflict({ operation: "setReservationStatusIf" })
      );
    }
    dotyposCancellations++;
    changeInDotypos("CANCELLED");
    return outcome === "answer lost"
      ? Effect.fail(
          new DotyposUncertain({
            operation: "setReservationStatusIf",
            reason: "timeout",
          })
        )
      : Effect.void;
  });
  const whileReadable = <A>(read: () => A) =>
    Effect.suspend(() =>
      dotyposReadsFail
        ? Effect.fail(
            new DotyposUnavailable({
              operation: "getCustomer",
              reason: "server",
            })
          )
        : Effect.sync(read)
    );
  const dotypos = Layer.mock(DotyposService, {
    cancelReservation: () => cancelInDotypos,
    setReservationStatusIf: (input) =>
      Effect.suspend(() =>
        settleCheckedReservationStatus(dotyposReservation(), input)
      ).pipe(
        Effect.flatMap((settled) =>
          Option.isSome(settled) ? Effect.void : cancelInDotypos
        ),
        Effect.map(dotyposReservation)
      ),
    getCustomer: () =>
      whileReadable(() => bookedDetails().customer).pipe(Effect.asSome),
    getReservationsByIds: () =>
      whileReadable(
        () => new Map([[dotyposReservationId, dotyposReservation()]])
      ),
    getReservationWithoutCustomer: () => whileReadable(dotyposReservation),
    restoreCancelledReservation: ({ check, expectedBooking }) =>
      Effect.suspend(() =>
        restorableReservationStatus(
          dotyposReservation(),
          expectedBooking,
          check
        )
      ).pipe(
        Effect.andThen(
          Effect.promise(async () => {
            changeInDotypos("CONFIRMED");
            await duringRestore();
            return RestoreCancelledReservationResult.Restored({
              reservation: dotyposReservation(),
            });
          })
        )
      ),
  });
  let customerNow: { readonly lastName?: string; readonly email?: string } = {};
  /** The booking as Dotypos holds it now. */
  const bookedDetails = () =>
    workspaceReservationDetailsFixture({
      id: reservation.id,
      dotyposCustomerId: reservation.dotyposCustomerId,
      dotyposReservationId,
      customer: {
        ...dotyposCustomerFixture(reservation.dotyposCustomerId),
        email: testEmailAddress("entry-return"),
        ...customerNow,
      },
      reservedFrom: Temporal.Instant.from(interval.startsAt),
      reservedUntil: Temporal.Instant.from(interval.endsAt),
      providerStatus: status,
      providerUpdatedAt: hidesVersion ? null : version.toString(),
    });

  const administration = ReservationAdministrationService.Default.pipe(
    Layer.provide(ReservationRestorationService.Default),
    Layer.provide(
      WorkspaceReservationEmailService.Default.pipe(
        Layer.provide(EmailServiceTag.Default),
        Layer.provide(
          Layer.mergeAll(
            provider.layer,
            Layer.succeed(EmailConfigTag, {
              defaultFrom: { email: testEmailAddress("workspace") },
            }),
            NoReservationInvitations,
            WorkspaceCheckoutNetworkDetailsService.Default,
            Layer.mock(CustomerEmailLocaleService, {
              byDotyposCustomer: () => Effect.succeed({ kind: "guest" }),
            })
          )
        )
      )
    ),
    Layer.provide(
      Layer.mergeAll(
        dotypos,
        Layer.mock(InvoiceCancellationService, {
          planForReservation: () => Effect.succeed(null),
          recordForReservation: () => Effect.succeed(null),
        }),
        Layer.mock(PaidFulfillmentQueueService, {}),
        Layer.mock(PaymentRefundService, {
          reconcileReservationRefunds: () => Effect.succeed([]),
        }),
        Layer.mock(ReservationAccessService, {
          loadGrant: () => Effect.succeed(null),
          prepareRestoredAccess: () => Effect.succeed("issue"),
          issueRestoredAccess: () => Effect.succeed("failed"),
        }),
        Layer.mock(ReservationInvoiceService, {
          issueAfterFulfillment: () => Effect.void,
        }),
        Layer.mock(WorkspaceReservationService, {
          getReservation: () =>
            whileReadable(bookedDetails).pipe(
              Effect.delay(detailsReadTime),
              Effect.tap(() => Effect.sync(afterDetailsRead)),
              Effect.mapError(
                (cause) =>
                  new WorkspaceReservationDetailsError({
                    reservationId: reservation.id,
                    errorCode: "dotypos_reservation_load_failed",
                    message: "Synthetic Dotypos failure.",
                    cause,
                  })
              )
            ),
        }),
        Layer.mock(WorkspaceTableAssignmentService, {
          getAssignedTableAvailability: () =>
            Effect.sync(() => {
              duringTableCheck();
              return "available" as const;
            }),
        })
      )
    )
  );
  const runtime = ManagedRuntime.make(
    Layer.merge(
      administration,
      passReservationCancellerOver(administration)
    ).pipe(
      Layer.provideMerge(dotypos),
      Layer.provideMerge(WorkspaceReservationRepository.Default),
      Layer.provideMerge(WorkspaceDatabaseAdvisoryLock.Default),
      Layer.provideMerge(kit.layer())
    )
  );

  let packCancellation:
    | Effect.Success<ReturnType<typeof applyPackAdjustment>>
    | undefined;
  const readPack = async () => {
    const [pack] = await runtime.runPromise(listHeldEntryPacks(holder));
    return requireValue(pack, "Expected the holder's pack");
  };

  return {
    holder,
    passId,
    reservationId: reservation.id,
    query: kit.query,
    bookAnother,
    insertClaim,
    cancel: ({
      force = false,
      dotyposCancellation,
      confirmedFactsVersion,
    }: Pick<
      ReservationCancellationInput,
      "force" | "dotyposCancellation" | "confirmedFactsVersion"
    > = {}) =>
      runtime.runPromise(
        Effect.flatMap(ReservationAdministrationService, (service) =>
          Effect.result(
            service.cancel({
              actor,
              ...(dotyposCancellation && { dotyposCancellation }),
              ...(confirmedFactsVersion && { confirmedFactsVersion }),
              force,
              reservationId: reservation.id,
              sendCancellationEmail: true,
            })
          )
        )
      ),
    restore: ({
      confirmedFactsVersion,
    }: Pick<ReservationCancellationInput, "confirmedFactsVersion"> = {}) =>
      runtime.runPromise(
        Effect.flatMap(ReservationAdministrationService, (service) =>
          Effect.result(
            service.restore({
              actor,
              reservationId: reservation.id,
              acknowledgeRefundedPayment: false,
              ...(confirmedFactsVersion && { confirmedFactsVersion }),
              sendRestorationEmail: true,
            })
          )
        )
      ),
    /** What staff see of the booking before they confirm, and its version. */
    readFacts: (
      dotyposCancellation: Parameters<
        typeof readReservationPaymentFacts
      >[1]["dotyposCancellation"] = null
    ) =>
      runtime.runPromise(
        Effect.gen(function* () {
          const { db } = yield* WorkspaceDatabase;
          const repository = yield* WorkspaceReservationRepository;
          const current = requireValue(
            yield* repository.findById(reservation.id),
            "Expected the booking"
          );
          const details = bookedDetails();
          const paymentFacts = yield* readReservationPaymentFacts(db, {
            bookedDay: getWorkspaceDate(details.reservedFrom),
            dotyposCancellation,
            reservation: current,
          });
          return {
            paymentFacts,
            confirmedFactsVersion: getReservationFactsVersion({
              customer: details.customer,
              interval: {
                startsAt: details.reservedFrom,
                endsAt: details.reservedUntil,
              },
              now: new Date(),
              paymentFacts,
              reservationDetails: current.reservationDetails,
            }),
          };
        })
      ),
    /** Books `on` with the pack through the checkout's own claim. */
    reserve: async (on: ReturnType<typeof date>) => {
      const { id } = await bookAnother();
      return runtime.runPromise(
        Effect.flatMap(WorkspaceDatabase, ({ transaction }) =>
          Effect.result(
            transaction(
              reserveEntryPackClaim(id, {
                passId,
                holderAccountId: holder,
                date: on,
              })
            )
          )
        )
      );
    },
    cancelPack: () =>
      runtime.runPromise(
        applyPackAdjustment({
          passId,
          requestId: randomUUID(),
          reason: "Synthetic pack cancellation",
          change: {
            _tag: "cancel",
            expectedValidUntil: date("2099-02-01"),
            refundValue: 0,
            sendCancellationEmail: true,
          },
        }).pipe(
          Effect.tap((record) =>
            Effect.sync(() => {
              packCancellation = record;
            })
          ),
          Effect.flatMap(completePassChange),
          Effect.provideService(CurrentAdministrator, {
            accountId: actor.administrator.accountId,
            email: actor.administrator.email,
          })
        )
      ),
    /** Tries the pack's cancellation again, as the scheduled job does. */
    retryPackCancellation: () =>
      runtime.runPromise(
        completePassChange(
          requireValue(packCancellation, "Expected a cancelled pack")
        )
      ),
    /** The held-up changes as staff see them. */
    heldPassChanges: async () =>
      (await runtime.runPromise(listHeldPassChanges())).changes,
    /**
     * Lets days go by. The clock can't move, so everything recorded, the
     * booking and its entry move back instead.
     */
    daysGoBy: async (days: number) => {
      const ago = `${days} days`;
      interval = getCoworkReservationInterval(
        "open-space",
        date(
          getWorkspaceDate(Temporal.Instant.from(interval.startsAt))
            .subtract({ days })
            .toString()
        )
      );
      await kit.query(
        "update pass_entry_claims set date = date - $2::int where reservation_id = $1",
        [reservation.id, days]
      );
      await kit.query(
        `update workspace_reservations set updated_at = updated_at - $2::interval,
           dotypos_cancellation_seen_at = dotypos_cancellation_seen_at - $2::interval
         where id = $1`,
        [reservation.id, ago]
      );
      await kit.query(
        "update pass_administration_changes set requested_at = requested_at - $2::interval where pass_id = $1",
        [passId, ago]
      );
      // The audit is append-only, so only the test can move it back.
      await kit.query(
        "alter table reservation_audit_events disable trigger user"
      );
      await kit.query(
        "update reservation_audit_events set occurred_at = occurred_at - $2::interval where reservation_id = $1",
        [reservation.id, ago]
      );
      await kit.query(
        "alter table reservation_audit_events enable trigger user"
      );
    },
    failDotyposReads: (fail: boolean) => {
      dotyposReadsFail = fail;
    },
    /** Staff cancel the booking through the invoice that bills it. */
    cancelInvoice: () => {
      const invoiceId = invoiceIdSchema.make(randomUUID());
      const alone = Effect.succeed({
        outcome: "cancelled" as const,
        cancellation: {
          invoiceId,
          cancelledAt: Temporal.Now.instant(),
          cause: "invoice_cancellation" as const,
          correctiveDocumentNumber: "WS-OD-2026-000001",
          correctiveDocumentIssuedAt: Temporal.Now.instant(),
          source: actor.source,
          actor: actor.administrator,
          notices: {
            customer: "not_owed" as const,
            internal: "accepted" as const,
            needsAttention: false,
          },
        },
      });
      return runtime.runPromise(
        Effect.flatMap(InvoiceAdministrationService, (invoices) =>
          invoices.cancel({
            invoiceId,
            actor,
            confirmedCustomerNotice: false,
            reservation: { sendCancellationEmail: true },
          })
        ).pipe(
          Effect.provide(
            InvoiceAdministrationService.Default.pipe(
              Layer.provide(
                Layer.mergeAll(
                  Layer.mock(DotyposService, {}),
                  Layer.mock(InvoiceRepository, {}),
                  Layer.mock(InvoiceEmailDeliveryRepository, {}),
                  Layer.mock(InvoiceEmailDeliveryService, {}),
                  Layer.mock(ManualInvoiceCreationRequests, {}),
                  Layer.mock(InvoiceArchiveRepository, {}),
                  Layer.mock(InvoiceCancellationRepository, {
                    find: () => Effect.succeed(null),
                  }),
                  Layer.mock(InvoiceCancellationService, {
                    plan: () =>
                      Effect.succeed({
                        invoice: {
                          id: invoiceId,
                          invoiceNumber: formatInvoiceNumber({
                            year: 2026,
                            sequence: 1,
                          }),
                          reservationId: reservation.id,
                          cancelled: false,
                        },
                        customerNotice: "not_owed" as const,
                        reservation: "cancels_reservation" as const,
                      }),
                    cancelStandalone: () => alone,
                  })
                )
              )
            )
          )
        )
      );
    },
    /** Staff change the booking in Dotypos, without Workspace. */
    changeInDotypos,
    dotyposVersion: () => version.toString(),
    /** Dates the booking's last change in Dotypos; undefined leaves it out. */
    dateDotyposChange: (at: Temporal.Instant | undefined) => {
      hidesVersion = at === undefined;
      if (at) version = at;
    },
    dotyposCancellations: () => dotyposCancellations,
    /** What the Dotypos webhook records after reading the booking. */
    see: (seenAt: Temporal.Instant) =>
      runtime.runPromise(
        Effect.flatMap(WorkspaceReservationRepository, (repository) =>
          repository.recordDotyposCancellation({
            id: reservation.id,
            cancelled: status === "CANCELLED",
            seenAt,
          })
        )
      ),
    failDotyposOnce: () => {
      dotyposFailures = 1;
    },
    /** Dotypos cancels the booking next, but its answer never arrives. */
    loseDotyposAnswerOnce: () => {
      nextCancellation = "answer lost";
    },
    /** Somebody writes the booking between the next check and its change. */
    conflictInDotyposOnce: (run: () => void) => {
      nextCancellation = "conflicting";
      duringConflict = run;
    },
    /** How long the read before a change takes. */
    slowDetailsRead: (time: Duration.Duration) => {
      detailsReadTime = time;
    },
    moveInDotypos: (to: ReturnType<typeof date>) => {
      interval = getCoworkReservationInterval("open-space", to);
    },
    changeCustomerInDotypos: (to: typeof customerNow) => {
      customerNow = to;
    },
    /** Runs once a change has read the booking, before it acts on it. */
    afterDetailsRead: (run: () => void) => {
      afterDetailsRead = run;
    },
    /** Runs while a restore holds its locks, before it asks Dotypos. */
    duringTableCheck: (run: () => void) => {
      duringTableCheck = run;
    },
    /** The answers the reservation's audit trail holds, newest first. */
    readAuditedAnswers: async () => {
      const page = await runtime.runPromise(
        Effect.flatMap(ReservationAdministrationService, (service) =>
          service.readAudit({ actor, reservationId: reservation.id })
        )
      );
      return page?.events.map(({ reason, cancelledInTime }) => [
        reason,
        cancelledInTime,
      ]);
    },
    /** Runs between the restore's Dotypos write and its own record. */
    duringRestore: (run: () => Promise<void>) => {
      duringRestore = run;
    },
    readPack,
    readClaim: async () => {
      const [claim] = await kit.query<{ status: string }>(
        "select status from pass_entry_claims where reservation_id = $1",
        [reservation.id]
      );
      return claim?.status;
    },
    readState: async () => {
      const [row] = await kit.query<{ reservation_state: string }>(
        "select reservation_state from workspace_reservations where id = $1",
        [reservation.id]
      );
      return { workspace: row?.reservation_state, dotypos: status };
    },
    emailProvider: provider,
    /** What the customer was mailed, oldest first. */
    mailed: () => provider.requests().map(({ payload }) => payload),
    /** Every mailbox something was sent to. */
    mailedTo: () => provider.requests().flatMap(({ to }) => to),
    close: () => runtime.dispose(),
  };
};

type Booking = Awaited<ReturnType<typeof setUp>>;

const withBooking = async (
  options: Parameters<typeof setUp>[0],
  run: (booking: Booking) => Promise<void>
) => {
  const booking = await setUp(options);
  try {
    await run(booking);
  } finally {
    await booking.close();
  }
};

/** The pack's last usable day as the customer's email writes it. */
const longDate = (day: string) =>
  formatPlainDate({ date: Temporal.PlainDate.from(day), locale: "cs-CZ" });
const lastUsableDay = longDate("2099-01-31");

type ConfirmedFacts = Awaited<ReturnType<Booking["readFacts"]>>["paymentFacts"];

/** What the amounts staff confirm let the customer's email say about a refund. */
const refundSentences = {
  full: () => m.reservationCancellationEmailRefundFull({}, { locale: "cs-CZ" }),
  partial: ([money]: ConfirmedFacts["amounts"]) =>
    m.reservationCancellationEmailRefundPartial(
      {
        amount: formatMoney(
          requireValue(money, "Expected the confirmed money").returned,
          "cs-CZ"
        ),
      },
      { locale: "cs-CZ" }
    ),
  none: () => m.reservationCancellationEmailRefundNone({}, { locale: "cs-CZ" }),
  followUp: () =>
    m.reservationCancellationEmailRefundFollowUp({}, { locale: "cs-CZ" }),
};

/** An instant early on a Prague day. */
const morningOf = (day: string) =>
  Temporal.PlainDate.from(day)
    .toZonedDateTime({ timeZone: "Europe/Prague", plainTime: "09:00" })
    .toInstant();

describe.skipIf(!testDatabase)(
  "Bookings staff cancelled only in Dotypos, on disposable Postgres",
  () => {
    test("finishing one returns the entry and emails the customer without writing to Dotypos", () =>
      withBooking({}, async (booking) => {
        booking.changeInDotypos("CANCELLED");

        expect(
          await booking.cancel({
            dotyposCancellation: { bookingUpdatedAt: booking.dotyposVersion() },
          })
        ).toMatchObject({ success: { outcome: "cancelled", email: "sent" } });

        expect((await booking.readPack()).entriesLeft).toBe(5);
        expect(Result.isSuccess(await booking.reserve(snapshotDay))).toBe(true);
        expect(booking.mailed()[0]).toContain(lastUsableDay);
        expect(booking.dotyposCancellations()).toBe(0);
      }));

    test("a client that predates the question finishes one seen in time", () =>
      withBooking({ day: yesterday }, async (booking) => {
        booking.changeInDotypos("CANCELLED");
        await booking.see(morningOf(yesterday));

        expect(Result.isSuccess(await booking.cancel())).toBe(true);

        expect(await booking.readClaim()).toBe("released");
        expect(await booking.readAuditedAnswers()).toEqual([
          ["cancellation_completed", null],
          ["operator_cancellation", null],
        ]);
      }));

    test("keeps the first sighting", () =>
      withBooking({ day: yesterday }, async (booking) => {
        booking.changeInDotypos("CANCELLED");
        const first = morningOf(yesterday);
        await booking.see(first);
        expect(
          (await booking.see(Temporal.Now.instant()))?.epochMilliseconds
        ).toBe(first.epochMilliseconds);
      }));

    test.each([
      { cancelledInTime: true, claim: "released" },
      { cancelledInTime: false, claim: "consumed" },
    ])(
      "asks about one first seen after the day, and follows the answer $cancelledInTime",
      ({ cancelledInTime, claim }) =>
        withBooking({ day: yesterday }, async (booking) => {
          booking.changeInDotypos("CANCELLED");
          await booking.see(Temporal.Now.instant());

          expect(await booking.cancel()).toMatchObject({
            failure: { reason: "cancelled_in_dotypos" },
          });
          expect((await booking.readState()).workspace).toBe("confirmed");
          expect(booking.mailed()).toHaveLength(0);

          expect(
            Result.isSuccess(
              await booking.cancel({
                dotyposCancellation: {
                  bookingUpdatedAt: booking.dotyposVersion(),
                  cancelledInTime,
                },
              })
            )
          ).toBe(true);

          expect(await booking.readClaim()).toBe(claim);
          expect(booking.dotyposCancellations()).toBe(0);
          expect(await booking.readAuditedAnswers()).toEqual([
            ["cancellation_completed", cancelledInTime],
            ["operator_cancellation", null],
          ]);
        })
    );

    test("asks about one nothing recorded until after the day", () =>
      withBooking({ day: yesterday }, async (booking) => {
        booking.changeInDotypos("CANCELLED");
        expect(await booking.cancel()).toMatchObject({
          failure: { reason: "cancelled_in_dotypos" },
        });
      }));

    test("asks nothing when no entry can go back", async () => {
      await withBooking({ day: yesterday }, async (booking) => {
        await booking.query(
          "delete from pass_entry_claims where reservation_id = $1",
          [booking.reservationId]
        );
        booking.changeInDotypos("CANCELLED");
        expect(Result.isSuccess(await booking.cancel())).toBe(true);
      });
      await withBooking({ day: yesterday }, async (booking) => {
        await booking.cancelPack();
        booking.changeInDotypos("CANCELLED");
        expect(Result.isSuccess(await booking.cancel())).toBe(true);
        expect(await booking.readClaim()).toBe("consumed");
      });
    });

    test.each(["restored", "cancelled again"] as const)(
      "leaves a booking %s in Dotypos since staff saw it",
      (change) =>
        withBooking({}, async (booking) => {
          booking.changeInDotypos("CANCELLED");
          await booking.see(Temporal.Now.instant());
          const seen = booking.dotyposVersion();
          booking.changeInDotypos("CONFIRMED");
          if (change === "cancelled again") {
            booking.changeInDotypos("CANCELLED");
          }

          expect(
            await booking.cancel({
              dotyposCancellation: { bookingUpdatedAt: seen },
            })
          ).toMatchObject({ failure: { reason: "changed" } });

          expect((await booking.readState()).workspace).toBe("confirmed");
          expect(await booking.readClaim()).toBe("consumed");
          expect(booking.dotyposCancellations()).toBe(0);
          expect(booking.mailed()).toHaveLength(0);
        })
    );

    test.each([
      { client: "current", names: true },
      { client: "older", names: false },
    ])(
      "leaves a booking restored in Dotypos while a $client client finishes it",
      ({ names }) =>
        withBooking({}, async (booking) => {
          booking.changeInDotypos("CANCELLED");
          await booking.see(Temporal.Now.instant());
          booking.afterDetailsRead(() => booking.changeInDotypos("CONFIRMED"));

          expect(
            await booking.cancel(
              names
                ? {
                    dotyposCancellation: {
                      bookingUpdatedAt: booking.dotyposVersion(),
                    },
                  }
                : {}
            )
          ).toMatchObject({ failure: { reason: "confirmation_stale" } });

          expect(await booking.readState()).toEqual({
            workspace: "cancellation_failed",
            dotypos: "CONFIRMED",
          });
          expect(await booking.readClaim()).toBe("consumed");
          expect(booking.dotyposCancellations()).toBe(0);
          expect(booking.mailed()).toHaveLength(0);
        })
    );

    test("the refusal names each way to answer", () =>
      withBooking({ day: yesterday }, async (booking) => {
        booking.changeInDotypos("CANCELLED");
        const refused = await booking.cancel();
        const message = Result.isFailure(refused)
          ? refused.failure.message
          : "";
        for (const way of ["--cancelled-in-time", "cancelledInTime"]) {
          expect(message).toContain(way);
        }
      }));

    test("forgets the sighting once staff restore the booking", () =>
      withBooking({}, async (booking) => {
        booking.changeInDotypos("CANCELLED");
        await booking.see(Temporal.Now.instant());
        await booking.cancel();
        await booking.restore();

        expect(await booking.readState()).toEqual({
          workspace: "confirmed",
          dotypos: "CONFIRMED",
        });
        expect(
          await booking.query(
            "select dotypos_cancellation_seen_at as seen from workspace_reservations where id = $1",
            [booking.reservationId]
          )
        ).toEqual([{ seen: null }]);
      }));

    test("forgets a cancellation undone in Dotypos", () =>
      withBooking({ day: yesterday }, async (booking) => {
        booking.changeInDotypos("CANCELLED");
        await booking.see(morningOf(yesterday));
        booking.changeInDotypos("CONFIRMED");
        expect(await booking.see(Temporal.Now.instant())).toBeNull();

        booking.changeInDotypos("CANCELLED");
        expect(await booking.cancel()).toMatchObject({
          failure: { reason: "cancelled_in_dotypos" },
        });
      }));

    test("a sighting never disturbs a cancellation that is running", () =>
      withBooking({}, async (booking) => {
        await booking.query(
          "update workspace_reservations set reservation_state = 'cancelling' where id = $1",
          [booking.reservationId]
        );
        booking.changeInDotypos("CANCELLED");
        expect(await booking.see(Temporal.Now.instant())).toBeNull();
      }));
  }
);

describe.skipIf(!testDatabase)(
  "Entry pack entries of bookings staff cancel, on disposable Postgres",
  () => {
    test("returns the entry, and the same day can be booked with it again", () =>
      withBooking({}, async (booking) => {
        expect((await booking.readPack()).entriesLeft).toBe(4);

        expect(Result.isSuccess(await booking.cancel())).toBe(true);

        expect((await booking.readPack()).entriesLeft).toBe(5);
        expect(Result.isSuccess(await booking.reserve(snapshotDay))).toBe(true);
      }));

    test("reopens a finished pack", () =>
      withBooking({ usedBefore: 4 }, async (booking) => {
        expect(await booking.readPack()).toMatchObject({
          status: "depleted",
          entriesLeft: 0,
        });

        await booking.cancel();

        expect(await booking.readPack()).toMatchObject({
          status: "active",
          entriesLeft: 1,
        });
        expect(Result.isSuccess(await booking.reserve(snapshotDay))).toBe(true);
      }));

    test("returns the entry on the booked day, and not once it has ended", async () => {
      await withBooking({ day: date(today.toString()) }, async (booking) => {
        await booking.cancel();
        expect(await booking.readClaim()).toBe("released");
      });
      await withBooking({ day: yesterday, usedBefore: 4 }, async (booking) => {
        await booking.cancel();
        expect(await booking.readClaim()).toBe("consumed");
        expect((await booking.readPack()).status).toBe("depleted");
        expect(booking.mailed()).toHaveLength(1);
        expect(booking.mailed()[0]).not.toContain(lastUsableDay);
      });
    });

    test("judges the day staff moved the booking to", async () => {
      await withBooking({ day: yesterday }, async (booking) => {
        booking.moveInDotypos(tomorrow);
        await booking.cancel();
        expect(await booking.readClaim()).toBe("released");
      });
      await withBooking({ day: tomorrow }, async (booking) => {
        booking.moveInDotypos(yesterday);
        await booking.cancel();
        expect(await booking.readClaim()).toBe("consumed");
      });
    });

    test("returns the entry once when the first try fails and later ones repeat it", () =>
      withBooking({ usedBefore: 3 }, async (booking) => {
        booking.failDotyposOnce();
        expect(Result.isFailure(await booking.cancel())).toBe(true);
        expect((await booking.readPack()).entriesLeft).toBe(1);

        await booking.cancel();
        await booking.cancel();

        expect((await booking.readPack()).entriesLeft).toBe(2);
        expect(await booking.readClaim()).toBe("released");
      }));

    test("counts a cancellation from its first try, even when it finishes the next day", () =>
      withBooking({ day: yesterday }, async (booking) => {
        booking.failDotyposOnce();
        await booking.cancel();
        // The audit is append-only, so only the test can move it back a day.
        await booking.query(
          "alter table reservation_audit_events disable trigger user"
        );
        await booking.query(
          "update reservation_audit_events set occurred_at = occurred_at - interval '1 day' where reservation_id = $1",
          [booking.reservationId]
        );
        await booking.query(
          "alter table reservation_audit_events enable trigger user"
        );

        await booking.cancel();

        expect(await booking.readClaim()).toBe("released");
      }));

    test("returns the entry of a delivered booking while its new access details are sent", () =>
      withBooking({}, async (booking) => {
        await booking.query(
          "update workspace_reservations set fulfillment_state = 'processing', fulfilled_at = now() where id = $1",
          [booking.reservationId]
        );

        expect(Result.isSuccess(await booking.cancel())).toBe(true);
        expect(await booking.readClaim()).toBe("released");

        expect(Result.isSuccess(await booking.restore())).toBe(true);
        expect(await booking.readClaim()).toBe("consumed");
      }));

    test("returns an entry still held for a payment staff force to end", () =>
      withBooking({}, async (booking) => {
        await booking.query(
          "update pass_entry_claims set status = 'reserved' where reservation_id = $1",
          [booking.reservationId]
        );
        await booking.query(
          `update workspace_reservations set reservation_state = 'held', payment_state = 'pending',
             fulfillment_state = 'not_started', paid_at = null, reservation_confirmed_at = null, fulfilled_at = null
           where id = $1`,
          [booking.reservationId]
        );
        await booking.query(
          "update payment_attempts set state = 'pending' where workspace_reservation_id = $1",
          [booking.reservationId]
        );

        expect(Result.isSuccess(await booking.cancel({ force: true }))).toBe(
          true
        );

        expect((await booking.readPack()).entriesLeft).toBe(5);
      }));

    test("returns an entry to an expired pack without extending it or promising a visit", () =>
      withBooking({ day: tomorrow }, async (booking) => {
        await booking.query(
          "update pass_purchases set valid_until = $2 where id = $1",
          [booking.passId, today.toString()]
        );

        await booking.cancel();

        expect(await booking.readPack()).toMatchObject({
          entriesLeft: 5,
          validUntil: today.toString(),
        });
        expect(booking.mailed()[0]).not.toContain(longDate(yesterday));
        expect(Result.isFailure(await booking.reserve(tomorrow))).toBe(true);
      }));

    test("leaves a withdrawn pack's entry to its withdrawal", () =>
      withBooking({}, async (booking) => {
        await booking.query(
          "update pass_purchases set status = 'withdrawn' where id = $1",
          [booking.passId]
        );

        await booking.cancel();

        expect(await booking.readClaim()).toBe("consumed");
        expect((await booking.readPack()).status).toBe("withdrawn");
        expect(booking.mailed()[0]).not.toContain(lastUsableDay);
      }));

    test("releases a cancelled pack's booking without promising the entry", () =>
      withBooking({ usedBefore: 4 }, async (booking) => {
        expect((await booking.cancelPack()).completedAt).not.toBeNull();

        expect(await booking.readClaim()).toBe("released");
        expect((await booking.readPack()).status).toBe("cancelled");
        expect(booking.mailed()).toHaveLength(1);
        expect(booking.mailed()[0]).not.toContain(lastUsableDay);
      }));

    test("a cancelled pack gets no entry back for a booking of today", () =>
      withBooking({ day: date(today.toString()) }, async (booking) => {
        await booking.cancelPack();
        expect(await booking.readClaim()).toBe("consumed");

        expect(Result.isSuccess(await booking.cancel())).toBe(true);

        expect(await booking.readClaim()).toBe("consumed");
        expect((await booking.readPack()).status).toBe("cancelled");
      }));

    test("returns the entry when staff cancel through the booking's invoice", () =>
      withBooking({}, async (booking) => {
        await booking.cancelInvoice();

        expect((await booking.readPack()).entriesLeft).toBe(5);
        expect((await booking.readState()).workspace).toBe("cancelled");
        expect(booking.mailed()[0]).toContain(lastUsableDay);
      }));

    test("returns one entry when two staff cancel at once", () =>
      withBooking({ usedBefore: 3 }, async (booking) => {
        const results = await Promise.all([booking.cancel(), booking.cancel()]);

        expect(results.some(Result.isSuccess)).toBe(true);
        expect((await booking.readPack()).entriesLeft).toBe(2);
        expect(booking.mailed()).toHaveLength(1);
        expect(booking.dotyposCancellations()).toBe(1);
      }));

    test("tells the customer until when the returned entry can be used", () =>
      withBooking({}, async (booking) => {
        await booking.cancel();
        expect(booking.mailed()[0]).toContain(lastUsableDay);
      }));

    test("tells staff what happens to the entry, and both changes do that", () =>
      withBooking({}, async (booking) => {
        await booking.query(
          "update payment_attempts set provider = 'internal', provider_order_id = null, amount_value = 0 where workspace_reservation_id = $1",
          [booking.reservationId]
        );
        const beforeCancelling = await booking.readFacts();
        expect(beforeCancelling.paymentFacts).toMatchObject({
          funding: "pass",
          passEntry: "returned",
        });
        expect(await booking.cancel(beforeCancelling)).toMatchObject({
          success: { outcome: "cancelled" },
        });
        expect(await booking.readClaim()).toBe("released");

        const beforeRestoring = await booking.readFacts();
        expect(beforeRestoring.paymentFacts).toMatchObject({
          funding: "pass",
          passEntry: "taken_again",
        });
        expect(await booking.restore(beforeRestoring)).toMatchObject({
          success: { outcome: "restored" },
        });
        expect(await booking.readClaim()).toBe("consumed");
      }));

    test.each([
      [
        "returned in full",
        "refund_state = 'refunded', refunded_amount_value = amount_value, refunded_at = now()",
        (paid: number) => [{ paid, returned: paid, toReturn: 0 }],
        "full",
      ],
      [
        "returned in part",
        "refund_state = 'refunded', refunded_amount_value = 1000, refunded_at = now()",
        (paid: number) => [{ paid, returned: 1000, toReturn: 0 }],
        "partial",
      ],
      [
        "never taken",
        "provider = 'internal', provider_order_id = null, amount_value = 0",
        () => [],
        "none",
      ],
      [
        "still owed",
        "refund_state = 'not_required'",
        (paid: number) => [{ paid, returned: 0, toReturn: paid }],
        "followUp",
      ],
      [
        "returned in part with the rest still owed",
        "refund_state = 'required', refund_target_value = amount_value, refunded_amount_value = 1000, refunded_at = now()",
        (paid: number) => [{ paid, returned: 1000, toReturn: paid - 1000 }],
        "followUp",
      ],
    ] as const)(
      "emails the customer about money %s what staff confirmed",
      (_money, columns, expected, sentence) =>
        withBooking({}, async (booking) => {
          const [attempt] = await booking.query<{ amount: number }>(
            `update payment_attempts set ${columns} where workspace_reservation_id = $1 returning amount_value::int as amount`,
            [booking.reservationId]
          );
          const seen = await booking.readFacts();
          const { amounts } = seen.paymentFacts;
          expect(
            amounts.map(({ paid, returned, toReturn }) => ({
              paid: paid.value,
              returned: returned.value,
              toReturn: toReturn.value,
            }))
          ).toEqual(
            expected(requireValue(attempt, "Expected the payment").amount)
          );

          expect(await booking.cancel(seen)).toMatchObject({
            success: { outcome: "cancelled", email: "sent" },
          });

          const email = booking.mailed()[0];
          for (const [name, write] of Object.entries(refundSentences)) {
            // Only the confirmed case has an amount to write.
            if (name === "partial" && sentence !== "partial") continue;
            const written = expect(email);
            if (name === sentence) written.toContain(write(amounts));
            else written.not.toContain(write(amounts));
          }
        })
    );

    test("refuses both changes once the payment staff saw has changed", () =>
      withBooking({}, async (booking) => {
        const seen = await booking.readFacts();
        await booking.query(
          "update pass_entry_claims set date = '2020-01-01' where reservation_id = $1",
          [booking.reservationId]
        );
        booking.moveInDotypos(date("2020-01-01"));

        expect(await booking.cancel(seen)).toMatchObject({
          failure: { reason: "confirmation_stale" },
        });
        expect(await booking.readState()).toEqual({
          workspace: "confirmed",
          dotypos: "CONFIRMED",
        });

        booking.moveInDotypos(snapshotDay);
        await booking.query(
          "update pass_entry_claims set date = $2 where reservation_id = $1",
          [booking.reservationId, snapshotDay]
        );
        await booking.cancel();
        expect(await booking.restore(seen)).toMatchObject({
          failure: { reason: "confirmation_stale" },
        });
        expect(await booking.readState()).toEqual({
          workspace: "cancelled",
          dotypos: "CANCELLED",
        });
      }));

    test("refuses to restore a booking whose customer changed after staff saw it, until they confirm again", () =>
      withBooking({}, async (booking) => {
        await booking.cancel();
        const seen = await booking.readFacts();
        booking.changeCustomerInDotypos({ lastName: "Another" });

        expect(await booking.restore(seen)).toMatchObject({
          failure: { reason: "confirmation_stale" },
        });
        expect((await booking.readState()).workspace).toBe("cancelled");
        expect(await booking.restore(await booking.readFacts())).toMatchObject({
          success: { outcome: "restored" },
        });
      }));

    describe("a booking that changes while the change staff confirmed starts", () => {
      const stale = { failure: { reason: "confirmation_stale" } };
      const ownMailbox = testEmailAddress("entry-return");
      const otherMailbox = testEmailAddress("entry-return-other");
      const edits = {
        moved: (booking: Booking) => {
          booking.moveInDotypos(tomorrow);
        },
        renamed: (booking: Booking) => {
          booking.changeCustomerInDotypos({ lastName: "Another" });
        },
        readdressed: (booking: Booking) => {
          booking.changeCustomerInDotypos({ email: otherMailbox });
        },
      };
      const everyEdit = ["moved", "renamed", "readdressed"] as const;

      /** Nothing but the claim happened, and staff can confirm it again. */
      const expectOnlyClaimed = async (
        booking: Booking,
        dotypos: "CONFIRMED" | "CANCELLED" = "CONFIRMED"
      ) => {
        expect(await booking.readState()).toEqual({
          workspace: "cancellation_failed",
          dotypos,
        });
        expect(booking.dotyposCancellations()).toBe(0);
        expect(await booking.readClaim()).toBe("consumed");
        expect(booking.mailed()).toHaveLength(0);
      };

      /** Confirming once more cancels once, and a repeat does nothing. */
      const expectCancelledOnce = async (
        booking: Booking,
        input: Parameters<Booking["cancel"]>[0],
        claim = "released"
      ) => {
        expect(await booking.cancel(input)).toMatchObject({
          success: { outcome: "cancelled", email: "sent" },
        });
        expect(await booking.cancel(input)).toMatchObject({
          success: { outcome: "already_cancelled" },
        });
        expect(await booking.readClaim()).toBe(claim);
        expect(booking.mailed()).toHaveLength(1);
      };

      test.each(everyEdit)(
        "isn't cancelled once %s, until staff confirm it again",
        (edit) =>
          withBooking({}, async (booking) => {
            const seen = await booking.readFacts();
            booking.afterDetailsRead(() => edits[edit](booking));

            expect(await booking.cancel(seen)).toMatchObject(stale);

            await expectOnlyClaimed(booking);
            await expectCancelledOnce(booking, await booking.readFacts());
            expect(booking.dotyposCancellations()).toBe(1);
          })
      );

      test.each(everyEdit)(
        "isn't restored once %s, until staff confirm it again",
        (edit) =>
          withBooking({}, async (booking) => {
            await booking.cancel();
            const seen = await booking.readFacts();
            const audited = await booking.readAuditedAnswers();
            booking.duringTableCheck(() => edits[edit](booking));

            expect(await booking.restore(seen)).toMatchObject(stale);

            expect(await booking.readState()).toEqual({
              workspace: "cancelled",
              dotypos: "CANCELLED",
            });
            expect(await booking.readClaim()).toBe("released");
            expect(await booking.readAuditedAnswers()).toEqual(audited);
            // Only the cancellation's own email.
            expect(booking.mailedTo()).toEqual([ownMailbox]);
            // A moved booking can't be restored, so staff move it back.
            booking.duringTableCheck(() => {});
            if (edit === "moved") booking.moveInDotypos(snapshotDay);
            expect(
              await booking.restore(await booking.readFacts())
            ).toMatchObject({
              success: { outcome: "restored", email: "sent" },
            });
            expect(booking.mailedTo()).toEqual([
              ownMailbox,
              edit === "readdressed" ? otherMailbox : ownMailbox,
            ]);
          })
      );

      test.each([
        ["cancel", { lastName: "Another", email: otherMailbox }],
        ["cancel", { email: otherMailbox }],
        ["restore", { lastName: "Another", email: otherMailbox }],
        ["restore", { email: otherMailbox }],
      ] as const)(
        "a %s never writes to the mailbox of a customer it only read in between",
        (change, customer) =>
          withBooking({}, async (booking) => {
            if (change === "restore") await booking.cancel();
            const mailed = booking.mailedTo();
            const seen = await booking.readFacts();
            booking.changeCustomerInDotypos(customer);
            booking.afterDetailsRead(() => booking.changeCustomerInDotypos({}));

            expect(await booking[change](seen)).toMatchObject(stale);
            expect(booking.mailedTo()).toEqual(mailed);

            expect(
              await booking[change](await booking.readFacts())
            ).toMatchObject({ success: { email: "sent" } });
            expect(booking.mailedTo()).toEqual([...mailed, ownMailbox]);
          })
      );

      test("isn't cancelled once moved when Dotypos dates no change", () =>
        withBooking({ day: tomorrow }, async (booking) => {
          booking.dateDotyposChange(undefined);
          const seen = await booking.readFacts();
          booking.afterDetailsRead(() => booking.moveInDotypos(yesterday));

          expect(await booking.cancel(seen)).toMatchObject(stale);

          await expectOnlyClaimed(booking);
          // The day it was moved to is over, so its entry stays spent.
          await expectCancelledOnce(
            booking,
            await booking.readFacts(),
            "consumed"
          );
        }));

      test.each([
        { dated: true, cancelledInTime: true, claim: "released" },
        { dated: true, cancelledInTime: false, claim: "consumed" },
        { dated: false, cancelledInTime: false, claim: "consumed" },
      ])(
        "moved and cancelled in Dotypos meanwhile, asks staff whether that was in time (%p)",
        ({ cancelledInTime, claim, dated }) =>
          withBooking({ day: tomorrow }, async (booking) => {
            if (!dated) booking.dateDotyposChange(undefined);
            const seen = await booking.readFacts();
            booking.afterDetailsRead(() => {
              booking.moveInDotypos(yesterday);
              booking.changeInDotypos("CANCELLED");
            });

            expect(await booking.cancel(seen)).toMatchObject(stale);

            await expectOnlyClaimed(booking, "CANCELLED");
            booking.afterDetailsRead(() => {});
            const again = await booking.readFacts({
              asks: true,
              inTime: false,
            });
            expect(await booking.cancel(again)).toMatchObject({
              failure: { reason: "cancelled_in_dotypos" },
            });
            await expectCancelledOnce(
              booking,
              {
                ...again,
                dotyposCancellation: {
                  bookingUpdatedAt: dated ? booking.dotyposVersion() : null,
                  cancelledInTime,
                },
              },
              claim
            );
            expect(booking.dotyposCancellations()).toBe(0);
          })
      );

      test("is done when somebody cancelled the same booking in Dotypos meanwhile", () =>
        withBooking({}, async (booking) => {
          const seen = await booking.readFacts();
          booking.afterDetailsRead(() => booking.changeInDotypos("CANCELLED"));

          await expectCancelledOnce(booking, seen);
          expect(booking.dotyposCancellations()).toBe(0);
        }));

      test("is cancelled once when Dotypos cancelled it and its answer was lost", () =>
        withBooking({}, async (booking) => {
          booking.loseDotyposAnswerOnce();

          await expectCancelledOnce(booking, await booking.readFacts());
          expect(booking.dotyposCancellations()).toBe(1);
          expect((await booking.readPack()).entriesLeft).toBe(5);
        }));

      test("isn't done when it was also changed before the lost answer could be checked", () =>
        withBooking({ day: tomorrow }, async (booking) => {
          const seen = await booking.readFacts();
          booking.conflictInDotyposOnce(() => {
            booking.moveInDotypos(yesterday);
            booking.changeInDotypos("CANCELLED");
          });

          expect(await booking.cancel(seen)).toMatchObject(stale);

          await expectOnlyClaimed(booking, "CANCELLED");
          expect(
            await booking.cancel(
              await booking.readFacts({ asks: true, inTime: false })
            )
          ).toMatchObject({ failure: { reason: "cancelled_in_dotypos" } });
        }));

      test.each([
        ["written", () => {}],
        ["moved", edits.moved],
      ] as const)(
        "isn't cancelled when it was %s between the check and the change",
        (_change, edit) =>
          withBooking({}, async (booking) => {
            const seen = await booking.readFacts();
            booking.conflictInDotyposOnce(() => edit(booking));

            expect(await booking.cancel(seen)).toMatchObject(stale);

            await expectOnlyClaimed(booking);
            await expectCancelledOnce(booking, await booking.readFacts());
          })
      );

      test("is done when the same booking was cancelled between the check and the change", () =>
        withBooking({}, async (booking) => {
          booking.conflictInDotyposOnce(() =>
            booking.changeInDotypos("CANCELLED")
          );
          await expectCancelledOnce(booking, await booking.readFacts());
        }));

      test(
        "is cancelled and restored however long Dotypos takes to answer",
        () =>
          withBooking({}, async (booking) => {
            const slow = Duration.seconds(11);
            const seen = await booking.readFacts();
            booking.slowDetailsRead(slow);
            expect(await booking.cancel(seen)).toMatchObject({
              success: { outcome: "cancelled", email: "sent" },
            });
            const cancelled = await booking.readFacts();
            expect(await booking.restore(cancelled)).toMatchObject({
              success: { outcome: "restored", email: "sent" },
            });
          }),
        40_000
      );

      test.each(["cancel", "restore"] as const)(
        "isn't changed while Dotypos can't be read for a %s",
        (change) =>
          withBooking({}, async (booking) => {
            if (change === "restore") await booking.cancel();
            const before = await booking.readState();
            const seen = await booking.readFacts();
            const mailed = booking.mailed().length;

            booking.failDotyposReads(true);
            expect(Result.isFailure(await booking[change](seen))).toBe(true);
            expect(await booking.readState()).toEqual(before);

            booking.failDotyposReads(false);
            booking.afterDetailsRead(() => booking.failDotyposReads(true));
            expect(await booking[change](seen)).toMatchObject({
              failure: { reason: "dotypos_failed" },
            });
            expect((await booking.readState()).dotypos).toBe(before.dotypos);
            expect(booking.mailed()).toHaveLength(mailed);

            booking.failDotyposReads(false);
            booking.afterDetailsRead(() => {});
            expect(
              await booking[change](await booking.readFacts())
            ).toMatchObject({ success: { email: "sent" } });
          })
      );

      test("is reported as restored to the second of two staff who confirm the same restore", () =>
        withBooking({}, async (booking) => {
          await booking.cancel();
          const seen = await booking.readFacts();

          const results = await Promise.all([
            booking.restore(seen),
            booking.restore(seen),
          ]);

          expect(
            results
              .map((result) =>
                Result.isSuccess(result)
                  ? result.success.outcome
                  : result.failure.reason
              )
              .toSorted()
          ).toEqual(["already_confirmed", "restored"]);
          expect(booking.mailed()).toHaveLength(2);
        }));
    });

    test("a restored booking takes its entry again, each time", () =>
      withBooking({ usedBefore: 4 }, async (booking) => {
        for (let round = 0; round < 2; round++) {
          await booking.cancel();
          expect((await booking.readPack()).entriesLeft).toBe(1);

          expect(await booking.restore()).toMatchObject({
            success: { outcome: "restored", email: "sent" },
          });

          expect(await booking.readClaim()).toBe("consumed");
          expect(await booking.readPack()).toMatchObject({
            status: "depleted",
            entriesLeft: 0,
          });
        }
        expect(await booking.restore()).toMatchObject({
          success: { outcome: "already_confirmed" },
        });
        expect(booking.mailed()).toHaveLength(4);
      }));

    test("a restoration email sent later still says its restore took the entry back", () =>
      withBooking({}, async (booking) => {
        await booking.cancel();
        booking.emailProvider.respondWith(() => "refuse");
        expect(await booking.restore()).toMatchObject({
          success: { outcome: "restored", email: "failed" },
        });
        booking.emailProvider.respondWith(() => "accept");
        expect(await booking.restore()).toMatchObject({
          success: { outcome: "already_confirmed", email: "sent" },
        });

        const [refused, sent] = booking.emailProvider.requests().slice(-2);
        expect(sent?.key).toBe(requireValue(refused, "first try").key);
        expect(sent?.payload).toBe(refused?.payload);
      }));

    test.each([
      [
        "the last entry went to another booking",
        { usedBefore: 4 },
        async (booking: Booking) => {
          await booking.insertClaim(
            (await booking.bookAnother()).id,
            "2099-01-02"
          );
          await booking.query(
            "update pass_purchases set status = 'depleted' where id = $1",
            [booking.passId]
          );
        },
      ],
      [
        "the customer booked the day again",
        {},
        async (booking: Booking) => {
          await booking.reserve(snapshotDay);
        },
      ],
      [
        "the pack ends before the day",
        {},
        async (booking: Booking) => {
          await booking.query(
            "update pass_purchases set valid_until = '2098-12-01' where id = $1",
            [booking.passId]
          );
        },
      ],
    ] as const)(
      "refuses a restore before Dotypos when %s",
      (_reason, options, change) =>
        withBooking(options, async (booking) => {
          await booking.cancel();
          await change(booking);

          expect(await booking.restore()).toMatchObject({
            failure: { code: "not_restorable", reason: "entry_unavailable" },
          });

          expect(await booking.readState()).toEqual({
            workspace: "cancelled",
            dotypos: "CANCELLED",
          });
          expect(await booking.readClaim()).toBe("released");
        })
    );

    test("cancels in Dotypos again when the day is booked while a restore runs", () =>
      withBooking({}, async (booking) => {
        await booking.cancel();
        booking.duringRestore(async () => {
          await booking.reserve(snapshotDay);
        });

        expect(await booking.restore()).toMatchObject({
          failure: { reason: "entry_unavailable" },
        });

        expect(await booking.readState()).toEqual({
          workspace: "cancelled",
          dotypos: "CANCELLED",
        });
      }));

    test("restores a booking whose entry was never returned", () =>
      withBooking({}, async (booking) => {
        await booking.cancel();
        // As a cancellation recorded before entries were returned left it.
        await booking.query(
          "update pass_entry_claims set status = 'consumed' where reservation_id = $1",
          [booking.reservationId]
        );

        expect(Result.isSuccess(await booking.restore())).toBe(true);

        expect((await booking.readPack()).entriesLeft).toBe(4);
      }));
  }
);

/** What the first try left behind, before the days that then go by. */
const interruptions = {
  /** Dotypos couldn't be read, so nothing was asked of the booking. */
  untouched: async (booking: Booking) => {
    booking.failDotyposReads(true);
    await expect(booking.cancelPack()).rejects.toThrow();
    booking.failDotyposReads(false);
  },
  /** Dotypos refused, or failed without cancelling. */
  failed: async (booking: Booking) => {
    booking.failDotyposOnce();
    await booking.cancelPack();
  },
  /** The process stopped after claiming the booking. */
  cancelling: async (booking: Booking) => {
    await interruptions.failed(booking);
    await booking.query(
      "update workspace_reservations set reservation_state = 'cancelling', updated_at = now() - interval '5 minutes' where id = $1",
      [booking.reservationId]
    );
  },
  /** Dotypos reported a failure, then cancelled the booking after all. */
  "cancelled late": async (booking: Booking) => {
    await interruptions.failed(booking);
    booking.changeInDotypos("CANCELLED");
  },
  /** Staff cancelled the booking in Dotypos while the change waited. */
  "cancelled by staff in Dotypos": async (booking: Booking) => {
    await interruptions.untouched(booking);
    booking.changeInDotypos("CANCELLED");
    await booking.see(Temporal.Now.instant());
  },
  /** The process stopped between cancelling and releasing the entry. */
  "cancelled, entry not released": async (booking: Booking) => {
    await booking.cancelPack();
    await booking.query(
      "update pass_entry_claims set status = 'consumed' where reservation_id = $1",
      [booking.reservationId]
    );
    await booking.query(
      "update pass_administration_changes set completed_at = null where pass_id = $1",
      [booking.passId]
    );
  },
} as const;

const packOutcome = async (booking: Booking) => ({
  ...(await booking.readState()),
  claim: await booking.readClaim(),
  mails: booking.mailed().length,
});
const gone = {
  workspace: "cancelled",
  dotypos: "CANCELLED",
  claim: "released",
  mails: 1,
};
const kept = {
  workspace: "confirmed",
  dotypos: "CONFIRMED",
  claim: "consumed",
  mails: 0,
};

describe.skipIf(!testDatabase)(
  "Pack cancellations that finish late, on disposable Postgres",
  () => {
    const in3Days = date(today.add({ days: 3 }).toString());

    test.each(
      (
        [
          ["untouched", gone, kept, kept],
          ["failed", gone, gone, gone],
          ["cancelling", gone, gone, gone],
          ["cancelled late", gone, gone, gone],
          ["cancelled by staff in Dotypos", gone, gone, gone],
          ["cancelled, entry not released", gone, gone, gone],
        ] as const
      ).flatMap(([state, ...outcomes]) =>
        (["before the day", "on the day", "after the day"] as const).map(
          (when, index) => ({
            state,
            when,
            days: index + 2,
            outcome: requireValue(outcomes[index], "Expected an outcome"),
          })
        )
      )
    )("a booking left $state, finished $when", ({ state, days, outcome }) =>
      withBooking({ day: in3Days }, async (booking) => {
        await interruptions[state](booking);
        expect((await booking.readPack()).status).toBe("cancelled");
        await booking.daysGoBy(days);

        expect((await booking.retryPackCancellation()).completedAt).not.toBe(
          null
        );

        expect(await packOutcome(booking)).toEqual(outcome);
      })
    );

    test("a started cancellation Dotypos keeps refusing holds the change after the day too", () =>
      withBooking({ day: in3Days }, async (booking) => {
        await interruptions.failed(booking);
        await booking.daysGoBy(4);
        booking.failDotyposOnce();

        expect(await booking.retryPackCancellation()).toMatchObject({
          completedAt: null,
          transferProgress: { conflicts: [yesterday] },
        });
        expect(booking.mailed()).toEqual([]);

        await booking.retryPackCancellation();
        expect(await packOutcome(booking)).toEqual(gone);
      }));

    test.each([
      ["to today", 5, 0, kept],
      ["to an earlier day that has passed", 5, -1, kept],
      ["to a later day", 1, 6, gone],
    ] as const)(
      "judges an untouched booking staff moved %s by its day in Dotypos",
      (_where, booked, moved, outcome) =>
        withBooking(
          { day: date(today.add({ days: booked + 1 }).toString()) },
          async (booking) => {
            await interruptions.untouched(booking);
            await booking.daysGoBy(booked === 1 ? 2 : 1);
            booking.moveInDotypos(date(today.add({ days: moved }).toString()));
            expect(
              (await booking.retryPackCancellation()).completedAt
            ).not.toBeNull();
            expect(await packOutcome(booking)).toEqual(outcome);
          }
        )
    );

    test("names a moved booking Dotypos refuses to cancel by its day there", () =>
      withBooking({ day: in3Days }, async (booking) => {
        booking.moveInDotypos(date(today.add({ days: 7 }).toString()));
        booking.failDotyposOnce();
        expect(await booking.cancelPack()).toMatchObject({
          completedAt: null,
          transferProgress: {
            conflicts: [today.add({ days: 7 }).toString()],
          },
        });
      }));

    describe("a booking staff cancelled in Dotypos that Workspace hadn't noticed", () => {
      const quiet = {
        workspace: "cancelled",
        dotypos: "CANCELLED",
        claim: "consumed",
        mails: 0,
      };
      const undecided = { ...quiet, workspace: "confirmed" };
      const midnight = today.toZonedDateTime("Europe/Prague").toInstant();
      /** Its day is `days - 3` days ago once the change is tried again. */
      const unnoticed = async (booking: Booking, days: number) => {
        await interruptions.untouched(booking);
        await booking.daysGoBy(days);
        booking.changeInDotypos("CANCELLED");
      };

      test.each([
        ["on its day", 3, undefined, gone],
        ["on its day, changed today", 3, midnight, gone],
        [
          "a second before its day ended",
          4,
          midnight.subtract({ seconds: 1 }),
          gone,
        ],
        ["as its day ended", 4, midnight, quiet],
      ] as const)("cancelled %s", (_when, days, changedAt, outcome) =>
        withBooking({ day: in3Days }, async (booking) => {
          await unnoticed(booking, days);
          booking.dateDotyposChange(changedAt);

          expect(
            (await booking.retryPackCancellation()).completedAt
          ).not.toBeNull();
          expect(await packOutcome(booking)).toEqual(outcome);
          expect(booking.dotyposCancellations()).toBe(0);
        })
      );

      test("a first sighting in time outlasts a later edit in Dotypos", () =>
        withBooking({ day: in3Days }, async (booking) => {
          await unnoticed(booking, 4);
          await booking.see(midnight.subtract({ hours: 1 }));
          booking.dateDotyposChange(midnight.add({ seconds: 1 }));
          await booking.retryPackCancellation();
          expect(await packOutcome(booking)).toEqual(gone);
        }));

      test.each([
        ["has no change date", undefined, "yes", "released"],
        ["has no change date", undefined, "no", "consumed"],
        [
          "was edited after Workspace saw it",
          Temporal.Now.instant(),
          "yes",
          "released",
        ],
      ] as const)(
        "waits for staff when it %s (changed %s), and follows the answer %s",
        (_why, changedAt, answer, claim) =>
          withBooking({ day: in3Days }, async (booking) => {
            await unnoticed(booking, 4);
            if (changedAt) await booking.see(midnight);
            booking.dateDotyposChange(changedAt);

            // Trying again never decides it.
            for (let attempt = 0; attempt < 2; attempt++) {
              expect(await booking.retryPackCancellation()).toMatchObject({
                completedAt: null,
                transferProgress: {
                  conflicts: [],
                  undecided: [
                    { reservationId: booking.reservationId, day: yesterday },
                  ],
                },
              });
              expect(await packOutcome(booking)).toEqual(undecided);
            }

            expect(await booking.heldPassChanges()).toMatchObject([
              {
                change: "cancel",
                undecidedBookings: [
                  { reservationId: booking.reservationId, day: yesterday },
                ],
              },
            ]);

            const bookingUpdatedAt = changedAt?.toString() ?? null;
            expect(
              await booking.cancel({
                dotyposCancellation: { bookingUpdatedAt },
              })
            ).toMatchObject({ failure: { reason: "cancelled_in_dotypos" } });
            expect(
              await booking.cancel({
                dotyposCancellation: {
                  bookingUpdatedAt,
                  cancelledInTime: answer === "yes",
                },
              })
            ).toMatchObject({ success: { outcome: "cancelled" } });

            expect(await booking.retryPackCancellation()).toMatchObject({
              transferProgress: { undecided: [] },
            });
            expect(await packOutcome(booking)).toEqual({ ...gone, claim });
          })
      );

      test("one cancelled late is recorded after an interrupted first try too", () =>
        withBooking({ day: in3Days }, async (booking) => {
          await unnoticed(booking, 4);
          booking.dateDotyposChange(midnight);
          await booking.retryPackCancellation();
          // As if that try had stopped before it recorded the cancellation.
          await booking.query(
            "update workspace_reservations set reservation_state = 'cancellation_failed', reservation_cancelled_at = null where id = $1",
            [booking.reservationId]
          );
          await booking.query(
            "update pass_administration_changes set completed_at = null where pass_id = (select pass_id from pass_entry_claims where reservation_id = $1)",
            [booking.reservationId]
          );

          expect(
            (await booking.retryPackCancellation()).completedAt
          ).not.toBeNull();
          expect(await packOutcome(booking)).toEqual(quiet);
        }));
    });

    test("a booking entered up to the request and moved later stays", () =>
      withBooking({ day: date(today.toString()) }, async (booking) => {
        booking.moveInDotypos(in3Days);
        expect((await booking.cancelPack()).completedAt).not.toBeNull();
        expect(await packOutcome(booking)).toEqual(kept);
      }));

    test("a booking staff first tried to cancel after its day keeps its entry spent", () =>
      withBooking({ day: tomorrow }, async (booking) => {
        await interruptions.untouched(booking);
        await booking.daysGoBy(2);
        booking.failDotyposOnce();
        await booking.cancel();

        expect(
          (await booking.retryPackCancellation()).completedAt
        ).not.toBeNull();
        expect(await booking.readClaim()).toBe("consumed");
        expect(booking.mailed()).toEqual([]);
      }));
  }
);

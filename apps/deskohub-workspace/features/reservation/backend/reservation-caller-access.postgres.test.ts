import { ConfiguredCloudTasksPublisher } from "@deskohub/workspace-backend/shared/backend/queue/configured-cloud-tasks-publisher";
import "@/shared/testing/workspace-test-env";

import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { DotyposReservationIdSchema } from "@deskohub/dotypos";
import { NexiOrderIdSchema } from "@deskohub/nexi";
import { testEmailAddress } from "@deskohub/test-email";
import {
  CallerContextLive,
  CheckoutRpcHandlers,
  ReservationAccessRpcHandlers,
  ReservationInviteeRpcHandlers,
  ReservationInvoiceRpcHandlers,
} from "@deskohub/workspace-backend";
import { WorkspaceSessionAuthority } from "@deskohub/workspace-backend/features/account/auth/rpc-session";
import { ReservationInvoiceService } from "@deskohub/workspace-backend/features/accounting/backend/reservation-invoice.service";
import { manageReservationInvoiceOver } from "@deskohub/workspace-backend/features/accounting/reservation-invoice-rpc-handlers";
import { onlyReleased } from "@deskohub/workspace-backend/features/feature-flags/backend/fixed-release-switches.test-utils";
import {
  getReservationAccessCookieName,
  issueReservationAccessCookie,
  openReservationAccessCookie,
} from "@deskohub/workspace-backend/features/reservation/backend/reservation-access-cookie";
import { issueReservationInvitationCookie } from "@deskohub/workspace-backend/features/reservation/backend/reservation-invitation-capability";
import {
  recordReservationInvitees,
  sealReservationPeople,
} from "@deskohub/workspace-backend/features/reservation-invitees/backend/reservation-invitees.service";
import { ReviewAccounts } from "@deskohub/workspace-backend/features/review-accounts/backend/review-accounts.repository";
import { getReviewSampleReservations } from "@deskohub/workspace-backend/features/review-accounts/backend/review-sandbox-reservation";
import { normalizedCoworkReservationOrderSchema } from "@deskohub/workspace-domain/features/reservation/normalized-reservation-order";
import { InviteeEmail } from "@deskohub/workspace-domain/features/reservation-invitees/invitee-email";
import {
  Caller,
  CheckoutRpcs,
  layerCallerContextClient,
  ReservationAccessRpcs,
  ReservationInviteeRpcs,
  ReservationInvoiceRpcs,
  ReservationInvoiceUnavailable,
} from "@deskohub/workspace-rpc";
import {
  ConfigProvider,
  Effect,
  Layer,
  Logger,
  Option,
  References,
  Result,
  Schema,
} from "effect";
import { RpcTest } from "effect/rpc";
import { WorkspaceDatabase } from "@/db/database.service";
import { WorkspaceDatabaseAdvisoryLock } from "@/db/postgres-advisory-lock";
import { paymentAttempts } from "@/db/schema";
import type { CustomerAccountId } from "@/features/account/customer-account";
import { makeAccountingDocumentSnapshot } from "@/features/accounting/accounting-document-snapshot";
import { recordAccountingDocumentSnapshot } from "@/features/accounting/backend/accounting-document-snapshots.test-utils";
import { AccountingSnapshotKeyService } from "@/features/accounting/backend/accounting-snapshot-key.service";
import { testAccountingStorage } from "@/features/accounting/backend/accounting-storage.test-utils";
import { paymentAttemptIdSchema } from "@/features/checkout/checkout-identifiers";
import {
  buildCoworkReservationQuote,
  type CoworkReservationQuoteOrder,
} from "@/features/checkout/checkout-quote.test-utils";
import { orderIdSchema } from "@/features/order";
import {
  type WorkspaceReservationId,
  workspaceReservationIdSchema,
} from "@/features/reservation/persistence-contracts";
import { ReservationInviteeEmailKeys } from "@/features/reservation-invitees/backend/reservation-invitee-email-keys.service";
import {
  syntheticDotyposCustomerId,
  workspaceFixtures,
} from "@/shared/testing/workspace-fixtures.test-utils";
import {
  createWorkspacePostgresSuiteDatabase,
  requireTestDatabase,
} from "@/shared/testing/workspace-postgres-test-database.test-utils";

/*
 * Who each backend call about a booking lets in, through the real handlers,
 * signed cookies and stored reservations. The booking is paid, so an
 * authorized call answers differently from a refused one without a payment
 * provider, and Dotypos refuses every request.
 */

const testDatabase = await createWorkspacePostgresSuiteDatabase(
  "reservation_caller_access"
);
const dotypos = Bun.serve({
  hostname: "127.0.0.1",
  port: 0,
  fetch: () => new Response("Synthetic refusal", { status: 400 }),
});
afterAll(async () => {
  await dotypos.stop(true);
  await testDatabase?.close();
});

const locale = "en-US";
const syntheticKey = Buffer.alloc(32, 7).toString("base64url");
const configuration = ConfigProvider.layer(
  ConfigProvider.fromUnknown({
    WORKSPACE_DEPLOYMENT_STAGE: "preview",
    RESERVATION_ACCESS_TOKEN_SECRET: syntheticKey,
    CHECKOUT_PAY_STATE_KEYS: `synthetic:${syntheticKey}`,
    ACCOUNTING_DOCUMENT_SNAPSHOT_ACTIVE_KEY_ID: "K202608",
    ACCOUNTING_DOCUMENT_SNAPSHOT_KEY_K202608:
      "synthetic accounting snapshot secret!",
    DOTYPOS_API_URL: dotypos.url.origin,
    DOTYPOS_BRANCH_ID: "1",
    DOTYPOS_CLIENT_ID: "synthetic-client",
    DOTYPOS_CLIENT_SECRET: "synthetic-client-secret",
    DOTYPOS_CLOUD_ID: "1",
    DOTYPOS_EMPLOYEE_ID: "1",
    DOTYPOS_REFRESH_TOKEN: "synthetic-refresh-token",
    GOOGLE_CALENDAR_SERVICE_ACCOUNT_EMAIL: testEmailAddress("calendar"),
    GOOGLE_CALENDAR_PRIVATE_KEY: "synthetic-private-key",
    GOOGLE_CALENDAR_WORKSPACE_LIMITATIONS_ID: "synthetic-limitations",
    GOOGLE_CALENDAR_SALES_ID: "synthetic-sales",
    IGLOOHOME_ALGOPIN_TARGET_DEVICE_ID: "synthetic-device",
    // Some layers open the process's own pool, on the suite's database here.
    DATABASE_URL:
      testDatabase?.pool.options.connectionString ??
      "postgresql://synthetic@127.0.0.1:1/unused",
    RESEND_API_KEY: "synthetic-resend-key",
  })
);

type Session = {
  readonly accountId: CustomerAccountId;
  readonly email: string;
};
type Visitor = { readonly cookie?: string; readonly session?: Session };

/** The access cookie `orderId`'s emailed link sets, issued `age` ago. */
const accessCookie = (
  orderId: WorkspaceReservationId,
  age: Temporal.Duration = Temporal.Duration.from({ seconds: 0 })
) => {
  const issuedAt = Date.now() - age.total("milliseconds");
  return Effect.runPromise(
    issueReservationAccessCookie(
      {
        orderId,
        capability: {
          orderId,
          locale,
          issuedAtEpochMilliseconds: issuedAt,
          expiresAtEpochMilliseconds: issuedAt + 24 * 60 * 60 * 1000,
        },
      },
      { now: () => issuedAt }
    ).pipe(Effect.provide(configuration))
  );
};

const seedBooking = async () => {
  const database = requireTestDatabase(testDatabase);
  const fixtures = workspaceFixtures(database.db);
  const customer = syntheticDotyposCustomerId();
  const owner = await Effect.runPromise(
    fixtures.account("caller-access-owner", { linkedCustomer: customer })
  );
  const guest = await Effect.runPromise(
    fixtures.account("caller-access-guest", {
      linkedCustomer: syntheticDotyposCustomerId(),
    })
  );
  const stranger = await Effect.runPromise(
    fixtures.account("caller-access-stranger", {
      linkedCustomer: syntheticDotyposCustomerId(),
    })
  );
  const paymentAttemptId = paymentAttemptIdSchema.make(crypto.randomUUID());
  const dotyposReservationId = DotyposReservationIdSchema.make(
    `synthetic-${crypto.randomUUID()}`
  );
  const order = {
    entryTier: "open-space",
    coffee: true,
  } satisfies CoworkReservationQuoteOrder;
  const billing = { purpose: "personal", invoice: "none" } as const;

  const { orderId, inviteeId } = await Effect.runPromise(
    Effect.flatMap(WorkspaceDatabase, ({ db, transaction }) =>
      transaction(
        Effect.gen(function* () {
          const reservation = yield* workspaceFixtures(db).reservation({
            stage: {
              reservation: "confirmed",
              payment: "paid",
              fulfillment: "fulfilled",
            },
            customer,
            details: { kind: "table", seats: 4, durationMinutes: 60 },
            overrides: {
              dotyposReservationId,
              activePaymentAttemptId: paymentAttemptId,
              reservationPurpose: "personal",
              reservationContactAttends: true,
            },
          });
          const snapshot = makeAccountingDocumentSnapshot({
            workspaceReservationId: reservation.id,
            dotyposReservationId,
            dotyposCustomerId: customer,
            locale,
            prepared: {
              kind: "cowork",
              reservation: Schema.decodeUnknownSync(
                normalizedCoworkReservationOrderSchema
              )({
                kind: "cowork",
                ...order,
                date: "2099-01-01",
                name: "Synthetic Customer",
                email: owner.email,
                phone: "+420 700 000 000",
                billing,
              }),
              quote: buildCoworkReservationQuote(order),
            },
          });
          const { expectedPrice } = snapshot.quote.payment;
          yield* db.insert(paymentAttempts).values({
            id: paymentAttemptId,
            workspaceReservationId: reservation.id,
            orderId: orderIdSchema.make(reservation.id),
            provider: "nexi",
            providerOrderId: NexiOrderIdSchema.make(
              `synthetic-${crypto.randomUUID()}`
            ),
            state: "paid",
            amountValue: expectedPrice.value,
            amountExponent: expectedPrice.exponent,
            currency: expectedPrice.currency,
          });
          yield* recordAccountingDocumentSnapshot({
            paymentAttemptId,
            snapshot,
          }).pipe(
            Effect.provide(
              testAccountingStorage(
                database.layer,
                AccountingSnapshotKeyService.Default
              )
            )
          );
          const people = yield* sealReservationPeople(
            {
              contactAttends: true,
              invitees: [InviteeEmail.make(guest.email.toLowerCase())],
            },
            Temporal.Now.instant().add({ hours: 24 })
          );
          const [invitee] = yield* recordReservationInvitees(
            reservation.id,
            people
          );
          if (!invitee) return yield* Effect.die("Expected an invitee");
          return { orderId: reservation.id, inviteeId: invitee.id };
        })
      )
    ).pipe(
      Effect.provide(
        Layer.merge(database.layer, ReservationInviteeEmailKeys.Live).pipe(
          Layer.provideMerge(configuration)
        )
      )
    )
  );
  const invitation = await Effect.runPromise(
    issueReservationInvitationCookie({ orderId, inviteeId, locale }).pipe(
      Effect.provide(configuration)
    )
  );
  return { orderId, inviteeId, owner, guest, stranger, invitation };
};

type Booking = Awaited<ReturnType<typeof seedBooking>>;

/** Runs a call as `visitor` and returns its outcome with what it logged. */
const callAs = async <A, E>(
  { cookie, session }: Visitor,
  call: Effect.Effect<
    A,
    E,
    | Caller
    | Effect.Services<
        typeof checkout | typeof access | typeof invitees | typeof invoices
      >
  >,
  referrals = false
) => {
  const database = requireTestDatabase(testDatabase);
  const logs: string[] = [];
  const caller = {
    correlationId: crypto.randomUUID(),
    locale,
    clientAddress: Option.none(),
    userAgent: Option.none(),
    ...(cookie && { cookie }),
  } as const;
  const process = Layer.mergeAll(
    ReviewAccounts.Default.pipe(Layer.provide(database.layer)),
    database.layer,
    referrals ? onlyReleased("referrals") : onlyReleased(),
    WorkspaceDatabaseAdvisoryLock.makeLayer(database.databasePool),
    ConfiguredCloudTasksPublisher,
    Layer.succeed(WorkspaceSessionAuthority, {
      getSession: async () =>
        session
          ? {
              user: {
                id: session.accountId,
                email: session.email,
                emailVerified: true,
                name: "Synthetic customer",
                createdAt: new Date(0),
                updatedAt: new Date(0),
              },
            }
          : null,
    })
  );
  const outcome = await Effect.runPromise(
    call.pipe(
      Effect.result,
      Effect.scoped,
      Effect.provide(
        Layer.mergeAll(
          CheckoutRpcHandlers,
          ReservationAccessRpcHandlers,
          ReservationInviteeRpcHandlers,
          ReservationInvoiceRpcHandlers,
          CallerContextLive,
          layerCallerContextClient(caller),
          Layer.succeed(Caller, caller)
        ).pipe(
          Layer.provideMerge(process),
          Layer.provideMerge(
            Logger.layer([
              Logger.make(({ message, fiber }) => {
                logs.push(
                  JSON.stringify([
                    message,
                    fiber.getRef(References.CurrentLogAnnotations),
                  ])
                );
              }),
            ])
          ),
          Layer.provideMerge(configuration)
        )
      )
    )
  );
  return { outcome, logged: (text: string) => logs.join("\n").includes(text) };
};

const checkout = RpcTest.makeClient(CheckoutRpcs, { flatten: true });
const access = RpcTest.makeClient(ReservationAccessRpcs, { flatten: true });
const invitees = RpcTest.makeClient(ReservationInviteeRpcs, { flatten: true });
const invoices = RpcTest.makeClient(ReservationInvoiceRpcs, { flatten: true });

/** Whom a call let the visitor in as, `refused`, or an unexpected outcome. */
type Decision = string;
type Call = (booking: Booking, visitor: Visitor) => Promise<Decision>;

/** Names an outcome that is neither the expected grant nor refusal. */
const unexpected = <Outcome>(outcome: Outcome) =>
  `unexpected: ${JSON.stringify(outcome)}`;

/** Logged once an authorized invitee call reaches the Dotypos read. */
const dotyposReadFailure = '"_tag":"WorkspaceReservationDetailsError"';

const calls = {
  "Checkout.statusPage": async ({ orderId }, visitor) => {
    const { outcome } = await callAs(
      visitor,
      Effect.flatMap(checkout, (client) =>
        client("Checkout.statusPage", {
          orderId,
          returnOutcome: "unknown",
          provider: "nexi",
          referralCode: "RFL12345",
        })
      )
    );
    if (Result.isFailure(outcome)) return "unexpected status load failure";
    const page = outcome.success.result;
    if (page.kind !== "reservation") return "unexpected order kind";
    if (page.status.status === "not_found") {
      if (
        page.recordedRefund !== undefined ||
        page.reviewSandbox ||
        page.forgetReferral
      )
        return "unexpected private detail";
      return "refused";
    }
    return "customer";
  },
  "Checkout.refreshReservationStatus": async ({ orderId }, visitor) => {
    const { outcome } = await callAs(
      visitor,
      Effect.flatMap(checkout, (client) =>
        client("Checkout.refreshReservationStatus", {
          orderId,
          returnOutcome: "unknown",
          provider: "nexi",
        })
      )
    );
    if (Result.isFailure(outcome)) return unexpected(outcome);
    const { authorized, status } = outcome.success.result;
    if (authorized) return "customer";
    return status.status === "not_found" ? "refused" : unexpected(outcome);
  },
  "Checkout.reopenPaymentPage": async ({ orderId }, visitor) => {
    const { outcome } = await callAs(
      visitor,
      Effect.flatMap(checkout, (client) =>
        client("Checkout.reopenPaymentPage", { orderId })
      )
    );
    if (Result.isFailure(outcome)) return unexpected(outcome);
    const { result } = outcome.success;
    if (result.state === "not_found") return "refused";
    return result.state === "closed" && result.reason === "paid"
      ? "customer"
      : unexpected(outcome);
  },
  // Both answers read "refused"; the log says which one it was.
  "Checkout.preparePaymentRetry": async ({ orderId }, visitor) => {
    const { outcome, logged } = await callAs(
      visitor,
      Effect.flatMap(checkout, (client) =>
        client("Checkout.preparePaymentRetry", { orderId })
      )
    );
    if (
      Result.isFailure(outcome) ||
      outcome.success.result.retry.state !== "refused"
    )
      return unexpected(outcome);
    if (logged('"state":"not_found"')) return "refused";
    return logged('"reason":"paid"') ? "customer" : unexpected(outcome);
  },
  "ReservationAccess.state": async ({ orderId }, visitor) => {
    const { outcome } = await callAs(
      visitor,
      Effect.flatMap(access, (client) =>
        client("ReservationAccess.state", { orderId })
      )
    );
    if (Result.isFailure(outcome)) return unexpected(outcome);
    const view = outcome.success;
    if (view.state === "invalid_link") return "refused";
    return view.state === "unavailable" && view.reason === "lookup-failed"
      ? (view.viewer ?? "customer")
      : unexpected(outcome);
  },
  "ReservationInvitees.add": async ({ orderId }, visitor) => {
    const { outcome, logged } = await callAs(
      visitor,
      Effect.flatMap(invitees, (client) =>
        client("ReservationInvitees.add", {
          orderId,
          emails: [testEmailAddress("caller-access-added")],
        })
      )
    );
    if (Result.isFailure(outcome))
      return logged(dotyposReadFailure) ? "customer" : unexpected(outcome);
    const { result } = outcome.success;
    return result.status === "refused" && result.reason === "not-found"
      ? "refused"
      : unexpected(outcome);
  },
  // Both answers read as unavailable; the log says which one it was.
  "ReservationInvitees.resend": async ({ orderId, inviteeId }, visitor) => {
    const { outcome, logged } = await callAs(
      visitor,
      Effect.flatMap(invitees, (client) =>
        client("ReservationInvitees.resend", { orderId, inviteeId })
      )
    );
    if (Result.isSuccess(outcome)) return unexpected(outcome);
    if (logged('"_tag":"InvitationResendRefused"')) return "refused";
    return logged(dotyposReadFailure) ? "customer" : unexpected(outcome);
  },
  "ReservationInvoice.state": async ({ orderId }, visitor) => {
    const { outcome } = await callAs(
      visitor,
      Effect.flatMap(invoices, (client) =>
        client("ReservationInvoice.state", { orderId })
      )
    );
    if (Result.isFailure(outcome)) return unexpected(outcome);
    if (outcome.success === "create") return "customer";
    return outcome.success === "unavailable" ? "refused" : unexpected(outcome);
  },
  // The service opens the cookie it is handed, as the real one does before
  // it writes to Dotypos and sends email.
  "ReservationInvoice.manage": async ({ orderId }, visitor) => {
    const { outcome } = await callAs(
      visitor,
      manageReservationInvoiceOver(
        Layer.mock(ReservationInvoiceService)({
          resendPostOrderInvoice: (input) =>
            openReservationAccessCookie({
              orderId: input.orderId,
              value: input.accessCookie ?? "",
            }).pipe(Effect.orDie, Effect.asVoid),
        })
      )({ operation: "resend", orderId })
    );
    if (Result.isSuccess(outcome)) return "customer";
    return outcome.failure instanceof ReservationInvoiceUnavailable
      ? "refused"
      : unexpected(outcome);
  },
} satisfies Record<string, Call>;

const invoiceCalls = new Set([
  "ReservationInvoice.state",
  "ReservationInvoice.manage",
]);

const decisions = async (booking: Booking, visitor: Visitor) =>
  Object.fromEntries(
    await Promise.all(
      Object.entries(calls).map(
        async ([name, call]) => [name, await call(booking, visitor)] as const
      )
    )
  );

/** `decision` for every call, but what `except` answers instead. */
const everyCall = (
  decision: Decision,
  except: (name: string) => Decision | undefined = () => undefined
) =>
  Object.fromEntries(
    Object.keys(calls).map((name) => [name, except(name) ?? decision])
  );

describe.skipIf(testDatabase === null)(
  "who each call about a booking lets in",
  () => {
    let booking: Booking;
    let other: WorkspaceReservationId;
    let name: string;
    let value: string;

    beforeAll(async () => {
      booking = await seedBooking();
      other = workspaceReservationIdSchema.make(crypto.randomUUID());
      ({ name, value } = await accessCookie(booking.orderId));
    });

    const signedIn = (session: Session): Visitor => ({
      cookie: "__Secure-better-auth.session_token=synthetic-session",
      session,
    });

    test("refuses a caller without a cookie", async () => {
      expect(await decisions(booking, {})).toEqual(everyCall("refused"));
    });

    test("the installed status page returns review samples only to their reviewer", async () => {
      const db = requireTestDatabase(testDatabase).db;
      const reviewer = await Effect.runPromise(
        workspaceFixtures(db).account("status-reviewer", { review: true })
      );
      for (const { orderId } of getReviewSampleReservations(
        reviewer.accountId,
        Temporal.Now.instant()
      )) {
        const page = async (visitor: Visitor) => {
          const { outcome } = await callAs(
            visitor,
            Effect.flatMap(checkout, (client) =>
              client("Checkout.statusPage", {
                orderId,
                returnOutcome: "success",
                provider: "nexi",
                referralCode: "RFL12345",
              })
            ),
            true
          );
          if (
            Result.isFailure(outcome) ||
            outcome.success.result.kind !== "reservation"
          )
            throw new Error("Missing sample status");
          return outcome.success.result;
        };
        const own = await page(signedIn(reviewer));
        expect(own).toMatchObject({
          reviewSandbox: true,
          status: { status: "fulfilled", orderId, returnOutcome: "success" },
          signInRequired: false,
        });
        expect(own.forgetReferral).toBeUndefined();
        expect(own.recordedRefund).toBeUndefined();
        const hidden = await page(signedIn(booking.owner));
        expect(hidden).toEqual({
          kind: "reservation",
          status: { orderId, status: "not_found", returnOutcome: "success" },
          analytics: [],
          signInRequired: false,
        });
        expect(await page({})).toEqual({ ...hidden, signInRequired: true });
      }
    });

    test("only forgets a released referral after an authorized paid visit with a remembered code", async () => {
      const settlement = async (
        visitor: Visitor,
        release: boolean,
        referralCode?: string
      ) => {
        const { outcome } = await callAs(
          visitor,
          Effect.flatMap(checkout, (client) =>
            client("Checkout.statusPage", {
              orderId: booking.orderId,
              returnOutcome: "success",
              provider: "nexi",
              ...(referralCode !== undefined && { referralCode }),
            })
          ),
          release
        );
        if (
          Result.isFailure(outcome) ||
          outcome.success.result.kind !== "reservation"
        )
          throw new Error("Missing reservation status");
        return outcome.success.result.forgetReferral;
      };
      const buyer = { cookie: `${name}=${value}` };
      const code = "RFL12345";
      expect(await settlement(buyer, true, code)).toBe(true);
      expect(await settlement(buyer, false, code)).toBeUndefined();
      expect(await settlement(buyer, true)).toBeUndefined();
      expect(await settlement(buyer, true, "not a code")).toBeUndefined();
      expect(
        await settlement(signedIn(booking.stranger), true, code)
      ).toBeUndefined();
    });

    test("lets in the booking's own cookie", async () => {
      expect(await decisions(booking, { cookie: `${name}=${value}` })).toEqual(
        everyCall("customer")
      );
    });

    test("refuses another order's cookie, under its name or this order's", async () => {
      const foreign = await accessCookie(other);
      for (const cookie of [
        `${foreign.name}=${foreign.value}`,
        `${name}=${foreign.value}`,
        // This order's value under the other order's name isn't looked at.
        `${foreign.name}=${value}`,
      ]) {
        expect(await decisions(booking, { cookie })).toEqual(
          everyCall("refused")
        );
      }
    });

    test("refuses an expired cookie", async () => {
      const expired = await accessCookie(
        booking.orderId,
        // Longer than any browser keeps a cookie.
        Temporal.Duration.from({ hours: 401 * 24 })
      );
      expect(
        await decisions(booking, { cookie: `${expired.name}=${expired.value}` })
      ).toEqual(everyCall("refused"));
    });

    test("refuses a malformed cookie", async () => {
      for (const malformed of ["", "synthetic", `${value}x`, `x${value}`]) {
        expect(
          await decisions(booking, { cookie: `${name}=${malformed}` })
        ).toEqual(everyCall("refused"));
      }
    });

    test("finds the booking's cookie among several", async () => {
      const foreign = await accessCookie(other);
      const cookie = [
        `${foreign.name}=${foreign.value}`,
        `${name}=${value}`,
        `${getReservationAccessCookieName("synthetic")}=garbage`,
      ].join("; ");
      expect(await decisions(booking, { cookie })).toEqual(
        everyCall("customer")
      );
    });

    test("reads the first of two cookies with the booking's name", async () => {
      expect(
        await decisions(booking, { cookie: `${name}=${value}; ${name}=stale` })
      ).toEqual(everyCall("customer"));
      expect(
        await decisions(booking, { cookie: `${name}=stale; ${name}=${value}` })
      ).toEqual(everyCall("refused"));
    });

    test("reads a quoted or percent-encoded cookie, which no browser sends", async () => {
      for (const encoded of [`"${value}"`, value.replace(".", "%2E")]) {
        expect(
          await decisions(booking, { cookie: `${name}=${encoded}` })
        ).toEqual(everyCall("customer"));
      }
    });

    test("lets in the signed-in owner without a cookie, except to the invoice", async () => {
      expect(await decisions(booking, signedIn(booking.owner))).toEqual(
        everyCall("customer", (call) =>
          invoiceCalls.has(call) ? "refused" : undefined
        )
      );
    });

    test("refuses a signed-in stranger", async () => {
      expect(await decisions(booking, signedIn(booking.stranger))).toEqual(
        everyCall("refused")
      );
    });

    test("shows an invited guest the door access alone", async () => {
      const accessAlone = everyCall("refused", (call) =>
        call === "ReservationAccess.state" ? "invitee" : undefined
      );
      const { invitation } = booking;
      expect(
        await decisions(booking, {
          cookie: `${invitation.name}=${invitation.value}`,
        })
      ).toEqual(accessAlone);
      expect(await decisions(booking, signedIn(booking.guest))).toEqual(
        accessAlone
      );
    });
  }
);

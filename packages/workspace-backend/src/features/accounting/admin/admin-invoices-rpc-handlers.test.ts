import { expect, test } from "bun:test";
import { testEmailAddress } from "@deskohub/test-email";
import {
  AdministrationDotyposCustomerId,
  AdministrationInvoiceId,
} from "@deskohub/workspace-admin-api";
import { customerAccountIdSchema } from "@deskohub/workspace-domain/features/account/customer-account";
import { InvoiceAdministrationNotFoundError } from "@deskohub/workspace-domain/features/accounting/admin/invoice-administration-identifier";
import { invoicePreviewIdSchema } from "@deskohub/workspace-domain/features/accounting/admin/invoice-preview-id";
import { InvoiceArchiveError } from "@deskohub/workspace-domain/features/accounting/invoice-archive";
import { InvoiceCancellationError } from "@deskohub/workspace-domain/features/accounting/invoice-cancellation";
import { InvoicePaymentError } from "@deskohub/workspace-domain/features/accounting/invoice-payment";
import { invoiceIdSchema } from "@deskohub/workspace-domain/features/accounting/manual-invoice";
import { plainDateStringSchema } from "@deskohub/workspace-domain/shared/utils/temporal";
import {
  type AdminInvoiceArchiveRejected,
  type AdminInvoiceCancellationRejected,
  type AdminInvoiceCustomerRejected,
  type AdminInvoicePaymentRejected,
  type AdminInvoiceReservationCancellationRejected,
  AdminInvoicesRpcs,
  layerCallerContextClient,
} from "@deskohub/workspace-rpc";
import {
  workspaceCacheTag,
  workspaceCacheTags,
} from "@deskohub/workspace-rpc/cache-tags";
import { Effect, Layer, Option, Result } from "effect";
import { RpcTest } from "effect/rpc";
import { QueuePublisher } from "../../../shared/backend/queue/queue-publisher";
import { CacheInvalidation } from "../../../shared/cache-invalidation";
import { inMemoryAdministrationActionLog } from "../../../shared/testing/administration-action-log-fixtures";
import {
  capturedCloudLog,
  crash,
  crashCauses,
  databaseFailure,
  databaseFailureCauses,
  expectFailureLogged,
} from "../../../shared/testing/cloud-log-fixtures";
import { CallerContextLive } from "../../../workspace-rpc-handlers";
import {
  RequireAdministratorLive,
  WorkspaceSessionAuthority,
} from "../../account/auth/rpc-session";
import { AdministrationReservationReads } from "../../administration/administration-reservation-reads.service";
import {
  ReservationAdministrationError,
  type ReservationCancellationFailureReason,
} from "../../administration/reservation-administration-error";
import { AccountRoleGrants } from "../../administrators/backend/account-role-grants.service";
import { ReviewAccounts } from "../../review-accounts/backend/review-accounts.repository";
import { InvoiceSettlement } from "../invoice-settlement";
import { adminInvoicesRpcHandlersOver } from "./admin-invoices-rpc-handlers";
import {
  type InvoiceAdministrationCustomerErrorReason,
  type InvoiceAdministrationDetail,
  InvoiceAdministrationService,
  InvoiceEmailAlreadyAcceptedError,
} from "./invoice-administration.service";
import { InvoiceBreadcrumbService } from "./invoice-breadcrumb.service";
import { InvoicePreviews } from "./invoice-previews.service";

const actionLog = inMemoryAdministrationActionLog();

const invoiceId = AdministrationInvoiceId.make(
  "8f1d5a4e-2b7c-4c1e-9a3f-1d2e3f4a5b6c"
);
const previewId = invoicePreviewIdSchema.make(
  "1b0c2d3e-4f5a-4b6c-8d7e-9f0a1b2c3d4e"
);
const actorAccountId = customerAccountIdSchema.make("synthetic-actor");
const reservationsTag = workspaceCacheTag(workspaceCacheTags.reservations);

const passInvoice: InvoiceAdministrationDetail = {
  id: invoiceId,
  invoiceNumber: "2026000001",
  issuedAt: "2026-11-30T10:00:00.000Z",
  customerId: AdministrationDotyposCustomerId.make("synthetic-customer"),
  customerName: "Synthetic Customer",
  reservationId: null,
  total: "3500",
  currency: "CZK",
  paymentStatus: "paid",
  source: "pass-purchase",
  passProduct: "unlimited",
  actor: null,
  delivery: { customer: "accepted", internal: "accepted" },
  needsAttention: false,
  cancellation: null,
  archivedAt: null,
  replacesInvoiceId: null,
  replacedByInvoiceId: null,
  cancellationPlan: {
    customerNotice: "not_owed",
    reservation: "none",
    passStaysActive: "unlimited",
    partialCreditAllowed: false,
    suggestedCreditAmount: null,
  },
  locale: "en-US",
  serviceDate: "2026-11-30",
  dueDate: null,
  paidOn: null,
  variableSymbol: null,
  lines: [{ description: "Unlimited pass", price: "3500" }],
  buyer: {
    kind: "person",
    legalName: "Synthetic Customer",
    address: {
      line1: "Test street 1",
      city: "Prague",
      postalCode: "100 00",
      country: "CZ",
    },
  },
  pdfUrl: `/admin/invoices/${invoiceId}/pdf`,
  settlement: InvoiceSettlement.NothingDue({ statedDueDate: null }),
};

// The contract restates the domain's refusal codes, so a code added on
// either side must be added on the other.
type Same<A, B> = [A] extends [B] ? ([B] extends [A] ? true : false) : false;
const restatedCodes: readonly true[] = [
  true satisfies Same<
    ReservationCancellationFailureReason,
    AdminInvoiceReservationCancellationRejected["reason"]
  >,
  true satisfies Same<
    InvoiceAdministrationCustomerErrorReason,
    AdminInvoiceCustomerRejected["reason"]
  >,
  true satisfies Same<
    InvoiceCancellationError["code"],
    AdminInvoiceCancellationRejected["code"]
  >,
  true satisfies Same<
    InvoiceArchiveError["code"],
    AdminInvoiceArchiveRejected["code"]
  >,
  true satisfies Same<
    InvoicePaymentError["code"],
    AdminInvoicePaymentRejected["code"]
  >,
];

type Scenario = {
  readonly caller?: "administrator" | "customer";
  readonly archive?: "archived" | "not-cancelled" | "missing" | "defect";
  readonly payment?: "already-paid" | "missing";
  readonly cancel?: "reservation-refused" | "restoration-refused";
  /** What reading or cancelling the invoice fails with. */
  readonly cancellationFailure?:
    | InvoiceCancellationError
    | ReservationAdministrationError;
};

const run = (
  scenario: Scenario,
  call: (
    client: Effect.Success<ReturnType<typeof makeClient>>
  ) => Effect.Effect<unknown, unknown>
) => {
  const calls: unknown[] = [];
  const log = capturedCloudLog();
  const invoices = Layer.mock(InvoiceAdministrationService)({
    retry: (id) =>
      Effect.fail(
        new InvoiceEmailAlreadyAcceptedError({
          invoiceId: id,
          message: "Synthetic explanation",
        })
      ),
    archive: (input) => {
      calls.push({ archive: input });
      switch (scenario.archive) {
        case "not-cancelled":
          return Effect.fail(
            new InvoiceArchiveError({
              code: "not_cancelled",
              invoiceId: invoiceIdSchema.make(invoiceId),
              message: "Only a cancelled invoice can be hidden.",
            })
          );
        case "missing":
          return Effect.fail(
            new InvoiceAdministrationNotFoundError({ invoiceId })
          );
        case "defect":
          return Effect.die(crash());
        default:
          return Effect.succeed({
            invoiceId,
            archivedAt: "2026-11-30T10:00:00Z",
            changed: true,
          });
      }
    },
    markPaid: (input) => {
      calls.push({ markPaid: input });
      switch (scenario.payment) {
        case "already-paid":
          return Effect.fail(
            new InvoicePaymentError({
              code: "already_paid",
              invoiceId: invoiceIdSchema.make(invoiceId),
              message: "The invoice is already paid.",
            })
          );
        case "missing":
          return Effect.fail(
            new InvoiceAdministrationNotFoundError({ invoiceId })
          );
        default:
          return Effect.succeed({
            invoiceId,
            paidOn: plainDateStringSchema.make(input.paidOn),
            changed: true,
          });
      }
    },
    get: () =>
      scenario.cancellationFailure instanceof InvoiceCancellationError
        ? Effect.fail(scenario.cancellationFailure)
        : Effect.succeed(passInvoice),
    cancel: () =>
      Effect.flatMap(Effect.serviceOption(CacheInvalidation), (invalidation) =>
        Option.isSome(invalidation)
          ? invalidation.value.invalidate([reservationsTag])
          : Effect.void
      ).pipe(
        Effect.andThen(
          Effect.fail(
            scenario.cancellationFailure ??
              new ReservationAdministrationError({
                code:
                  scenario.cancel === "restoration-refused"
                    ? "not_restorable"
                    : "not_cancellable",
                reason:
                  scenario.cancel === "restoration-refused"
                    ? "superseded"
                    : "pending_payment",
                message: "Synthetic refusal",
              })
          )
        )
      ),
  });
  const previews = Layer.mock(InvoicePreviews)({
    open: (input) => {
      calls.push({ open: input });
      return Effect.succeed(Option.none());
    },
  });
  const reads = Layer.mock(AdministrationReservationReads)({});
  const breadcrumbs = Layer.mock(InvoiceBreadcrumbService)({
    getInvoiceNumber: (id) => {
      calls.push({ breadcrumb: id });
      return Effect.succeed("2026000001");
    },
  });
  const publisher = Layer.mock(QueuePublisher)({
    publish: (publication) => {
      calls.push({ publish: publication.message });
      return Effect.succeed("published");
    },
  });
  const session = Layer.succeed(WorkspaceSessionAuthority, {
    getSession: async () => ({
      user: {
        id: actorAccountId,
        email: testEmailAddress("invoices-rpc-actor"),
        emailVerified: true,
        name: "Synthetic administrator",
        createdAt: new Date(0),
        updatedAt: new Date(0),
        deletionRequestedAt: null,
      },
    }),
  });
  const layer = Layer.mergeAll(
    adminInvoicesRpcHandlersOver(
      Layer.mergeAll(invoices, previews, reads, breadcrumbs)
    ).pipe(Layer.provide(publisher)),
    RequireAdministratorLive.pipe(
      Layer.provide(
        Layer.merge(
          Layer.mock(AccountRoleGrants)({
            has: () => Effect.succeed(scenario.caller !== "customer"),
          }),
          actionLog.layer
        )
      )
    ),
    CallerContextLive.pipe(
      Layer.provide(
        Layer.merge(
          session,
          Layer.mock(ReviewAccounts)({
            isReviewAccount: () => Effect.succeed(false),
          })
        )
      )
    ),
    layerCallerContextClient({
      correlationId: crypto.randomUUID(),
      locale: "cs-CZ",
      clientAddress: Option.none(),
      userAgent: Option.none(),
      cookie: "__Secure-better-auth.session_token=synthetic-session",
    })
  );
  return Effect.runPromise(
    makeClient().pipe(
      Effect.flatMap((client) => Effect.result(call(client))),
      Effect.scoped,
      Effect.provide(Layer.merge(layer, log.layer))
    )
  ).then((result) => ({ result, calls, lines: log.lines }));
};

const makeClient = () =>
  RpcTest.makeClient(AdminInvoicesRpcs, { flatten: true });

const outcomeOf = (result: Result.Result<unknown, unknown>) =>
  Result.isSuccess(result) ? result.success : result.failure;

test("archives as the calling administrator, never as the payload says", async () => {
  const { result, calls } = await run({}, (client) =>
    client("AdminInvoices.archiveInvoice", { invoiceId })
  );
  expect(outcomeOf(result)).toEqual({
    result: { invoiceId, archivedAt: "2026-11-30T10:00:00Z", changed: true },
    invalidated: [],
  });
  expect(calls).toMatchObject([
    {
      archive: {
        invoiceId,
        actor: { administrator: { accountId: actorAccountId } },
      },
    },
  ]);
});

test("words an archive refusal and a missing invoice for the Admin UI", async () => {
  const refused = await run({ archive: "not-cancelled" }, (client) =>
    client("AdminInvoices.archiveInvoice", { invoiceId })
  );
  expect(outcomeOf(refused.result)).toMatchObject({
    _tag: "AdminInvoiceArchiveRejected",
    code: "not_cancelled",
  });

  const missing = await run({ archive: "missing" }, (client) =>
    client("AdminInvoices.archiveInvoice", { invoiceId })
  );
  expect(outcomeOf(missing.result)).toMatchObject({
    _tag: "AdminInvoiceNotFound",
  });
});

test("marks an invoice as paid as the calling administrator, and words refusals", async () => {
  const input = { invoiceId, paidOn: "2026-11-30" };
  const paid = await run({}, (client) =>
    client("AdminInvoices.markInvoicePaid", input)
  );
  expect(outcomeOf(paid.result)).toEqual({
    result: { ...input, changed: true },
    invalidated: [],
  });
  expect(paid.calls).toMatchObject([
    {
      markPaid: {
        ...input,
        actor: { administrator: { accountId: actorAccountId } },
      },
    },
  ]);

  const refused = await run({ payment: "already-paid" }, (client) =>
    client("AdminInvoices.markInvoicePaid", input)
  );
  expect(outcomeOf(refused.result)).toMatchObject({
    _tag: "AdminInvoicePaymentRejected",
    code: "already_paid",
  });
  const missing = await run({ payment: "missing" }, (client) =>
    client("AdminInvoices.markInvoicePaid", input)
  );
  expect(outcomeOf(missing.result)).toMatchObject({
    _tag: "AdminInvoiceNotFound",
  });
});

test("tells the Admin UI that the provider already accepted the invoice email", async () => {
  const { result, lines } = await run({}, (client) =>
    client("AdminInvoices.resendInvoice", { invoiceId })
  );
  expect(outcomeOf(result)).toMatchObject({
    _tag: "AdminInvoiceEmailAlreadyAccepted",
    message: "Synthetic explanation",
  });
  expect(lines).toEqual([]);
});

test("reads a defect as the invoices being unavailable", async () => {
  const { result, lines } = await run({ archive: "defect" }, (client) =>
    client("AdminInvoices.archiveInvoice", { invoiceId })
  );
  expect(outcomeOf(result)).toMatchObject({ _tag: "AdminInvoicesUnavailable" });
  expectFailureLogged(lines, {
    rpc: "AdminInvoices.archiveInvoice",
    answer: "AdminInvoicesUnavailable",
    causes: crashCauses,
  });
});

test("explains a reservation cancellation refusal, not a restoration one", async () => {
  const input = {
    invoiceId,
    confirmedCustomerNotice: true,
    reservation: { sendCancellationEmail: false },
  };
  const refused = await run({ cancel: "reservation-refused" }, (client) =>
    client("AdminInvoices.cancelInvoice", input)
  );
  expect(outcomeOf(refused.result)).toMatchObject({
    _tag: "AdminInvoiceReservationCancellationRejected",
    code: "not_cancellable",
    reason: "pending_payment",
  });

  const restoration = await run({ cancel: "restoration-refused" }, (client) =>
    client("AdminInvoices.cancelInvoice", input)
  );
  expect(outcomeOf(restoration.result)).toMatchObject({
    _tag: "AdminInvoicesUnavailable",
  });
  expectFailureLogged(restoration.lines, {
    rpc: "AdminInvoices.cancelInvoice",
    answer: "AdminInvoicesUnavailable",
    causes: ["ReservationAdministrationError"],
  });
});

const unreadableCancellation = () =>
  new InvoiceCancellationError({
    code: "persistence_failed",
    invoiceId: invoiceIdSchema.make(invoiceId),
    message: "Synthetic refusal",
    cause: databaseFailure(),
  });
const cancelInvoice = {
  rpc: "AdminInvoices.cancelInvoice",
  call: (client: Effect.Success<ReturnType<typeof makeClient>>) =>
    client("AdminInvoices.cancelInvoice", {
      invoiceId,
      confirmedCustomerNotice: true,
      reservation: { sendCancellationEmail: false },
    }),
} as const;

test.each([
  {
    ...cancelInvoice,
    failure: unreadableCancellation,
    answer: {
      _tag: "AdminInvoiceCancellationRejected",
      code: "persistence_failed",
    },
  },
  {
    ...cancelInvoice,
    failure: () =>
      new ReservationAdministrationError({
        code: "cancellation_failed",
        reason: "record_failed",
        message: "Synthetic refusal",
        cause: databaseFailure(),
      }),
    answer: {
      _tag: "AdminInvoiceReservationCancellationRejected",
      code: "cancellation_failed",
      reason: "record_failed",
    },
  },
  {
    rpc: "AdminInvoices.previewInvoiceCancellation",
    call: (client: Effect.Success<ReturnType<typeof makeClient>>) =>
      client("AdminInvoices.previewInvoiceCancellation", { invoiceId }),
    failure: unreadableCancellation,
    answer: {
      _tag: "AdminInvoiceCancellationRejected",
      code: "persistence_failed",
    },
  },
])("logs the failure $rpc hides behind $answer._tag", async (refused) => {
  const cancellationFailure = refused.failure();
  const { result, lines } = await run({ cancellationFailure }, refused.call);
  expect(outcomeOf(result)).toMatchObject(refused.answer);
  expectFailureLogged(lines, {
    rpc: refused.rpc,
    answer: refused.answer._tag,
    causes: [cancellationFailure._tag, ...databaseFailureCauses],
    severity: "WARNING",
  });
});

test("opens only the calling administrator's kept preview", async () => {
  const { result, calls } = await run({}, (client) =>
    client("AdminInvoices.getInvoicePreviewPdf", { previewId })
  );
  expect(outcomeOf(result)).toMatchObject({ _tag: "AdminInvoiceNotFound" });
  expect(calls).toEqual([
    { open: { id: previewId, administratorAccountId: actorAccountId } },
  ]);
});

test("refuses a caller without the administrator grant", async () => {
  const { result, calls } = await run({ caller: "customer" }, (client) =>
    client("AdminInvoices.archiveInvoice", { invoiceId })
  );
  expect(Result.isFailure(result)).toBe(true);
  expect(calls).toHaveLength(0);
});

test("previews the active pass a cancellation leaves active", async () => {
  const { result } = await run({}, (client) =>
    client("AdminInvoices.previewInvoiceCancellation", { invoiceId })
  );
  expect(outcomeOf(result)).toEqual({
    state: "live",
    invoiceNumber: "2026000001",
    customerNotice: "not_owed",
    reservation: null,
    passStaysActive: "unlimited",
    total: "3500",
    currency: "CZK",
    partialCreditAllowed: false,
    suggestedCreditAmount: null,
    invoiceIssuedOn: "2026-11-30",
  });
});

test("queues the cache tags a refused cancellation already invalidated", async () => {
  const { result, calls } = await run(
    { cancel: "reservation-refused" },
    (client) =>
      client("AdminInvoices.cancelInvoice", {
        invoiceId,
        confirmedCustomerNotice: true,
        reservation: { sendCancellationEmail: false },
      })
  );
  expect(Result.isFailure(result)).toBe(true);
  expect(calls).toEqual([{ publish: { tags: [reservationsTag] } }]);
});

test("names an invoice's breadcrumb from its number alone", async () => {
  const { result, calls } = await run({}, (client) =>
    client("AdminInvoices.getInvoiceBreadcrumb", { invoiceId })
  );
  expect(outcomeOf(result)).toEqual({ invoiceNumber: "2026000001" });
  expect(calls).toEqual([{ breadcrumb: invoiceId }]);
});

test("links each restated refusal code to the domain's", () => {
  expect(restatedCodes).toHaveLength(5);
});

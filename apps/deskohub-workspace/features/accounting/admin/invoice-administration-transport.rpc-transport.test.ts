import "@/shared/testing/workspace-test-env";

import { beforeEach, describe, expect, mock, test } from "bun:test";
import { AdministrationDotyposCustomerId } from "@deskohub/workspace-admin-api";
import {
  AdminInvoiceArchiveRejected,
  AdminInvoiceCustomerRejected,
  AdminInvoiceEmailAlreadyAccepted,
  AdminInvoiceNotFound,
  AdminInvoicePaymentRejected,
  AdminInvoiceReservationCancellationRejected,
  AdminInvoicesUnavailable,
} from "@deskohub/workspace-rpc";
import { Effect, Layer } from "effect";
import { m } from "@/features/administration/i18n";
import { getReservationCancellationErrorMessage } from "@/features/administration/reservation-error-messages";
import { mockAdministrationActionRequest } from "@/shared/testing/workspace-action-request.test-utils";
import {
  getInvoiceArchiveErrorMessage,
  getInvoiceCustomerErrorMessage,
  getInvoicePaymentErrorMessage,
} from "./invoice-display";

const request = await mockAdministrationActionRequest({
  administrator: "invoice-rpc-operator",
  referer: "https://deskohub.test/en-US/admin/invoices",
});

const localLayer = mock(() => Effect.die("local transport not expected"));
const serviceModule = await import("./invoice-administration.service");
mock.module("./invoice-administration.service", () => ({
  ...serviceModule,
  InvoiceAdministrationService: Object.assign(
    class extends serviceModule.InvoiceAdministrationService {},
    { Live: Layer.effectDiscard(Effect.suspend(localLayer)) }
  ),
}));

const previewModule = await import(
  "@/shared/rpc/workspace-backend-preview.server"
);
mock.module("@/shared/rpc/workspace-backend-preview.server", () => ({
  ...previewModule,
  administrationBackend: Effect.succeed({
    transport: "rpc",
    preview: undefined,
  }),
}));

const updateTag = mock();
const nextCache = await import("next/cache");
mock.module("next/cache", () => ({ ...nextCache, updateTag }));
const revalidate = mock();
mock.module("@/features/i18n/server/revalidate-localized-path", () => ({
  revalidateLocalizedPath: revalidate,
}));

const rpcModule = await import("@/shared/rpc/workspace-rpc-client.server");
type RpcClient = Effect.Success<
  ReturnType<typeof import("@deskohub/workspace-rpc").makeWorkspaceRpcClient>
>;
type InvoicesClient = Pick<
  RpcClient,
  | "archiveAdministrationInvoice"
  | "cancelAdministrationInvoice"
  | "createAdministrationInvoice"
  | "getAdministrationInvoice"
  | "getAdministrationInvoiceBreadcrumb"
  | "getAdministrationInvoicePdf"
  | "getAdministrationInvoicePreviewPdf"
  | "listAdministrationInvoices"
  | "markAdministrationInvoicePaid"
  | "previewAdministrationInvoiceCancellation"
  | "resendAdministrationInvoice"
>;

type InvoicesPayload = Parameters<InvoicesClient[keyof InvoicesClient]>[0];

const remoteCalls: {
  readonly name: string;
  readonly payload: InvoicesPayload;
}[] = [];
let remoteResult: Effect.Effect<unknown, unknown> = Effect.die("unset");
const answer = (name: string) => (payload: InvoicesPayload) => {
  remoteCalls.push({ name, payload });
  return remoteResult;
};
const remote = mock(
  (
    _caller: Parameters<typeof rpcModule.withWorkspaceRpcClient>[0],
    _preview: Parameters<typeof rpcModule.withWorkspaceRpcClient>[1],
    run: (client: InvoicesClient) => Effect.Effect<unknown, unknown>
  ) =>
    run({
      archiveAdministrationInvoice: answer("archiveInvoice"),
      cancelAdministrationInvoice: answer("cancelInvoice"),
      createAdministrationInvoice: answer("createInvoice"),
      getAdministrationInvoice: answer("getInvoice"),
      getAdministrationInvoiceBreadcrumb: answer("getInvoiceBreadcrumb"),
      getAdministrationInvoicePdf: answer("getInvoicePdf"),
      getAdministrationInvoicePreviewPdf: answer("getInvoicePreviewPdf"),
      listAdministrationInvoices: answer("listInvoices"),
      markAdministrationInvoicePaid: answer("markInvoicePaid"),
      previewAdministrationInvoiceCancellation: answer(
        "previewInvoiceCancellation"
      ),
      resendAdministrationInvoice: answer("resendInvoice"),
    })
);
mock.module("@/shared/rpc/workspace-rpc-client.server", () => ({
  ...rpcModule,
  withWorkspaceRpcClient: remote,
}));

const {
  archiveAdministrationInvoice,
  cancelAdministrationInvoice,
  createAdministrationInvoice,
  markAdministrationInvoicePaid,
  previewAdministrationInvoiceCancellation,
  retryAdministrationInvoice,
} = await import("./actions");
const {
  loadInvoiceAdministrationDetail,
  loadInvoiceAdministrationList,
  loadInvoiceAdministrationPdf,
  loadLinkedInvoices,
} = await import("./page-data.server");

const { loadInvoiceAdministrationBreadcrumbLabel } = await import(
  "./invoice-breadcrumb.server"
);

const invoiceId = "8f1d5a4e-2b7c-4c1e-9a3f-1d2e3f4a5b6c";
const reservationId = "reservation-1";
const linkedCustomerId = AdministrationDotyposCustomerId.make("customer-1");
const locale = "en-US";

const createInput = {
  invoiceId,
  customer: {
    kind: "new",
    details: {
      kind: "person",
      firstName: "Ada",
      lastName: "Lovelace",
      email: ["ada", "example.test"].join("@"),
      address: {
        line1: "Main 1",
        city: "Prague",
        postalCode: "11000",
        country: "CZ",
      },
    },
  },
  locale,
  serviceDate: "2026-11-30",
  payment: { status: "due", date: "2026-12-14" },
  currency: "CZK",
  lines: [{ description: "Desk", price: "100" }],
} as const;

const wireDetail = {
  id: invoiceId,
  invoiceNumber: "2026000001",
  issuedAt: "2026-11-30T10:00:00Z",
  customerId: "customer-1",
  customerName: "Ada Lovelace",
  reservationId: null,
  total: "100",
  currency: "CZK",
  paymentStatus: "due",
  source: "admin-ui",
  actor: null,
  delivery: { customer: "accepted", internal: "accepted" },
  needsAttention: false,
  cancellation: null,
  archivedAt: null,
  replacesInvoiceId: null,
  replacedByInvoiceId: null,
  passProduct: null,
  cancellationPlan: {
    customerNotice: "owed",
    reservation: "none",
    passStaysActive: null,
  },
  locale,
  serviceDate: "2026-11-30",
  dueDate: "2026-12-14",
  paidOn: null,
  variableSymbol: "2026000001",
  lines: [{ description: "Desk", price: "100" }],
  buyer: {
    kind: "business",
    legalName: "Analytical Engines s.r.o.",
    companyId: "12345678",
    address: {
      line1: "Main 1",
      city: "Prague",
      postalCode: "11000",
      country: "CZ",
    },
  },
  pdfUrl: `/admin/invoices/${invoiceId}/pdf`,
  settlement: {
    _tag: "PaymentRequested",
    dueDate: "2026-12-14",
    variableSymbol: "2026000001",
  },
} as const;

beforeEach(() => {
  request.reset();
  remoteCalls.length = 0;
  updateTag.mockClear();
  revalidate.mockClear();
});

describe("invoice administration over the Workspace backend", () => {
  describe("an invoice list the backend may not know how to filter", () => {
    const everyInvoice = {
      items: [],
      total: 0,
      page: 1,
      pageSize: 25,
      pageCount: 1,
    };
    const load = (searchParams: Record<string, string>) =>
      loadInvoiceAdministrationList(Promise.resolve(searchParams)).invoices;

    test("is read by an older backend only without filters", async () => {
      remoteResult = Effect.succeed(everyInvoice);

      expect(await load({ sort: "total" })).toEqual(everyInvoice);
      expect(load({ payment: "overdue" })).rejects.toBeDefined();
      expect(
        await loadLinkedInvoices({ customerId: linkedCustomerId }, 5)
      ).toBeNull();
    });

    test("is trusted once the backend says it filtered", async () => {
      remoteResult = Effect.succeed({ ...everyInvoice, filtersApplied: true });

      expect(await load({ payment: "overdue" })).toMatchObject({ total: 0 });
      expect(remoteCalls.at(-1)?.payload).toEqual({ payment: "overdue" });
      expect(
        await loadLinkedInvoices({ customerId: linkedCustomerId }, 5)
      ).toEqual([]);
      expect(remoteCalls.at(-1)?.payload).toMatchObject({
        customerId: linkedCustomerId,
        newest: 5,
      });
    });
  });

  test("creates an invoice remotely and replays the backend's cache tags", async () => {
    remoteResult = Effect.succeed({
      result: {
        invoiceId,
        invoiceNumber: "2026000001",
        changed: true,
        needsAttention: false,
      },
      invalidated: ["invoices"],
    });

    expect(await createAdministrationInvoice(createInput)).toEqual({
      data: {
        invoiceId,
        invoiceNumber: "2026000001",
        changed: true,
        needsAttention: false,
      },
    });
    expect(remoteCalls).toEqual([
      { name: "createInvoice", payload: createInput },
    ]);
    expect(updateTag).toHaveBeenCalledWith("invoices");
    expect(revalidate).toHaveBeenCalledWith(`/admin/invoices/${invoiceId}`);
    expect(localLayer).not.toHaveBeenCalled();
  });

  test.each([
    {
      action: "resend",
      send: () => retryAdministrationInvoice({ invoiceId }),
      result: { changed: true, needsAttention: false },
    },
    {
      action: "cancellation",
      send: () =>
        cancelAdministrationInvoice({
          invoiceId,
          confirmedCustomerNotice: true,
          reservation: { sendCancellationEmail: false },
        }),
      result: {
        invoiceId,
        outcome: "cancelled",
        cancellation: { correctiveDocumentNumber: "D2026000001" },
        reservation: null,
      },
    },
    {
      action: "archive",
      send: () => archiveAdministrationInvoice({ invoiceId }),
      result: { changed: true },
    },
  ])("replays the cache tags of a remote $action", async ({ send, result }) => {
    remoteResult = Effect.succeed({
      result,
      invalidated: ["reservations", "records"],
    });

    expect(await send()).toHaveProperty("data");
    expect(updateTag.mock.calls).toEqual([["reservations"], ["records"]]);
  });

  test("words a remote customer refusal like the local one", async () => {
    remoteResult = Effect.fail(
      new AdminInvoiceCustomerRejected({
        reason: "customer-deleted",
        message: "The customer was deleted.",
      })
    );

    expect(await createAdministrationInvoice(createInput)).toEqual({
      serverError: getInvoiceCustomerErrorMessage("customer-deleted", locale),
    });
    expect(revalidate).not.toHaveBeenCalled();
  });

  test("words a remote reservation refusal like the local one", async () => {
    remoteResult = Effect.fail(
      new AdminInvoiceReservationCancellationRejected({
        code: "not_cancellable",
        reason: "pending_payment",
        message: "The reservation awaits payment.",
      })
    );

    expect(
      await cancelAdministrationInvoice({
        invoiceId,
        confirmedCustomerNotice: true,
        reservation: { sendCancellationEmail: false },
      })
    ).toEqual({
      serverError: getReservationCancellationErrorMessage(
        "pending_payment",
        locale
      ),
    });
    expect(remoteCalls).toEqual([
      {
        name: "cancelInvoice",
        payload: {
          invoiceId,
          confirmedCustomerNotice: true,
          reservation: { sendCancellationEmail: false },
        },
      },
    ]);
  });

  test("reports the reservation a remote cancellation cancelled", async () => {
    remoteResult = Effect.succeed({
      result: {
        invoiceId,
        outcome: "cancelled",
        cancellation: { correctiveDocumentNumber: "D2026000001" },
        reservation: { reservationId, outcome: "cancelled", email: "sent" },
      },
      invalidated: [],
    });

    expect(
      await cancelAdministrationInvoice({
        invoiceId,
        confirmedCustomerNotice: true,
        reservation: { sendCancellationEmail: true },
      })
    ).toEqual({
      data: {
        outcome: "cancelled",
        correctiveDocumentNumber: "D2026000001",
        reservationId,
        reservationEmail: "sent",
      },
    });
    expect(revalidate).toHaveBeenCalledWith(
      `/admin/reservations/${reservationId}`
    );
  });

  test("words a remote archive refusal and a missing invoice like the local ones", async () => {
    remoteResult = Effect.fail(
      new AdminInvoiceArchiveRejected({
        code: "not_cancelled",
        message: "Only a cancelled invoice can be hidden.",
      })
    );
    expect(await archiveAdministrationInvoice({ invoiceId })).toEqual({
      serverError: getInvoiceArchiveErrorMessage("not_cancelled", locale),
    });

    remoteResult = Effect.fail(new AdminInvoiceNotFound());
    expect(await archiveAdministrationInvoice({ invoiceId })).toEqual({
      serverError: m.accountingInvoiceNotFound({}, { locale }),
    });
  });

  test("marks an invoice as paid remotely and words refusals like the local ones", async () => {
    const payload = { invoiceId, paidOn: "2026-12-20" };
    remoteResult = Effect.succeed({
      result: { ...payload, changed: true },
      invalidated: [],
    });
    expect(await markAdministrationInvoicePaid(payload)).toMatchObject({
      data: { changed: true },
    });
    expect(remoteCalls).toEqual([{ name: "markInvoicePaid", payload }]);

    remoteResult = Effect.fail(
      new AdminInvoicePaymentRejected({ code: "cancelled", message: "English" })
    );
    expect(await markAdministrationInvoicePaid(payload)).toEqual({
      serverError: getInvoicePaymentErrorMessage("cancelled", locale),
    });

    remoteResult = Effect.fail(new AdminInvoiceNotFound());
    expect(await markAdministrationInvoicePaid(payload)).toEqual({
      serverError: m.accountingInvoiceNotFound({}, { locale }),
    });
  });

  test("words a remote refusal of an email the provider already accepted like the local one", async () => {
    remoteResult = Effect.fail(
      new AdminInvoiceEmailAlreadyAccepted({ message: "Synthetic refusal" })
    );

    expect(await retryAdministrationInvoice({ invoiceId })).toEqual({
      serverError: m.accountingInvoiceRetryAlreadyAccepted({}, { locale }),
    });
  });

  test.each([
    ["that reports its payment", true],
    ["that predates it", false],
  ])(
    "names the reservation a remote cancellation preview cancels, from a backend %s",
    async (_backend, reportsPayment) => {
      const paymentFacts = {
        funding: "free",
        amounts: [],
        passEntry: null,
      } as const;
      remoteResult = Effect.succeed({
        state: "live",
        invoiceNumber: "2026000001",
        customerNotice: "owed",
        reservation: {
          reservationId,
          type: "meeting-room",
          product: { kind: "meeting-room" },
          date: null,
          startsAt: null,
          endsAt: null,
          ...(reportsPayment && { customer: null, paymentFacts }),
        },
      });

      const preview = await previewAdministrationInvoiceCancellation({
        invoiceId,
      });
      expect(preview).toEqual({
        data: {
          state: "live",
          invoiceNumber: "2026000001",
          customerNotice: "owed",
          reservation: {
            reservationId,
            label: expect.any(String),
            subject: {
              customer: expect.any(String),
              product: expect.any(String),
              when: expect.any(String),
              paymentFacts: reportsPayment ? paymentFacts : null,
            },
          },
          // The backend above predates the field.
          passStaysActive: null,
        },
      });
    }
  );

  test("previews the active pass a remote cancellation leaves active", async () => {
    remoteResult = Effect.succeed({
      state: "live",
      invoiceNumber: "2026000001",
      customerNotice: "not_owed",
      reservation: null,
      passStaysActive: "unlimited",
    });

    expect(
      await previewAdministrationInvoiceCancellation({ invoiceId })
    ).toMatchObject({ data: { passStaysActive: "unlimited" } });
  });

  test("keeps the generic failure copy when invoices are unavailable", async () => {
    remoteResult = Effect.fail(new AdminInvoicesUnavailable());

    expect(await archiveAdministrationInvoice({ invoiceId })).toEqual({
      serverError: m.accountingInvoiceHideFailed({}, { locale }),
    });
  });

  test("reads an invoice remotely with its settlement and buyer restored", async () => {
    remoteResult = Effect.succeed(wireDetail);

    const detail = await loadInvoiceAdministrationDetail(invoiceId);
    expect(detail.settlement).toMatchObject({
      _tag: "PaymentRequested",
      dueDate: "2026-12-14",
      variableSymbol: "2026000001",
    });
    expect(detail.buyer).toEqual(wireDetail.buyer);
    expect(remoteCalls).toEqual([
      { name: "getInvoice", payload: { invoiceId } },
    ]);
  });

  test("reads no pass product from a backend that predates it", async () => {
    const { passProduct: _, cancellationPlan, ...recorded } = wireDetail;
    const { passStaysActive: __, ...plan } = cancellationPlan;
    remoteResult = Effect.succeed({ ...recorded, cancellationPlan: plan });

    expect(await loadInvoiceAdministrationDetail(invoiceId)).toMatchObject({
      passProduct: null,
      cancellationPlan: { ...plan, passStaysActive: null },
    });
  });

  test("serves an invoice PDF's bytes and name from the backend", async () => {
    const bytes = Uint8Array.of(37, 80, 68, 70);
    remoteResult = Effect.succeed({ fileName: "2026000001.pdf", bytes });

    expect(await loadInvoiceAdministrationPdf("en-US", invoiceId)).toEqual({
      fileName: "2026000001.pdf",
      bytes,
    });
  });

  test("never calls the backend for a non-administrator", async () => {
    request.access.set("not-administrator");

    expect(await archiveAdministrationInvoice({ invoiceId })).toHaveProperty(
      "serverError"
    );
    expect(remoteCalls).toHaveLength(0);
  });

  test("names the breadcrumb from the backend's invoice number", async () => {
    remoteResult = Effect.succeed({ invoiceNumber: "2026000001" });

    expect(
      await loadInvoiceAdministrationBreadcrumbLabel(invoiceId, locale)
    ).toBe(
      m.accountingInvoiceBreadcrumb({ invoiceNumber: "2026000001" }, { locale })
    );
    expect(remoteCalls).toEqual([
      { name: "getInvoiceBreadcrumb", payload: { invoiceId } },
    ]);
  });
});

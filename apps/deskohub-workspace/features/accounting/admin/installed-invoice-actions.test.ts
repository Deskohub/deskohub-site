import "@/shared/testing/workspace-test-env";

import { afterAll, beforeEach, describe, expect, mock, test } from "bun:test";
import { withAmbientEnv } from "@deskohub/workspace-backend/shared/preview-runtime.test-utils";
import { inMemoryAdministrationActionLog } from "@deskohub/workspace-backend/shared/testing/administration-action-log-fixtures";
import { recordAdministratorAccess } from "@deskohub/workspace-backend/shared/testing/administration-rpc.test-utils";
import {
  backendRevisionHeader,
  previewGenerationHeader,
} from "@deskohub/workspace-cloud-run/preview-generation";
import { Effect, Layer } from "effect";
import { customerAccountIdSchema } from "@/features/account/customer-account";
import { formatInvoiceNumber } from "@/features/accounting/invoice";
import { administrationHref } from "@/features/administration/administration-href";
import { m } from "@/features/administration/i18n";
import { administrationHeaders } from "@/features/administration/installed-administration.test-utils";
import { getReservationCancellationErrorMessage } from "@/features/administration/reservation-error-messages";
import { monitorWebsiteProviders } from "@/features/administration/website-providers.test-utils";
import { mockAdministratorAccess } from "@/features/administrators/server/administrator-access.test-utils";
import { own, sibling } from "@/shared/rpc/preview-frontend-session.test-utils";
import { plainDateStringSchema } from "@/shared/utils/temporal";
import {
  AdminInvoiceArchiveRejected,
  AdminInvoiceCancellationRejected,
  AdminInvoiceCreationInProgress,
  AdminInvoiceCustomerRejected,
  AdminInvoiceEmailAlreadyAccepted,
  AdminInvoiceNotFound,
  AdminInvoicePartialCreditRejected,
  AdminInvoicePaymentRejected,
  AdminInvoiceReservationCancellationRejected,
  AdminInvoicesUnavailable,
  installedCancelResultFixture,
  installedCreateInput,
  installedCustomerFixture,
  installedInvoicePreviews,
  installedPreviewPdfFixture,
  installedRecordTag,
  installedReservationTag,
  installedRetryResultFixture,
  syntheticAdminUser,
  syntheticCreditNoteId,
  syntheticInvoiceId,
  syntheticNoisyCookies,
  syntheticReservationId,
  syntheticSessionCookie,
} from "./installed-invoices.test-utils";
import {
  getInvoiceArchiveErrorMessage,
  getInvoiceCancellationErrorMessage,
  getInvoiceCustomerErrorMessage,
  getInvoicePaymentErrorMessage,
} from "./invoice-display";

const access = mockAdministratorAccess("installed-invoice-actions");

const updatedTags: string[] = [];
const revalidatedPaths: string[] = [];
const localServiceCalls: Array<{
  readonly method: string;
  readonly args: unknown[];
}> = [];

const localActionLog = inMemoryAdministrationActionLog();
const requestHeaders = administrationHeaders("/cs-CZ/admin/invoices");

mock.module("server-only", () => ({}));
const nextServer = await import("next/server");
mock.module("next/server", () => ({
  ...nextServer,
  after: () => undefined,
  connection: async () => undefined,
}));
const nextHeaders = await import("next/headers");
mock.module("next/headers", () => ({
  ...nextHeaders,
  cookies: async () => ({ get: () => undefined, getAll: () => [] }),
  headers: requestHeaders.read,
}));
const nextCache = await import("next/cache");
mock.module("next/cache", () => ({
  ...nextCache,
  updateTag: (tag: string) => {
    updatedTags.push(tag);
  },
}));
mock.module("@/features/i18n/server/revalidate-localized-path", () => ({
  revalidateLocalizedPath: (path: string) => {
    revalidatedPaths.push(path);
  },
}));

const expectNoWebsiteProviders = await monitorWebsiteProviders();

const { AdministrationActionLog } = await import(
  "@/features/admin-cli/administration-action-log.service"
);
const originalActionLogLive = AdministrationActionLog.Live;
AdministrationActionLog.Live = localActionLog.layer;

const { InvoiceAdministrationService } = await import(
  "./invoice-administration.service"
);
const { AdministrationService } = await import(
  "@/features/administration/administration.service"
);
const originalInvoicesLive = InvoiceAdministrationService.Live;
const originalAdministrationLive = AdministrationService.Live;

InvoiceAdministrationService.Live = Layer.mock(InvoiceAdministrationService, {
  searchCustomers: (query) =>
    Effect.sync(() => {
      localServiceCalls.push({ method: "searchCustomers", args: [query] });
      return [installedCustomerFixture];
    }),
  preview: (input, actor) =>
    Effect.sync(() => {
      localServiceCalls.push({ method: "preview", args: [input, actor] });
      return Buffer.from(installedPreviewPdfFixture.bytes);
    }),
  create: (input, actor) =>
    Effect.sync(() => {
      localServiceCalls.push({ method: "create", args: [input, actor] });
      return {
        invoiceId: syntheticInvoiceId,
        invoiceNumber: formatInvoiceNumber({ year: 2026, sequence: 999 }),
        changed: true,
        needsAttention: false,
      };
    }),
  cancel: (input) =>
    Effect.sync(() => {
      localServiceCalls.push({ method: "cancel", args: [input] });
      return installedCancelResultFixture;
    }),
  archive: (input) =>
    Effect.sync(() => {
      localServiceCalls.push({ method: "archive", args: [input] });
      return {
        invoiceId: syntheticInvoiceId,
        archivedAt: "2026-10-07T08:00:00Z",
        changed: true,
      };
    }),
  retry: (invoiceId) =>
    Effect.sync(() => {
      localServiceCalls.push({ method: "retry", args: [invoiceId] });
      return {
        invoiceId: syntheticInvoiceId,
        changed: true,
        needsAttention: false,
        notices: null,
        reservationId: null,
      };
    }),
  markPaid: (input) =>
    Effect.sync(() => {
      localServiceCalls.push({ method: "markPaid", args: [input] });
      return {
        invoiceId: syntheticInvoiceId,
        paidOn: plainDateStringSchema.make(input.paidOn),
        changed: true,
      };
    }),
  credit: (input) =>
    Effect.sync(() => {
      localServiceCalls.push({ method: "credit", args: [input] });
      return {
        invoiceId: syntheticInvoiceId,
        outcome: "credited",
        partialCredit: {
          id: syntheticCreditNoteId,
          documentNumber: "WS-OD-2026-LOCAL2",
          issuedAt: "2026-10-07T08:00:00Z",
          creditedAmount: "100.00",
          currency: "CZK",
          cause: "partial_credit",
          source: "admin-ui",
          actor: null,
          pdfUrl: `/admin/invoices/${syntheticInvoiceId}/credit-notes/${syntheticCreditNoteId}/pdf`,
          notices: {
            customer: "not_owed",
            internal: "accepted",
            needsAttention: false,
          },
        },
      };
    }),
});
AdministrationService.Live = Layer.mock(AdministrationService, {
  loadReservation: (id) =>
    Effect.sync(() => {
      localServiceCalls.push({ method: "loadReservation", args: [id] });
      return null;
    }),
});

const {
  archiveAdministrationInvoice,
  cancelAdministrationInvoice,
  createAdministrationInvoice,
  creditAdministrationInvoice,
  markAdministrationInvoicePaid,
  previewAdministrationInvoice,
  previewAdministrationInvoiceCancellation,
  retryAdministrationInvoice,
  searchAdministrationInvoiceCustomers,
} = await import("./actions");

const {
  openInstalledInvoicesPreview,
  runInInstalledPreview,
  expectLogsExcludeCredentials,
} = installedInvoicePreviews(requestHeaders, recordAdministratorAccess);
afterAll(() => {
  AdministrationActionLog.Live = originalActionLogLive;
  InvoiceAdministrationService.Live = originalInvoicesLive;
  AdministrationService.Live = originalAdministrationLive;
});

const invoicePaths = [
  administrationHref("/[locale]/admin/invoices"),
  administrationHref("/[locale]/admin/invoices/[invoiceId]", {
    invoiceId: syntheticInvoiceId,
  }),
];
const reservationPath = administrationHref(
  "/[locale]/admin/reservations/[reservationId]",
  { reservationId: syntheticReservationId }
);

const adminAccountId = customerAccountIdSchema.make(syntheticAdminUser.id);
const syntheticCreditRequestId = "01980000-0000-7000-8000-000000000199";

const expectNoLocalExecution = () => {
  expect(access.reads()).toBe(0);
  expectNoWebsiteProviders();
  expect(localServiceCalls).toEqual([]);
  expect(localActionLog.actions()).toEqual([]);
};

beforeEach(() => {
  access.reset();
  updatedTags.length = 0;
  revalidatedPaths.length = 0;
  localServiceCalls.length = 0;
  localActionLog.reset();
});

describe("installed preview invoice administration actions", () => {
  test("executes customer search, preview, create, cancellation preview, cancel and archive through the paired API with exact payloads, tag replay, revalidation and remote audit", async () => {
    access.set("signed-out");
    const preview = await openInstalledInvoicesPreview(own, {
      getSession: async (headers) =>
        headers.get("cookie") === syntheticSessionCookie
          ? { user: syntheticAdminUser }
          : null,
      hasGrant: () => Effect.succeed(true),
    });

    const headers = new Headers({
      cookie: syntheticNoisyCookies,
      referer: `${preview.origin}/cs-CZ/admin/invoices`,
    });

    const results = await withAmbientEnv(
      { WORKSPACE_ADMIN_TRANSPORT: "local" },
      () =>
        runInInstalledPreview(preview, headers, async () => ({
          customers: await searchAdministrationInvoiceCustomers({
            query: "Synthetic",
          }),
          previewPdf: await previewAdministrationInvoice(installedCreateInput),
          created: await createAdministrationInvoice(installedCreateInput),
          cancelPreview: await previewAdministrationInvoiceCancellation({
            invoiceId: syntheticInvoiceId,
          }),
          cancelled: await cancelAdministrationInvoice({
            invoiceId: syntheticInvoiceId,
            confirmedCustomerNotice: true,
            reservation: { sendCancellationEmail: false },
          }),
          archived: await archiveAdministrationInvoice({
            invoiceId: syntheticInvoiceId,
          }),
        }))
    );

    expect(results.customers).toEqual({ data: [installedCustomerFixture] });
    expect(results.previewPdf).toEqual({
      data: {
        dataUrl: `data:application/pdf;base64,${Buffer.from(installedPreviewPdfFixture.bytes).toString("base64")}`,
      },
    });
    expect(results.created).toEqual({
      data: {
        invoiceId: syntheticInvoiceId,
        invoiceNumber: "WS-FV-2026-000101",
        changed: true,
        needsAttention: false,
      },
    });
    expect(results.cancelPreview).toMatchObject({
      data: {
        state: "live",
        invoiceNumber: "WS-FV-2026-000101",
        customerNotice: "owed",
        passStaysActive: "unlimited",
        reservation: {
          reservationId: syntheticReservationId,
          label: expect.any(String),
          subject: {
            customer: expect.any(String),
            product: expect.any(String),
            when: expect.any(String),
            paymentFacts: null,
          },
        },
      },
    });
    expect(results.cancelled).toEqual({
      data: {
        outcome: "cancelled",
        correctiveDocumentNumber: "WS-OD-2026-000101",
        reservationId: syntheticReservationId,
        reservationEmail: "sent",
      },
    });
    expect(results.archived).toEqual({
      data: {
        invoiceId: syntheticInvoiceId,
        archivedAt: "2026-10-07T08:00:00Z",
        changed: true,
      },
    });

    expect(updatedTags).toEqual([
      installedRecordTag,
      installedRecordTag,
      installedReservationTag,
      installedRecordTag,
    ]);
    expect(revalidatedPaths).toEqual([
      ...invoicePaths,
      ...invoicePaths,
      reservationPath,
      ...invoicePaths,
    ]);
    expect(preview.api.handlerCalls).toEqual([
      {
        rpc: "AdminInvoices.searchInvoiceCustomers",
        locale: "cs-CZ",
        actorAccountId: syntheticAdminUser.id,
        payload: { query: "Synthetic" },
      },
      {
        rpc: "AdminInvoices.previewInvoice",
        locale: "cs-CZ",
        actorAccountId: syntheticAdminUser.id,
        payload: installedCreateInput,
      },
      {
        rpc: "AdminInvoices.createInvoice",
        locale: "cs-CZ",
        actorAccountId: syntheticAdminUser.id,
        payload: installedCreateInput,
      },
      {
        rpc: "AdminInvoices.previewInvoiceCancellation",
        locale: "cs-CZ",
        actorAccountId: syntheticAdminUser.id,
        payload: { invoiceId: syntheticInvoiceId },
      },
      {
        rpc: "AdminInvoices.cancelInvoice",
        locale: "cs-CZ",
        actorAccountId: syntheticAdminUser.id,
        payload: {
          invoiceId: syntheticInvoiceId,
          confirmedCustomerNotice: true,
          reservation: { sendCancellationEmail: false },
        },
      },
      {
        rpc: "AdminInvoices.archiveInvoice",
        locale: "cs-CZ",
        actorAccountId: syntheticAdminUser.id,
        payload: { invoiceId: syntheticInvoiceId },
      },
    ]);
    // Backend recorded the three mutating RPCs under the server-authenticated actor.
    expect(
      preview.api.actionLog.actions().map(({ operation, caller, end }) => ({
        operation,
        actorAccountId: caller.actor.accountId,
        channel: caller.channel._tag,
        outcome: end?.outcome,
      }))
    ).toEqual([
      {
        operation: "administration.createInvoice",
        actorAccountId: adminAccountId,
        channel: "AdminUi",
        outcome: "succeeded",
      },
      {
        operation: "administration.cancelInvoice",
        actorAccountId: adminAccountId,
        channel: "AdminUi",
        outcome: "succeeded",
      },
      {
        operation: "administration.archiveInvoice",
        actorAccountId: adminAccountId,
        channel: "AdminUi",
        outcome: "succeeded",
      },
    ]);
    expectNoLocalExecution();
    expectLogsExcludeCredentials();

    // Also verify manual-invoice cancellation (no reservation) and already-cancelled preview state.
    updatedTags.length = 0;
    revalidatedPaths.length = 0;
    const manualPreview = await openInstalledInvoicesPreview(own, {
      getSession: async () => ({ user: syntheticAdminUser }),
      hasGrant: () => Effect.succeed(true),
      previewInvoiceCancellation: () =>
        Effect.succeed({ state: "cancelled" as const }),
      cancelInvoice: () =>
        Effect.succeed({
          result: { ...installedCancelResultFixture, reservation: null },
          invalidated: [installedRecordTag],
        }),
    });
    const enHeaders = new Headers({
      cookie: syntheticSessionCookie,
      referer: `${manualPreview.origin}/en-US/admin/invoices`,
    });
    await runInInstalledPreview(manualPreview, enHeaders, async () => {
      expect(
        await previewAdministrationInvoiceCancellation({
          invoiceId: syntheticInvoiceId,
        })
      ).toEqual({ data: { state: "cancelled" } });
      expect(
        await cancelAdministrationInvoice({
          invoiceId: syntheticInvoiceId,
          confirmedCustomerNotice: false,
        })
      ).toEqual({
        data: {
          outcome: "cancelled",
          correctiveDocumentNumber: "WS-OD-2026-000101",
          reservationId: null,
          reservationEmail: null,
        },
      });
    });
    expect(updatedTags).toEqual([installedRecordTag]);
    expect(revalidatedPaths).toEqual(invoicePaths);
  });

  test("validates input strictly before calling the paired API and localizes domain refusals without revalidation", async () => {
    const preview = await openInstalledInvoicesPreview(own, {
      getSession: async () => ({ user: syntheticAdminUser }),
      hasGrant: () => Effect.succeed(true),
      createInvoice: () =>
        Effect.fail(
          new AdminInvoiceCustomerRejected({
            reason: "customer-deleted",
            message: "English message",
          })
        ),
      previewInvoice: () =>
        Effect.fail(
          new AdminInvoiceCustomerRejected({
            reason: "customer-deleted",
            message: "English message",
          })
        ),
      previewInvoiceCancellation: () =>
        Effect.fail(
          new AdminInvoiceCancellationRejected({
            code: "document_unavailable",
            message: "English message",
          })
        ),
      cancelInvoice: () =>
        Effect.fail(
          new AdminInvoiceReservationCancellationRejected({
            code: "not_cancellable",
            reason: "pending_payment",
            message: "English message",
          })
        ),
      archiveInvoice: () =>
        Effect.fail(
          new AdminInvoiceArchiveRejected({
            code: "not_cancelled",
            message: "English message",
          })
        ),
    });

    const csHeaders = new Headers({
      cookie: syntheticSessionCookie,
      referer: `${preview.origin}/cs-CZ/admin/invoices`,
    });

    await runInInstalledPreview(preview, csHeaders, async () => {
      // Excess property rejected by schema before any RPC.
      const invalidInput = {
        invoiceId: syntheticInvoiceId,
        confirmedCustomerNotice: true,
        force: true,
      };
      const invalidCancel = await cancelAdministrationInvoice(invalidInput);
      expect(invalidCancel.validationErrors).toBeDefined();
      expect(preview.api.handlerCalls).toEqual([]);

      expect(await createAdministrationInvoice(installedCreateInput)).toEqual({
        serverError: getInvoiceCustomerErrorMessage(
          "customer-deleted",
          "cs-CZ"
        ),
      });
      expect(await previewAdministrationInvoice(installedCreateInput)).toEqual({
        serverError: m.accountingInvoiceFormPreviewError(
          {},
          { locale: "cs-CZ" }
        ),
      });
      expect(
        await previewAdministrationInvoiceCancellation({
          invoiceId: syntheticInvoiceId,
        })
      ).toEqual({
        serverError: getInvoiceCancellationErrorMessage(
          "document_unavailable",
          "cs-CZ"
        ),
      });
      expect(
        await cancelAdministrationInvoice({
          invoiceId: syntheticInvoiceId,
          confirmedCustomerNotice: true,
          reservation: { sendCancellationEmail: false },
        })
      ).toEqual({
        serverError: getReservationCancellationErrorMessage(
          "pending_payment",
          "cs-CZ"
        ),
      });
      expect(
        await archiveAdministrationInvoice({ invoiceId: syntheticInvoiceId })
      ).toEqual({
        serverError: getInvoiceArchiveErrorMessage("not_cancelled", "cs-CZ"),
      });
    });

    // Also verify creation-in-progress and not-found error copy.
    const conflictPreview = await openInstalledInvoicesPreview(own, {
      getSession: async () => ({ user: syntheticAdminUser }),
      hasGrant: () => Effect.succeed(true),
      createInvoice: () => Effect.fail(new AdminInvoiceCreationInProgress()),
      archiveInvoice: () => Effect.fail(new AdminInvoiceNotFound()),
    });
    const enHeaders = new Headers({
      cookie: syntheticSessionCookie,
      referer: `${conflictPreview.origin}/en-US/admin/invoices`,
    });
    await runInInstalledPreview(conflictPreview, enHeaders, async () => {
      expect(await createAdministrationInvoice(installedCreateInput)).toEqual({
        serverError: m.accountingInvoiceCreateInProgress(
          {},
          { locale: "en-US" }
        ),
      });
      expect(
        await archiveAdministrationInvoice({ invoiceId: syntheticInvoiceId })
      ).toEqual({
        serverError: m.accountingInvoiceNotFound({}, { locale: "en-US" }),
      });
    });

    expect(updatedTags).toEqual([]);
    expect(revalidatedPaths).toEqual([]);
    expectNoLocalExecution();
  });

  test("refuses signed-out, unverified, non-admin, pending-deletion, and review callers without local fallback or revalidation", async () => {
    access.set("administrator");
    const scenarios = [
      await openInstalledInvoicesPreview(own, {
        getSession: async () => null,
      }),
      await openInstalledInvoicesPreview(own, {
        getSession: async () => ({
          user: { ...syntheticAdminUser, emailVerified: false },
        }),
      }),
      await openInstalledInvoicesPreview(own, {
        getSession: async () => ({ user: syntheticAdminUser }),
        hasGrant: () => Effect.succeed(false),
      }),
      await openInstalledInvoicesPreview(own, {
        getSession: async () => ({
          user: { ...syntheticAdminUser, deletionRequestedAt: new Date(0) },
        }),
      }),
      await openInstalledInvoicesPreview(own, {
        getSession: async () => ({ user: syntheticAdminUser }),
        review: true,
      }),
    ];

    for (const preview of scenarios) {
      const headers = new Headers({
        cookie: syntheticSessionCookie,
        referer: `${preview.origin}/en-US/admin/invoices`,
      });
      await runInInstalledPreview(preview, headers, async () => {
        expect(
          await searchAdministrationInvoiceCustomers({ query: "Synthetic" })
        ).toEqual({
          serverError: m.accountingInvoiceCustomerSearchUnavailable(
            {},
            { locale: "en-US" }
          ),
        });
        expect(
          await previewAdministrationInvoice(installedCreateInput)
        ).toEqual({
          serverError: m.accountingInvoiceFormPreviewError(
            {},
            { locale: "en-US" }
          ),
        });
        expect(await createAdministrationInvoice(installedCreateInput)).toEqual(
          {
            serverError: m.accountingInvoiceCreateFailed(
              {},
              { locale: "en-US" }
            ),
          }
        );
        expect(
          await previewAdministrationInvoiceCancellation({
            invoiceId: syntheticInvoiceId,
          })
        ).toEqual({
          serverError: m.accountingInvoiceCancelPreviewFailed(
            {},
            { locale: "en-US" }
          ),
        });
        expect(
          await cancelAdministrationInvoice({
            invoiceId: syntheticInvoiceId,
            confirmedCustomerNotice: true,
          })
        ).toEqual({
          serverError: m.accountingInvoiceCancelFailed({}, { locale: "en-US" }),
        });
        expect(
          await archiveAdministrationInvoice({ invoiceId: syntheticInvoiceId })
        ).toEqual({
          serverError: m.accountingInvoiceHideFailed({}, { locale: "en-US" }),
        });
      });
      expect(preview.api.handlerCalls).toEqual([]);
    }

    expect(updatedTags).toEqual([]);
    expect(revalidatedPaths).toEqual([]);
    expectNoLocalExecution();
    expectLogsExcludeCredentials();
  });

  test("isolates sibling previews, never retries mutations after failure, and fails closed on tampered or closed previews", async () => {
    let ownGranted = true;
    const ownPreview = await openInstalledInvoicesPreview(own, {
      getSession: async () => ({ user: syntheticAdminUser }),
      hasGrant: () => Effect.succeed(ownGranted),
    });
    const siblingPreview = await openInstalledInvoicesPreview(sibling, {
      getSession: async () => ({ user: syntheticAdminUser }),
      hasGrant: () => Effect.succeed(false),
    });

    const ownHeaders = new Headers({
      cookie: syntheticSessionCookie,
      referer: `${ownPreview.origin}/en-US/admin/invoices`,
    });
    const siblingHeaders = new Headers({
      cookie: syntheticSessionCookie,
      referer: `${siblingPreview.origin}/en-US/admin/invoices`,
    });

    const [ownResult, siblingResult] = await Promise.all([
      runInInstalledPreview(ownPreview, ownHeaders, () =>
        archiveAdministrationInvoice({ invoiceId: syntheticInvoiceId })
      ),
      runInInstalledPreview(siblingPreview, siblingHeaders, () =>
        archiveAdministrationInvoice({ invoiceId: syntheticInvoiceId })
      ),
    ]);
    expect(ownResult).toHaveProperty("data");
    expect(siblingResult).toHaveProperty("serverError");
    expect(siblingPreview.api.handlerCalls).toEqual([]);

    ownGranted = false;
    expect(
      await runInInstalledPreview(ownPreview, ownHeaders, () =>
        archiveAdministrationInvoice({ invoiceId: syntheticInvoiceId })
      )
    ).toHaveProperty("serverError");

    // Failing mutation (HTTP 500, HTTP 401, tampered revision, unavailable) sends at most once: no retries!
    for (const mode of [
      "http-500",
      "http-401",
      "tampered",
      "unavailable",
    ] as const) {
      const failing = await openInstalledInvoicesPreview(own, {
        getSession: async () => ({ user: syntheticAdminUser }),
        createInvoice: () => Effect.fail(new AdminInvoicesUnavailable()),
        cancelInvoice: () => Effect.fail(new AdminInvoicesUnavailable()),
        archiveInvoice: () => Effect.fail(new AdminInvoicesUnavailable()),
      });
      const invoicePosts: string[] = [];
      const base = failing.world.provider.answer;
      failing.world.provider.answer = async (request) => {
        if (request.method !== "POST") return base(request);
        const body = await request.clone().text();
        if (body.includes("AdminInvoices.")) {
          invoicePosts.push(body);
        }
        if (mode === "http-500") return new Response("err", { status: 500 });
        if (mode === "http-401") return new Response("unauth", { status: 401 });
        const response = await base(request);
        if (mode === "tampered") {
          const headers = new Headers(response.headers);
          headers.set(backendRevisionHeader, "0".repeat(40));
          headers.set(
            previewGenerationHeader,
            response.headers.get(previewGenerationHeader) ?? ""
          );
          return new Response(response.body, {
            status: response.status,
            headers,
          });
        }
        return response;
      };
      const headers = new Headers({
        cookie: syntheticSessionCookie,
        referer: `${failing.origin}/en-US/admin/invoices`,
      });
      await runInInstalledPreview(failing, headers, async () => {
        expect(await createAdministrationInvoice(installedCreateInput)).toEqual(
          {
            serverError: m.accountingInvoiceCreateFailed(
              {},
              { locale: "en-US" }
            ),
          }
        );
        expect(
          await cancelAdministrationInvoice({
            invoiceId: syntheticInvoiceId,
            confirmedCustomerNotice: true,
          })
        ).toEqual({
          serverError: m.accountingInvoiceCancelFailed({}, { locale: "en-US" }),
        });
        expect(
          await archiveAdministrationInvoice({ invoiceId: syntheticInvoiceId })
        ).toEqual({
          serverError: m.accountingInvoiceHideFailed({}, { locale: "en-US" }),
        });
      });
      // Exactly one invoice RPC POST per mutation (3 total), proving zero retries!
      expect(invoicePosts).toHaveLength(3);
    }

    // Closed preview sends zero RPCs.
    const closing = await openInstalledInvoicesPreview(own, {
      getSession: async () => ({ user: syntheticAdminUser }),
    });
    await runInInstalledPreview(
      closing,
      new Headers({
        cookie: syntheticSessionCookie,
        referer: `${closing.origin}/en-US/admin/invoices`,
      }),
      async () => {
        await closing.close();
        expect(
          await createAdministrationInvoice(installedCreateInput)
        ).toHaveProperty("serverError");
        expect(
          await archiveAdministrationInvoice({ invoiceId: syntheticInvoiceId })
        ).toHaveProperty("serverError");
      }
    );
    expect(closing.world.envelopes).toEqual([]);
    expectNoLocalExecution();
  });

  test("executes retry, mark-paid, and partial-credit actions through the paired API with validation, error copy, revalidation, audit and zero retries on failure", async () => {
    access.set("signed-out");
    const preview = await openInstalledInvoicesPreview(own, {
      getSession: async (headers) =>
        headers.get("cookie") === syntheticSessionCookie
          ? { user: syntheticAdminUser }
          : null,
      hasGrant: () => Effect.succeed(true),
    });
    const csHeaders = new Headers({
      cookie: syntheticNoisyCookies,
      referer: `${preview.origin}/cs-CZ/admin/invoices`,
    });

    const results = await withAmbientEnv(
      { WORKSPACE_ADMIN_TRANSPORT: "local" },
      () =>
        runInInstalledPreview(preview, csHeaders, async () => {
          // Strict input validation rejects bad date and excess fields before any RPC.
          const invalidPaid = await markAdministrationInvoicePaid({
            invoiceId: syntheticInvoiceId,
            paidOn: "2026-02-30",
          });
          const excessCreditInput = {
            invoiceId: syntheticInvoiceId,
            requestId: syntheticCreditRequestId,
            amount: "100.00",
            confirmedCustomerNotice: true,
            extra: true,
          };
          const invalidCredit =
            await creditAdministrationInvoice(excessCreditInput);
          expect(invalidPaid.validationErrors).toBeDefined();
          expect(invalidCredit.validationErrors).toBeDefined();
          expect(preview.api.handlerCalls).toEqual([]);

          return {
            retried: await retryAdministrationInvoice({
              invoiceId: syntheticInvoiceId,
            }),
            markedPaid: await markAdministrationInvoicePaid({
              invoiceId: syntheticInvoiceId,
              paidOn: "2026-10-06",
            }),
            credited: await creditAdministrationInvoice({
              invoiceId: syntheticInvoiceId,
              requestId: syntheticCreditRequestId,
              amount: "100.00",
              confirmedCustomerNotice: false,
            }),
          };
        })
    );

    expect(results.retried).toEqual({ data: installedRetryResultFixture });
    expect(results.markedPaid).toEqual({
      data: {
        invoiceId: syntheticInvoiceId,
        paidOn: "2026-10-06",
        changed: true,
      },
    });
    expect(results.credited).toEqual({
      data: {
        outcome: "credited",
        correctiveDocumentNumber: "WS-OD-2026-000102",
        creditNoteId: syntheticCreditNoteId,
      },
    });
    expect(updatedTags).toEqual([
      installedRecordTag,
      installedRecordTag,
      installedRecordTag,
    ]);
    expect(revalidatedPaths).toEqual([
      ...invoicePaths,
      reservationPath,
      ...invoicePaths,
      ...invoicePaths,
    ]);
    expect(preview.api.handlerCalls).toEqual([
      {
        rpc: "AdminInvoices.resendInvoice",
        locale: "cs-CZ",
        actorAccountId: syntheticAdminUser.id,
        payload: { invoiceId: syntheticInvoiceId },
      },
      {
        rpc: "AdminInvoices.markInvoicePaid",
        locale: "cs-CZ",
        actorAccountId: syntheticAdminUser.id,
        payload: { invoiceId: syntheticInvoiceId, paidOn: "2026-10-06" },
      },
      {
        rpc: "AdminInvoices.creditInvoice",
        locale: "cs-CZ",
        actorAccountId: syntheticAdminUser.id,
        payload: {
          invoiceId: syntheticInvoiceId,
          requestId: syntheticCreditRequestId,
          amount: "100.00",
          confirmedCustomerNotice: false,
        },
      },
    ]);
    expect(
      preview.api.actionLog.actions().map(({ operation, caller, end }) => ({
        operation,
        actorAccountId: caller.actor.accountId,
        channel: caller.channel._tag,
        outcome: end?.outcome,
      }))
    ).toEqual([
      {
        operation: "administration.resendInvoice",
        actorAccountId: adminAccountId,
        channel: "AdminUi",
        outcome: "succeeded",
      },
      {
        operation: "administration.markInvoicePaid",
        actorAccountId: adminAccountId,
        channel: "AdminUi",
        outcome: "succeeded",
      },
      {
        operation: "administration.creditInvoice",
        actorAccountId: adminAccountId,
        channel: "AdminUi",
        outcome: "succeeded",
      },
    ]);

    // Domain refusals are localized without tag replay or revalidation.
    updatedTags.length = 0;
    revalidatedPaths.length = 0;
    const refusing = await openInstalledInvoicesPreview(own, {
      getSession: async () => ({ user: syntheticAdminUser }),
      hasGrant: () => Effect.succeed(true),
      resendInvoice: () =>
        Effect.fail(
          new AdminInvoiceEmailAlreadyAccepted({ message: "English" })
        ),
      markInvoicePaid: () =>
        Effect.fail(
          new AdminInvoicePaymentRejected({
            code: "already_paid",
            message: "English",
          })
        ),
      creditInvoice: () =>
        Effect.fail(
          new AdminInvoicePartialCreditRejected({
            code: "invalid_credit_amount",
            message: "English",
          })
        ),
    });
    await runInInstalledPreview(
      refusing,
      new Headers({
        cookie: syntheticSessionCookie,
        referer: `${refusing.origin}/cs-CZ/admin/invoices`,
      }),
      async () => {
        expect(
          await retryAdministrationInvoice({ invoiceId: syntheticInvoiceId })
        ).toEqual({
          serverError: m.accountingInvoiceRetryAlreadyAccepted(
            {},
            { locale: "cs-CZ" }
          ),
        });
        expect(
          await markAdministrationInvoicePaid({
            invoiceId: syntheticInvoiceId,
            paidOn: "2026-10-06",
          })
        ).toEqual({
          serverError: getInvoicePaymentErrorMessage("already_paid", "cs-CZ"),
        });
        expect(
          await creditAdministrationInvoice({
            invoiceId: syntheticInvoiceId,
            requestId: syntheticCreditRequestId,
            amount: "100.00",
            confirmedCustomerNotice: false,
          })
        ).toEqual({
          serverError: getInvoiceCancellationErrorMessage(
            "invalid_credit_amount",
            "cs-CZ"
          ),
        });
      }
    );

    // Not-found refusals and unauthorized callers map identically without revalidation.
    const missing = await openInstalledInvoicesPreview(own, {
      getSession: async () => ({ user: syntheticAdminUser }),
      hasGrant: () => Effect.succeed(true),
      resendInvoice: () => Effect.fail(new AdminInvoiceNotFound()),
      markInvoicePaid: () => Effect.fail(new AdminInvoiceNotFound()),
      creditInvoice: () => Effect.fail(new AdminInvoiceNotFound()),
    });
    const denied = await openInstalledInvoicesPreview(own, {
      getSession: async () => ({ user: syntheticAdminUser }),
      hasGrant: () => Effect.succeed(false),
    });
    await runInInstalledPreview(
      missing,
      new Headers({
        cookie: syntheticSessionCookie,
        referer: `${missing.origin}/en-US/admin/invoices`,
      }),
      async () => {
        expect(
          await retryAdministrationInvoice({ invoiceId: syntheticInvoiceId })
        ).toEqual({
          serverError: m.accountingInvoiceRetryDeliveryError(
            {},
            { locale: "en-US" }
          ),
        });
        expect(
          await markAdministrationInvoicePaid({
            invoiceId: syntheticInvoiceId,
            paidOn: "2026-10-06",
          })
        ).toEqual({
          serverError: m.accountingInvoiceNotFound({}, { locale: "en-US" }),
        });
        expect(
          await creditAdministrationInvoice({
            invoiceId: syntheticInvoiceId,
            requestId: syntheticCreditRequestId,
            amount: "100.00",
            confirmedCustomerNotice: false,
          })
        ).toEqual({
          serverError: m.accountingInvoiceNotFound({}, { locale: "en-US" }),
        });
      }
    );
    await runInInstalledPreview(
      denied,
      new Headers({
        cookie: syntheticSessionCookie,
        referer: `${denied.origin}/en-US/admin/invoices`,
      }),
      async () => {
        expect(
          await retryAdministrationInvoice({ invoiceId: syntheticInvoiceId })
        ).toEqual({
          serverError: m.accountingInvoiceRetryDeliveryError(
            {},
            { locale: "en-US" }
          ),
        });
        expect(
          await markAdministrationInvoicePaid({
            invoiceId: syntheticInvoiceId,
            paidOn: "2026-10-06",
          })
        ).toEqual({
          serverError: m.accountingInvoiceMarkPaidFailed(
            {},
            { locale: "en-US" }
          ),
        });
        expect(
          await creditAdministrationInvoice({
            invoiceId: syntheticInvoiceId,
            requestId: syntheticCreditRequestId,
            amount: "100.00",
            confirmedCustomerNotice: false,
          })
        ).toEqual({
          serverError: m.accountingInvoiceCreditFailed({}, { locale: "en-US" }),
        });
      }
    );
    expect(denied.api.handlerCalls).toEqual([]);

    // HTTP 500 sends at most one invoice POST per mutation (no retries) and closed preview sends none.
    const failing = await openInstalledInvoicesPreview(own, {
      getSession: async () => ({ user: syntheticAdminUser }),
    });
    const invoicePosts: string[] = [];
    const base = failing.world.provider.answer;
    failing.world.provider.answer = async (request) => {
      if (request.method !== "POST") return base(request);
      const body = await request.clone().text();
      if (body.includes("AdminInvoices.")) {
        invoicePosts.push(body);
        return new Response("err", { status: 500 });
      }
      return base(request);
    };
    await runInInstalledPreview(
      failing,
      new Headers({
        cookie: syntheticSessionCookie,
        referer: `${failing.origin}/en-US/admin/invoices`,
      }),
      async () => {
        expect(
          await retryAdministrationInvoice({ invoiceId: syntheticInvoiceId })
        ).toHaveProperty("serverError");
        expect(
          await markAdministrationInvoicePaid({
            invoiceId: syntheticInvoiceId,
            paidOn: "2026-10-06",
          })
        ).toHaveProperty("serverError");
        expect(
          await creditAdministrationInvoice({
            invoiceId: syntheticInvoiceId,
            requestId: syntheticCreditRequestId,
            amount: "100.00",
            confirmedCustomerNotice: false,
          })
        ).toHaveProperty("serverError");
      }
    );
    expect(invoicePosts).toHaveLength(3);

    expect(updatedTags).toEqual([]);
    expect(revalidatedPaths).toEqual([]);
    expectNoLocalExecution();
    expectLogsExcludeCredentials();
  });
});

describe("ordinary non-installed invoice administration actions", () => {
  test("preserves local authorization, local services, local audit log, and revalidation outside installed previews", async () => {
    const result = await withAmbientEnv(
      { WORKSPACE_ADMIN_TRANSPORT: "local" },
      () =>
        requestHeaders.run(
          new Headers({
            referer: "https://deskohub.test/en-US/admin/invoices",
          }),
          async () => ({
            customers: await searchAdministrationInvoiceCustomers({
              query: "Synthetic",
            }),
            created: await createAdministrationInvoice(installedCreateInput),
            archived: await archiveAdministrationInvoice({
              invoiceId: syntheticInvoiceId,
            }),
            retried: await retryAdministrationInvoice({
              invoiceId: syntheticInvoiceId,
            }),
            markedPaid: await markAdministrationInvoicePaid({
              invoiceId: syntheticInvoiceId,
              paidOn: "2026-10-06",
            }),
            credited: await creditAdministrationInvoice({
              invoiceId: syntheticInvoiceId,
              requestId: syntheticCreditRequestId,
              amount: "100.00",
              confirmedCustomerNotice: false,
            }),
          })
        )
    );

    expect(result.customers).toEqual({ data: [installedCustomerFixture] });
    expect(result.created).toMatchObject({
      data: {
        invoiceNumber: formatInvoiceNumber({ year: 2026, sequence: 999 }),
      },
    });
    expect(result.archived).toMatchObject({ data: { changed: true } });
    expect(result.retried).toMatchObject({ data: { changed: true } });
    expect(result.markedPaid).toMatchObject({ data: { changed: true } });
    expect(result.credited).toEqual({
      data: {
        outcome: "credited",
        correctiveDocumentNumber: "WS-OD-2026-LOCAL2",
        creditNoteId: syntheticCreditNoteId,
      },
    });
    expect(access.reads()).toBe(6);
    expect(localServiceCalls.map((c) => c.method)).toEqual([
      "searchCustomers",
      "create",
      "archive",
      "retry",
      "markPaid",
      "credit",
    ]);
    expect(localActionLog.actions()).toHaveLength(5);
    expect(revalidatedPaths).toEqual([
      ...invoicePaths,
      ...invoicePaths,
      ...invoicePaths,
      ...invoicePaths,
      ...invoicePaths,
    ]);
  });
});

import "@/shared/testing/workspace-test-env";

import { afterAll, beforeEach, describe, expect, mock, test } from "bun:test";
import { AdministrationDotyposCustomerId } from "@deskohub/workspace-admin-api";
import { withAmbientEnv } from "@deskohub/workspace-backend/shared/preview-runtime.test-utils";
import { recordAdministratorAccess } from "@deskohub/workspace-backend/shared/testing/administration-rpc.test-utils";
import {
  backendRevisionHeader,
  previewGenerationHeader,
} from "@deskohub/workspace-cloud-run/preview-generation";
import { invoiceBuyerSchema } from "@deskohub/workspace-domain/features/accounting/billing-identity";
import { EffectDrizzleQueryError } from "drizzle-orm/effect-core";
import { Cause, Effect, Layer, Option, Predicate, Schema } from "effect";
import { customerAccountIdSchema } from "@/features/account/customer-account";
import { InvoiceSettlement } from "@/features/accounting/invoice-settlement";
import { m } from "@/features/administration/i18n";
import { administrationHeaders } from "@/features/administration/installed-administration.test-utils";
import { monitorWebsiteProviders } from "@/features/administration/website-providers.test-utils";
import { mockAdministratorAccess } from "@/features/administrators/server/administrator-access.test-utils";
import type { Locale } from "@/features/i18n";
import { originOf } from "@/shared/rpc/preview-cache-receiver.test-utils";
import {
  bootWorld,
  recordsFor,
} from "@/shared/rpc/preview-frontend-bootstrap.test-utils";
import { conflictingAmbientConfig } from "@/shared/rpc/preview-frontend-request.test-utils";
import { own, sibling } from "@/shared/rpc/preview-frontend-session.test-utils";
import { bindingFor } from "@/shared/rpc/preview-frontend-startup.test-utils";
import { pageOutcome } from "@/shared/testing/page-outcome.test-utils";
import {
  AdminInvoicesUnavailable,
  installedCorrectivePdfFixture,
  installedCreationDefaultsFixture,
  installedInvoiceDetailFixture,
  installedInvoicePageFixture,
  installedInvoicePdfFixture,
  installedInvoicePreviews,
  installedInvoiceRowFixture,
  installedPartialCreditPdfFixture,
  installedPredecessorDetailFixture,
  installedPreviewPdfFixture,
  installedUnreadableRowFixture,
  syntheticAdminUser,
  syntheticCreditNoteId,
  syntheticHiddenReplacementId,
  syntheticInvoiceId,
  syntheticNoisyCookies,
  syntheticOtherAdminUser,
  syntheticOtherSessionCookie,
  syntheticPredecessorId,
  syntheticPreviewId,
  syntheticSessionCookie,
} from "./installed-invoices.test-utils";
import { invoiceAdministrationDetail } from "./invoice-detail.test-utils";

const access = mockAdministratorAccess("installed-invoice-reads");

let currentLocale: Locale = "cs-CZ";
let connectionCalls = 0;
const localServiceCalls: Array<{
  readonly method: string;
  readonly args: unknown[];
}> = [];
const localBreadcrumbCalls: string[] = [];
const localPreviewOpens: Array<{
  readonly id: string;
  readonly administratorAccountId: string;
}> = [];

const requestHeaders = administrationHeaders("/cs-CZ/admin/invoices");

mock.module("server-only", () => ({}));
const nextServer = await import("next/server");
mock.module("next/server", () => ({
  ...nextServer,
  after: () => undefined,
  connection: async () => {
    connectionCalls += 1;
  },
}));
const nextHeaders = await import("next/headers");
mock.module("next/headers", () => ({
  ...nextHeaders,
  cookies: async () => ({ get: () => undefined, getAll: () => [] }),
  headers: requestHeaders.read,
}));
mock.module("next/root-params", () => ({
  locale: () => Promise.resolve(currentLocale),
}));

const expectNoWebsiteProviders = await monitorWebsiteProviders();

const localDetail = invoiceAdministrationDetail({
  id: syntheticInvoiceId,
  invoiceNumber: "WS-FV-2026-999001",
  replacesInvoiceId: null,
  replacedByInvoiceId: null,
});
const localPdf = {
  fileName: "local-invoice.pdf",
  bytes: Uint8Array.from([37, 80, 68, 70, 45, 76]),
};

const { InvoiceAdministrationService } = await import(
  "./invoice-administration.service"
);
const { InvoiceBreadcrumbService } = await import(
  "./invoice-breadcrumb.service"
);
const { InvoicePreviews } = await import("./invoice-previews.service");

const originalInvoicesLive = InvoiceAdministrationService.Live;
const originalBreadcrumbLive = InvoiceBreadcrumbService.Live;
const originalPreviewsLive = InvoicePreviews.Live;

InvoiceAdministrationService.Live = Layer.mock(InvoiceAdministrationService, {
  listWithUnreadable: (query) =>
    Effect.sync(() => {
      localServiceCalls.push({ method: "listWithUnreadable", args: [query] });
      return {
        filtersApplied: true,
        items: [],
        total: 0,
        page: 1,
        pageSize: 25,
        pageCount: 1,
      };
    }),
  get: (invoiceId, scope) =>
    Effect.sync(() => {
      localServiceCalls.push({ method: "get", args: [invoiceId, scope] });
      return localDetail;
    }),
  getCreationDefaults: () =>
    Effect.sync(() => {
      localServiceCalls.push({ method: "getCreationDefaults", args: [] });
      return {
        currencies: [{ code: "CZK", exponent: 2, name: "Czech koruna" }],
        defaultCurrency: "CZK",
        defaultServiceDate: "2026-01-01",
        defaultDueDate: "2026-01-15",
        suggestedVariableSymbol: "2026000001",
      };
    }),
  getPdf: (invoiceId, scope) =>
    Effect.sync(() => {
      localServiceCalls.push({ method: "getPdf", args: [invoiceId, scope] });
      return localPdf;
    }),
  getCorrectiveDocumentPdf: (invoiceId, scope) =>
    Effect.sync(() => {
      localServiceCalls.push({
        method: "getCorrectiveDocumentPdf",
        args: [invoiceId, scope],
      });
      return localPdf;
    }),
  getPartialCreditPdf: (invoiceId, creditNoteId, scope) =>
    Effect.sync(() => {
      localServiceCalls.push({
        method: "getPartialCreditPdf",
        args: [invoiceId, creditNoteId, scope],
      });
      return localPdf;
    }),
});

InvoiceBreadcrumbService.Live = Layer.mock(InvoiceBreadcrumbService, {
  getInvoiceNumber: (invoiceId) =>
    Effect.sync(() => {
      localBreadcrumbCalls.push(invoiceId);
      return "WS-FV-2026-999001";
    }),
});

InvoicePreviews.Live = Layer.mock(InvoicePreviews, {
  open: (input) =>
    Effect.sync(() => {
      localPreviewOpens.push(input);
      return Option.some(localPdf);
    }),
});

const {
  loadInvoiceAdministrationChainLinks,
  loadInvoiceAdministrationCorrectiveDocumentPdf,
  loadInvoiceAdministrationDetail,
  loadInvoiceAdministrationList,
  loadInvoiceAdministrationPartialCreditPdf,
  loadInvoiceAdministrationPdf,
  loadInvoiceCreationPage,
  loadInvoicePreviewPdf,
  loadLinkedInvoices,
} = await import("./page-data.server");
const { loadInvoiceAdministrationBreadcrumbLabel } = await import(
  "./invoice-breadcrumb.server"
);

const {
  openBootSession,
  openInstalledInvoicesPreview,
  runInInstalledPreview,
  expectLogsExcludeCredentials,
} = installedInvoicePreviews(requestHeaders, recordAdministratorAccess);
afterAll(() => {
  InvoiceAdministrationService.Live = originalInvoicesLive;
  InvoiceBreadcrumbService.Live = originalBreadcrumbLive;
  InvoicePreviews.Live = originalPreviewsLive;
});

const readInvoiceList = async () => {
  const { query, invoices } = loadInvoiceAdministrationList(
    Promise.resolve({ sort: "issuedAt", direction: "desc", page: "2" })
  );
  return { query: await query, invoices: await invoices };
};

const linkedCustomer = {
  customerId: AdministrationDotyposCustomerId.make("customer-1"),
};
const allReadLoaders: ReadonlyArray<readonly [string, () => Promise<unknown>]> =
  [
    [
      "list",
      () =>
        loadInvoiceAdministrationList(
          Promise.resolve({ sort: "issuedAt", direction: "desc", page: "2" })
        ).invoices,
    ],
    ["linked", () => loadLinkedInvoices(linkedCustomer, 5)],
    ["defaults", () => loadInvoiceCreationPage()],
    ["detail", () => loadInvoiceAdministrationDetail(syntheticInvoiceId)],
    [
      "chain",
      () =>
        loadInvoiceAdministrationChainLinks({
          replacesInvoiceId: syntheticPredecessorId,
          replacedByInvoiceId: null,
        }),
    ],
    [
      "breadcrumb",
      () =>
        loadInvoiceAdministrationBreadcrumbLabel(syntheticInvoiceId, "cs-CZ"),
    ],
    ["pdf", () => loadInvoiceAdministrationPdf("cs-CZ", syntheticInvoiceId)],
    [
      "corrective-pdf",
      () =>
        loadInvoiceAdministrationCorrectiveDocumentPdf(
          "cs-CZ",
          syntheticInvoiceId
        ),
    ],
    [
      "partial-credit-pdf",
      () =>
        loadInvoiceAdministrationPartialCreditPdf(
          "cs-CZ",
          syntheticInvoiceId,
          syntheticCreditNoteId
        ),
    ],
    ["preview-pdf", () => loadInvoicePreviewPdf("cs-CZ", syntheticPreviewId)],
  ];

const expectFailedClosed = async <A>(load: () => Promise<A>) => {
  const error = await load().then(
    () => undefined,
    (cause: unknown) => cause
  );
  expect(error).toBeDefined();
  const digest = Predicate.hasProperty(error, "digest")
    ? error.digest
    : undefined;
  expect(digest).not.toBe("NEXT_HTTP_ERROR_FALLBACK;404");
  expect(
    Predicate.isString(digest) && digest.startsWith("NEXT_REDIRECT;")
  ).toBe(false);
};

const expectNoLocalExecution = () => {
  expect(access.reads()).toBe(0);
  expectNoWebsiteProviders();
  expect(localServiceCalls).toEqual([]);
  expect(localBreadcrumbCalls).toEqual([]);
  expect(localPreviewOpens).toEqual([]);
};

beforeEach(() => {
  access.reset();
  currentLocale = "cs-CZ";
  connectionCalls = 0;
  localServiceCalls.length = 0;
  localBreadcrumbCalls.length = 0;
  localPreviewOpens.length = 0;
});

describe("installed preview invoice administration reads", () => {
  test("reads list, defaults, detail, chain, breadcrumb and all PDFs from the paired API even with local transport env", async () => {
    access.set("signed-out");
    const preview = await openInstalledInvoicesPreview(own, {
      getSession: async (headers) =>
        headers.get("cookie") === syntheticSessionCookie
          ? { user: syntheticAdminUser }
          : null,
      hasGrant: (key) =>
        Effect.succeed(
          key.accountId === syntheticAdminUser.id &&
            key.role === "administrator"
        ),
    });

    const headers = new Headers({
      cookie: syntheticNoisyCookies,
      "x-deskohub-administration-path": "/cs-CZ/admin/invoices",
    });

    const results = await withAmbientEnv(
      { WORKSPACE_ADMIN_TRANSPORT: "local" },
      () =>
        runInInstalledPreview(preview, headers, async () => ({
          list: await readInvoiceList(),
          defaults: await loadInvoiceCreationPage(),
          detail: await loadInvoiceAdministrationDetail(syntheticInvoiceId),
          chain: await loadInvoiceAdministrationChainLinks({
            replacesInvoiceId: syntheticPredecessorId,
            replacedByInvoiceId: syntheticHiddenReplacementId,
          }),
          emptyChain: await loadInvoiceAdministrationChainLinks({
            replacesInvoiceId: null,
            replacedByInvoiceId: null,
          }),
          breadcrumb: await loadInvoiceAdministrationBreadcrumbLabel(
            syntheticInvoiceId,
            "cs-CZ"
          ),
          absentBreadcrumb: await loadInvoiceAdministrationBreadcrumbLabel(
            syntheticPredecessorId,
            "cs-CZ"
          ),
          invalidBreadcrumb: await loadInvoiceAdministrationBreadcrumbLabel(
            "not-a-uuid",
            "cs-CZ"
          ),
          pdf: await loadInvoiceAdministrationPdf("en-US", syntheticInvoiceId),
          correctivePdf: await loadInvoiceAdministrationCorrectiveDocumentPdf(
            "cs-CZ",
            syntheticInvoiceId
          ),
          partialCreditPdf: await loadInvoiceAdministrationPartialCreditPdf(
            "cs-CZ",
            syntheticInvoiceId,
            syntheticCreditNoteId
          ),
          previewPdf: await loadInvoicePreviewPdf("cs-CZ", syntheticPreviewId),
        }))
    );

    expect(results.list.query).toEqual({
      sort: "issuedAt",
      direction: "desc",
      page: 2,
    });
    expect(results.list.invoices).toEqual({
      ...installedInvoicePageFixture,
      items: [
        { ...installedInvoiceRowFixture, passProduct: null },
        installedUnreadableRowFixture,
      ],
    });
    expect(results.defaults).toEqual(installedCreationDefaultsFixture);
    expect(results.detail.id).toBe(syntheticInvoiceId);
    expect(results.detail.invoiceNumber).toBe("WS-FV-2026-000101");
    expect(results.detail.passProduct).toBeNull();
    expect(results.detail.buyer).toEqual(
      Schema.decodeUnknownSync(invoiceBuyerSchema)(
        installedInvoiceDetailFixture.buyer
      )
    );
    expect(
      InvoiceSettlement.$is("PaymentRequested")(results.detail.settlement)
    ).toBe(true);
    expect(results.chain).toEqual({
      replaces: {
        id: syntheticPredecessorId,
        invoiceNumber: installedPredecessorDetailFixture.invoiceNumber,
      },
      replacedBy: null,
    });
    expect(results.emptyChain).toEqual({ replaces: null, replacedBy: null });
    expect(results.breadcrumb).toBe(
      m.accountingInvoiceBreadcrumb(
        { invoiceNumber: installedInvoiceDetailFixture.invoiceNumber },
        { locale: "cs-CZ" }
      )
    );
    expect(results.absentBreadcrumb).toBeUndefined();
    expect(results.invalidBreadcrumb).toBeUndefined();
    expect(results.pdf).toEqual(installedInvoicePdfFixture);
    expect(results.correctivePdf).toEqual(installedCorrectivePdfFixture);
    expect(results.partialCreditPdf).toEqual(installedPartialCreditPdfFixture);
    expect(results.previewPdf).toEqual(installedPreviewPdfFixture);

    expect(connectionCalls).toBe(12);
    expectNoLocalExecution();
    expect(preview.api.actionLog.actions()).toEqual([]);
    expect(preview.api.forwardedCookies).toHaveLength(11);
    expect(
      preview.api.forwardedCookies.every(
        (cookie) => cookie === syntheticSessionCookie
      )
    ).toBe(true);
    expect(
      preview.api.sessionQueries.every(
        (query) =>
          query.disableRefresh === true && query.disableCookieCache === true
      )
    ).toBe(true);
    expect(
      preview.api.grantLookups.every(
        (lookup) =>
          lookup.accountId ===
            customerAccountIdSchema.make(syntheticAdminUser.id) &&
          lookup.role === "administrator"
      )
    ).toBe(true);
    expect(preview.api.handlerCalls).toEqual([
      {
        rpc: "AdminInvoices.listInvoices",
        locale: "cs-CZ",
        actorAccountId: syntheticAdminUser.id,
        payload: { sort: "issuedAt", direction: "desc", page: 2 },
      },
      {
        rpc: "AdminInvoices.getInvoiceCreationDefaults",
        locale: "cs-CZ",
        actorAccountId: syntheticAdminUser.id,
        payload: undefined,
      },
      {
        rpc: "AdminInvoices.getInvoice",
        locale: "cs-CZ",
        actorAccountId: syntheticAdminUser.id,
        payload: { invoiceId: syntheticInvoiceId },
      },
      {
        rpc: "AdminInvoices.getInvoice",
        locale: "cs-CZ",
        actorAccountId: syntheticAdminUser.id,
        payload: { invoiceId: syntheticPredecessorId },
      },
      {
        rpc: "AdminInvoices.getInvoice",
        locale: "cs-CZ",
        actorAccountId: syntheticAdminUser.id,
        payload: { invoiceId: syntheticHiddenReplacementId },
      },
      {
        rpc: "AdminInvoices.getInvoiceBreadcrumb",
        locale: "cs-CZ",
        actorAccountId: syntheticAdminUser.id,
        payload: { invoiceId: syntheticInvoiceId },
      },
      {
        rpc: "AdminInvoices.getInvoiceBreadcrumb",
        locale: "cs-CZ",
        actorAccountId: syntheticAdminUser.id,
        payload: { invoiceId: syntheticPredecessorId },
      },
      {
        rpc: "AdminInvoices.getInvoicePdf",
        locale: "en-US",
        actorAccountId: syntheticAdminUser.id,
        payload: { invoiceId: syntheticInvoiceId },
      },
      {
        rpc: "AdminInvoices.getInvoiceCorrectiveDocumentPdf",
        locale: "cs-CZ",
        actorAccountId: syntheticAdminUser.id,
        payload: { invoiceId: syntheticInvoiceId },
      },
      {
        rpc: "AdminInvoices.getInvoicePartialCreditPdf",
        locale: "cs-CZ",
        actorAccountId: syntheticAdminUser.id,
        payload: {
          invoiceId: syntheticInvoiceId,
          creditNoteId: syntheticCreditNoteId,
        },
      },
      {
        rpc: "AdminInvoices.getInvoicePreviewPdf",
        locale: "cs-CZ",
        actorAccountId: syntheticAdminUser.id,
        payload: { previewId: syntheticPreviewId },
      },
    ]);
    expectLogsExcludeCredentials();
  });

  test("resolves admin preview ownership on the backend without injecting an actor id and maps missing/invalid reads to 404", async () => {
    const preview = await openInstalledInvoicesPreview(own, {
      previewOwnerAccountId: syntheticAdminUser.id,
      getSession: async (headers) => {
        if (headers.get("cookie") === syntheticSessionCookie) {
          return { user: syntheticAdminUser };
        }
        if (headers.get("cookie") === syntheticOtherSessionCookie) {
          return { user: syntheticOtherAdminUser };
        }
        return null;
      },
      hasGrant: () => Effect.succeed(true),
    });

    const otherAdminHeaders = new Headers({
      cookie: syntheticOtherSessionCookie,
      "x-deskohub-administration-path": `/cs-CZ/admin/invoice-previews/${syntheticPreviewId}`,
    });
    const ownerHeaders = new Headers({
      cookie: syntheticSessionCookie,
      "x-deskohub-administration-path": `/cs-CZ/admin/invoices/${syntheticInvoiceId}`,
    });

    // Another authenticated administrator cannot open the first admin's preview.
    expect(
      await runInInstalledPreview(preview, otherAdminHeaders, () =>
        pageOutcome(() => loadInvoicePreviewPdf("cs-CZ", syntheticPreviewId))
      )
    ).toEqual({ kind: "not-found" });

    // Unknown/hidden records return 404 across detail and PDF loaders.
    await runInInstalledPreview(preview, ownerHeaders, async () => {
      expect(
        await pageOutcome(() =>
          loadInvoiceAdministrationDetail(syntheticHiddenReplacementId)
        )
      ).toEqual({ kind: "not-found" });
      expect(
        await pageOutcome(() =>
          loadInvoiceAdministrationPdf("cs-CZ", syntheticHiddenReplacementId)
        )
      ).toEqual({ kind: "not-found" });
      expect(
        await pageOutcome(() =>
          loadInvoiceAdministrationCorrectiveDocumentPdf(
            "cs-CZ",
            syntheticHiddenReplacementId
          )
        )
      ).toEqual({ kind: "not-found" });
      expect(
        await pageOutcome(() =>
          loadInvoiceAdministrationPartialCreditPdf(
            "cs-CZ",
            syntheticInvoiceId,
            syntheticHiddenReplacementId
          )
        )
      ).toEqual({ kind: "not-found" });
      // Malformed identifiers and invalid route locales answer 404 without calling the backend.
      expect(
        await pageOutcome(() => loadInvoicePreviewPdf("cs-CZ", "not-a-preview"))
      ).toEqual({ kind: "not-found" });
      expect(
        await pageOutcome(() =>
          loadInvoiceAdministrationPdf("xx", syntheticInvoiceId)
        )
      ).toEqual({ kind: "not-found" });
      expect(
        await pageOutcome(() =>
          loadInvoiceAdministrationPartialCreditPdf(
            "cs-CZ",
            syntheticInvoiceId,
            "not-a-credit-note"
          )
        )
      ).toEqual({ kind: "not-found" });
    });

    expect(preview.api.handlerCalls).toHaveLength(5);
    expect(preview.api.handlerCalls[0]).toEqual({
      rpc: "AdminInvoices.getInvoicePreviewPdf",
      locale: "cs-CZ",
      actorAccountId: syntheticOtherAdminUser.id,
      payload: { previewId: syntheticPreviewId },
    });
    expectNoLocalExecution();
  });

  test("requires the paired API to confirm invoice filters before showing any linked documents", async () => {
    access.set("signed-out");
    const headers = new Headers({ cookie: syntheticSessionCookie });
    const preview = await openInstalledInvoicesPreview(own, {
      getSession: async () => ({ user: syntheticAdminUser }),
    });
    await runInInstalledPreview(preview, headers, async () => {
      await expectFailedClosed(
        () =>
          loadInvoiceAdministrationList(Promise.resolve({ payment: "overdue" }))
            .invoices
      );
      expect(await loadLinkedInvoices(linkedCustomer, 5)).toBeNull();
    });
    expect(preview.api.handlerCalls.map((call) => call.payload)).toEqual([
      { payment: "overdue" },
      { ...linkedCustomer, newest: 5, sort: "issuedAt", direction: "desc" },
    ]);
    expectNoLocalExecution();
    expectLogsExcludeCredentials();
  });

  test("redirects signed-out and unverified callers to sign-in on all read loaders", async () => {
    access.set("administrator");
    const preview = await openInstalledInvoicesPreview(own, {
      getSession: async (headers) =>
        headers.get("cookie") === syntheticSessionCookie
          ? { user: { ...syntheticAdminUser, emailVerified: false } }
          : null,
      hasGrant: () => Effect.succeed(true),
    });

    const expectedRedirect = {
      kind: "redirect" as const,
      location: `/cs-CZ/auth/sign-in?returnTo=${encodeURIComponent("/cs-CZ/admin/invoices")}`,
    };

    for (const headers of [
      new Headers({
        "x-deskohub-administration-path": "/cs-CZ/admin/invoices",
      }),
      new Headers({
        cookie: syntheticSessionCookie,
        "x-deskohub-administration-path": "/cs-CZ/admin/invoices",
      }),
    ]) {
      for (const [, load] of allReadLoaders) {
        expect(
          await runInInstalledPreview(preview, headers, () => pageOutcome(load))
        ).toEqual(expectedRedirect);
      }
    }

    expect(preview.api.handlerCalls).toEqual([]);
    expect(preview.api.grantLookups).toEqual([]);
    expectNoLocalExecution();
    expectLogsExcludeCredentials();
  });

  test("answers 404 for non-administrators, pending-deletion accounts, and review accounts on all read loaders", async () => {
    access.set("administrator");
    const authHeaders = new Headers({
      cookie: syntheticSessionCookie,
      "x-deskohub-administration-path": "/cs-CZ/admin/invoices",
    });

    const nonAdmin = await openInstalledInvoicesPreview(own, {
      getSession: async () => ({ user: syntheticAdminUser }),
      hasGrant: () => Effect.succeed(false),
    });
    const pendingDeletion = await openInstalledInvoicesPreview(own, {
      getSession: async () => ({
        user: { ...syntheticAdminUser, deletionRequestedAt: new Date(0) },
      }),
      hasGrant: () => Effect.succeed(true),
    });
    const reviewAccount = await openInstalledInvoicesPreview(own, {
      getSession: async () => ({ user: syntheticAdminUser }),
      hasGrant: () => Effect.succeed(true),
      review: true,
    });

    for (const preview of [nonAdmin, pendingDeletion, reviewAccount]) {
      for (const [, load] of allReadLoaders) {
        expect(
          await runInInstalledPreview(preview, authHeaders, () =>
            pageOutcome(load)
          )
        ).toEqual({ kind: "not-found" });
      }
      expect(preview.api.handlerCalls).toEqual([]);
    }

    expect(nonAdmin.api.grantLookups).toHaveLength(allReadLoaders.length);
    expect(pendingDeletion.api.grantLookups).toEqual([]);
    expect(reviewAccount.api.grantLookups).toEqual([]);
    expectNoLocalExecution();
  });

  test("isolates sibling previews and enforces grant revocation immediately", async () => {
    let ownGranted = true;
    const siblingDetail = {
      ...installedInvoiceDetailFixture,
      invoiceNumber: "WS-FV-2026-SIBLING",
    };
    const ownPreview = await openInstalledInvoicesPreview(own, {
      getSession: async () => ({ user: syntheticAdminUser }),
      hasGrant: () => Effect.succeed(ownGranted),
    });
    const siblingPreview = await openInstalledInvoicesPreview(sibling, {
      getSession: async () => ({ user: syntheticAdminUser }),
      hasGrant: () => Effect.succeed(true),
      getInvoice: () => Effect.succeed(siblingDetail),
    });

    const authHeaders = new Headers({
      cookie: syntheticSessionCookie,
      "x-deskohub-administration-path": `/cs-CZ/admin/invoices/${syntheticInvoiceId}`,
    });

    const [ownDetail, otherDetail] = await Promise.all([
      runInInstalledPreview(ownPreview, authHeaders, () =>
        loadInvoiceAdministrationDetail(syntheticInvoiceId)
      ),
      runInInstalledPreview(siblingPreview, authHeaders, () =>
        loadInvoiceAdministrationDetail(syntheticInvoiceId)
      ),
    ]);

    expect(ownDetail.invoiceNumber).toBe("WS-FV-2026-000101");
    expect(otherDetail.invoiceNumber).toBe("WS-FV-2026-SIBLING");

    ownGranted = false;
    expect(
      await runInInstalledPreview(ownPreview, authHeaders, () =>
        pageOutcome(() => loadInvoiceAdministrationDetail(syntheticInvoiceId))
      )
    ).toEqual({ kind: "not-found" });
    expectNoLocalExecution();
  });

  test("fails closed on backend errors, tampered headers, closed preview, and escaped callbacks", async () => {
    access.set("administrator");
    const authHeaders = new Headers({
      cookie: syntheticSessionCookie,
      "x-deskohub-administration-path": "/cs-CZ/admin/invoices",
    });

    const unavailable = await openInstalledInvoicesPreview(own, {
      getSession: async () => ({ user: syntheticAdminUser }),
      listInvoices: () => Effect.fail(new AdminInvoicesUnavailable()),
      getInvoice: () => Effect.fail(new AdminInvoicesUnavailable()),
      getInvoicePdf: () => Effect.fail(new AdminInvoicesUnavailable()),
      getInvoicePreviewPdf: () => Effect.fail(new AdminInvoicesUnavailable()),
      getInvoiceBreadcrumb: () => Effect.fail(new AdminInvoicesUnavailable()),
    });
    const grantFails = await openInstalledInvoicesPreview(own, {
      getSession: async () => ({ user: syntheticAdminUser }),
      hasGrant: () =>
        Effect.fail(
          new EffectDrizzleQueryError({
            query: "select 1",
            params: [],
            cause: Cause.fail(new Error("Synthetic grant lookup failure")),
          })
        ),
    });
    const tampered = await openInstalledInvoicesPreview(own, {
      getSession: async () => ({ user: syntheticAdminUser }),
    });
    const tamperedBase = tampered.world.provider.answer;
    tampered.world.provider.answer = async (request) => {
      const response = await tamperedBase(request);
      if (request.method !== "POST") return response;
      const headers = new Headers(response.headers);
      headers.set(backendRevisionHeader, "0".repeat(40));
      headers.set(
        previewGenerationHeader,
        response.headers.get(previewGenerationHeader) ?? ""
      );
      return new Response(response.body, { status: response.status, headers });
    };

    const sampleReads: ReadonlyArray<() => Promise<unknown>> = [
      () => loadInvoiceAdministrationList(Promise.resolve({})).invoices,
      () => loadInvoiceAdministrationDetail(syntheticInvoiceId),
      () => loadInvoiceAdministrationPdf("cs-CZ", syntheticInvoiceId),
      () => loadInvoicePreviewPdf("cs-CZ", syntheticPreviewId),
      () =>
        loadInvoiceAdministrationBreadcrumbLabel(syntheticInvoiceId, "cs-CZ"),
    ];

    for (const preview of [unavailable, grantFails, tampered]) {
      for (const load of sampleReads) {
        await expectFailedClosed(() =>
          runInInstalledPreview(preview, authHeaders, load)
        );
      }
    }

    // Paired API lacking invoice RPCs fails closed even for a guest.
    const records = recordsFor(bindingFor(own));
    const bareWorld = bootWorld(own, records);
    const { session: bareSession } = await openBootSession(
      bareWorld,
      bareWorld.dependencies,
      conflictingAmbientConfig
    );
    await expectFailedClosed(() =>
      runInInstalledPreview(
        { session: bareSession, origin: originOf(own) },
        new Headers({
          "x-deskohub-administration-path": "/cs-CZ/admin/invoices",
        }),
        () => loadInvoiceAdministrationDetail(syntheticInvoiceId)
      )
    );

    // Closed preview mid-request and escaped callback never touch local services or send RPCs.
    const closing = await openInstalledInvoicesPreview(own, {
      getSession: async () => ({ user: syntheticAdminUser }),
    });
    let lateRun: (() => Promise<void>) | undefined;
    await runInInstalledPreview(closing, authHeaders, async () => {
      await closing.close();
      for (const load of sampleReads) {
        await expectFailedClosed(load);
      }
      const gate = Promise.withResolvers<void>();
      const pending = gate.promise.then(async () => {
        await expectFailedClosed(() =>
          loadInvoiceAdministrationDetail(syntheticInvoiceId)
        );
      });
      lateRun = () => {
        gate.resolve();
        return pending;
      };
    });
    await lateRun?.();
    expect(closing.world.envelopes).toEqual([]);
    expectNoLocalExecution();
    expectLogsExcludeCredentials();
  });
});

describe("ordinary non-installed invoice administration reads", () => {
  test("preserves local authorization and local services outside installed previews", async () => {
    const result = await withAmbientEnv(
      { WORKSPACE_ADMIN_TRANSPORT: "local" },
      async () => ({
        list: await loadInvoiceAdministrationList(Promise.resolve({})).invoices,
        defaults: await loadInvoiceCreationPage(),
        detail: await loadInvoiceAdministrationDetail(syntheticInvoiceId),
        chain: await loadInvoiceAdministrationChainLinks({
          replacesInvoiceId: syntheticPredecessorId,
          replacedByInvoiceId: null,
        }),
        breadcrumb: await loadInvoiceAdministrationBreadcrumbLabel(
          syntheticInvoiceId,
          "cs-CZ"
        ),
        pdf: await loadInvoiceAdministrationPdf("cs-CZ", syntheticInvoiceId),
        correctivePdf: await loadInvoiceAdministrationCorrectiveDocumentPdf(
          "cs-CZ",
          syntheticInvoiceId
        ),
        partialCreditPdf: await loadInvoiceAdministrationPartialCreditPdf(
          "cs-CZ",
          syntheticInvoiceId,
          syntheticCreditNoteId
        ),
        previewPdf: await loadInvoicePreviewPdf("cs-CZ", syntheticPreviewId),
      })
    );

    expect(result.detail).toEqual(localDetail);
    expect(result.chain).toEqual({
      replaces: {
        id: localDetail.id,
        invoiceNumber: localDetail.invoiceNumber,
      },
      replacedBy: null,
    });
    expect(result.breadcrumb).toBe(
      m.accountingInvoiceBreadcrumb(
        { invoiceNumber: "WS-FV-2026-999001" },
        { locale: "cs-CZ" }
      )
    );
    expect(result.pdf).toEqual(localPdf);
    expect(result.correctivePdf).toEqual(localPdf);
    expect(result.partialCreditPdf).toEqual(localPdf);
    expect(result.previewPdf).toEqual(localPdf);
    expect(access.reads()).toBe(9);
    expect(localBreadcrumbCalls).toEqual([syntheticInvoiceId]);
    expect(localPreviewOpens).toEqual([
      {
        id: syntheticPreviewId,
        administratorAccountId: access.administrator.accountId,
      },
    ]);
    expect(localServiceCalls.map((call) => call.method)).toEqual([
      "listWithUnreadable",
      "getCreationDefaults",
      "get",
      "get",
      "getPdf",
      "getCorrectiveDocumentPdf",
      "getPartialCreditPdf",
    ]);
  });
});

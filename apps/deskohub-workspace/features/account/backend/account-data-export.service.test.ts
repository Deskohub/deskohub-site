import "@/shared/testing/workspace-test-env";

import { beforeEach, describe, expect, test } from "bun:test";
import { Effect, Layer, Schema } from "effect";
import { TestClock } from "effect/testing";
import { unzipSync } from "fflate";
import { AnalyticsConsentUnavailable } from "@/features/legal/backend/analytics-consent-ledger";
import { MarketingConsentUnavailable } from "@/features/legal/backend/marketing-consent-ledger";
import { CustomerBookedReservationsUnreadableError } from "@/features/reservation/backend/customer-booked-reservations";
import { ReservationAccessStorageError } from "@/features/reservation-access/backend/reservation-access.repository";
import { ReadLimitExceededError } from "@/shared/backend/read-limit";
import { decodeJson } from "@/shared/testing/json-file.test-utils";
import {
  accountDataExportManifestPath,
  accountDataExportSchemaVersion,
  accountDataExportSections,
} from "../account-data-export-sections";
import { customerAccountUnavailable } from "../customer-account";
import {
  AccountDataExportLimits,
  AccountDataExportLoadError,
  AccountDataExportService,
  AccountDataExportUnavailableError,
} from "./account-data-export.service";
import {
  type AccountDataExportRead,
  type AccountDataExportSources,
  accountDataExportRefusals,
  deskDotyposReservationId,
  exportAccountId,
  exportCorrectiveDocument,
  exportCustomerId,
  exportDotyposReservationId,
  exportInvoice,
  exportReservationId,
  fakeAccountDataExportSources,
  syntheticExportSources,
  unreadableExportProfile,
  unreadableExportQuery,
} from "./account-data-export.test-utils";

// 22:30 UTC on 2026-09-01 is already 2026-09-02 in Prague.
const now = Temporal.Instant.from("2026-09-01T22:30:00Z");

let sources: AccountDataExportSources;
let reads: AccountDataExportRead[];

beforeEach(() => {
  sources = syntheticExportSources();
  reads = [];
});

const smallLimits = {
  reservations: 3,
  payments: 4,
  latePaymentRecoveries: 5,
  discountApplications: 6,
  invoices: 7,
  invoiceDeliveries: 8,
  replacedMarketingConsents: 15,
  legalEvidenceEvents: 9,
  accessGrants: 10,
  issuedPins: 16,
  withdrawals: 11,
  passkeys: 12,
  connectedAssistants: 13,
  analyticsConsentDecisions: 14,
  archiveBytes: 1024 * 1024,
} as const;

const productionLimits = {
  reservations: 500,
  payments: 2000,
  latePaymentRecoveries: 500,
  discountApplications: 2000,
  invoices: 500,
  invoiceDeliveries: 500,
  replacedMarketingConsents: 500,
  legalEvidenceEvents: 2000,
  accessGrants: 500,
  issuedPins: 2000,
  withdrawals: 500,
  passkeys: 500,
  connectedAssistants: 500,
  analyticsConsentDecisions: 2000,
  archiveBytes: 14 * 1024 * 1024,
} as const;

const invoicePdfPath = `invoices/${exportInvoice.invoiceNumber}.pdf`;
const correctiveDocumentPdfPath = `corrective-documents/${exportCorrectiveDocument.documentNumber}.pdf`;

const provideService = (limits?: AccountDataExportLimits) =>
  Effect.provide(
    Layer.merge(
      AccountDataExportService.Default.pipe(
        Layer.provide(fakeAccountDataExportSources(() => sources, reads)),
        Layer.provide(
          limits ? Layer.succeed(AccountDataExportLimits, limits) : Layer.empty
        )
      ),
      TestClock.layer()
    )
  );

const downloadEffect = Effect.gen(function* () {
  yield* TestClock.setTime(now.epochMilliseconds);
  return yield* Effect.flatMap(
    AccountDataExportService,
    (service) => service.download
  );
});

const download = (limits?: AccountDataExportLimits) =>
  downloadEffect.pipe(provideService(limits), Effect.runPromise);

const failureOf = (limits?: AccountDataExportLimits) =>
  downloadEffect.pipe(Effect.flip, provideService(limits), Effect.runPromise);

/** The reads a successful export makes, in order, under `limits`. */
const expectedReads = (
  limits: AccountDataExportLimits,
  workspaceReservationIds = [exportReservationId]
): AccountDataExportRead[] => [
  { source: "resolve" },
  { source: "session" },
  { source: "activity", input: exportAccountId },
  { source: "profile", input: exportCustomerId },
  {
    source: "workspaceReservations",
    input: { dotyposCustomerId: exportCustomerId, limit: limits.reservations },
  },
  {
    source: "bookedReservations",
    input: { customerId: exportCustomerId, limit: limits.reservations },
  },
  {
    source: "payments",
    input: { workspaceReservationIds, limit: limits.payments },
  },
  {
    source: "latePaymentRecoveries",
    input: { workspaceReservationIds, limit: limits.latePaymentRecoveries },
  },
  {
    source: "discountApplications",
    input: { workspaceReservationIds, limit: limits.discountApplications },
  },
  {
    source: "invoices",
    input: { dotyposCustomerId: exportCustomerId, limit: limits.invoices },
  },
  {
    source: "invoiceDeliveries",
    input: {
      dotyposCustomerId: exportCustomerId,
      limit: limits.invoiceDeliveries,
    },
  },
  { source: "marketingConsent", input: exportCustomerId },
  {
    source: "replacedMarketingConsents",
    input: {
      customerId: exportCustomerId,
      limit: limits.replacedMarketingConsents,
    },
  },
  {
    source: "legalEvidenceEvents",
    input: { workspaceReservationIds, limit: limits.legalEvidenceEvents },
  },
  {
    source: "accessGrants",
    input: { workspaceReservationIds, limit: limits.accessGrants },
  },
  {
    source: "issuedPins",
    input: { workspaceReservationIds, limit: limits.issuedPins },
  },
  {
    source: "withdrawals",
    input: { accountId: exportAccountId, limit: limits.withdrawals },
  },
  {
    source: "passkeys",
    input: { accountId: exportAccountId, limit: limits.passkeys },
  },
  {
    source: "connectedAssistants",
    input: { accountId: exportAccountId, limit: limits.connectedAssistants },
  },
  {
    source: "analyticsConsentDecisions",
    input: {
      accountId: exportAccountId,
      limit: limits.analyticsConsentDecisions,
    },
  },
  {
    source: "invoiceDocuments",
    input: {
      dotyposCustomerId: exportCustomerId,
      limit: limits.invoices,
      maxBytes: limits.archiveBytes,
    },
  },
  { source: "correctiveDocument", input: exportInvoice.id },
];

const unzipJson = (bytes: Uint8Array) => {
  const files = unzipSync(bytes);
  const readFile = (path: string) => {
    const file = files[path];
    if (file === undefined) throw new Error(`Missing export entry ${path}`);
    return new TextDecoder().decode(file);
  };
  return {
    names: Object.keys(files),
    bytes: (path: string) => {
      const file = files[path];
      if (file === undefined) throw new Error(`Missing export entry ${path}`);
      return file;
    },
    json: (path: string) => decodeJson(Schema.Json, readFile(path), path),
    object: (path: string) =>
      decodeJson(Schema.JsonObject, readFile(path), path),
  };
};

const sectionSources = [
  "profile",
  "workspaceReservations",
  "bookedReservations",
  "payments",
  "latePaymentRecoveries",
  "discountApplications",
  "invoices",
  "invoiceDeliveries",
  "marketingConsent",
  "replacedMarketingConsents",
  "legalEvidenceEvents",
  "accessGrants",
  "issuedPins",
  "withdrawals",
  "passkeys",
  "connectedAssistants",
  "analyticsConsentDecisions",
  "invoiceDocuments",
  "correctiveDocument",
] as const satisfies readonly (keyof AccountDataExportSources)[];

describe("AccountDataExportService.download", () => {
  test("archives the manifest, exactly the section files, and the invoice PDFs, named by the Prague date", async () => {
    const file = await download();

    expect(file.fileName).toBe("deskohub-account-data-2026-09-02.zip");
    const archive = unzipJson(file.bytes);
    expect(archive.names).toEqual([
      accountDataExportManifestPath,
      ...accountDataExportSections.map(({ path }) => path),
      invoicePdfPath,
      correctiveDocumentPdfPath,
    ]);
    const manifest = archive.object(accountDataExportManifestPath);
    expect(manifest).toMatchObject({
      schemaVersion: accountDataExportSchemaVersion,
      generatedAt: now.toString(),
      sections: accountDataExportSections.map(({ path }) => ({
        path,
        description: expect.any(String),
      })),
      documents: [
        { path: invoicePdfPath, description: expect.any(String) },
        { path: correctiveDocumentPdfPath, description: expect.any(String) },
      ],
      assembledDuringRequest: true,
    });
    expect(Object.keys(manifest).sort()).toEqual([
      "assembledDuringRequest",
      "completenessNote",
      "documents",
      "generatedAt",
      "nonAtomicityNote",
      "schemaVersion",
      "sections",
    ]);
  });

  test("fills each section from its owner's projection", async () => {
    const archive = unzipJson((await download()).bytes);

    expect(archive.json("identity.json")).toEqual({
      accountId: exportAccountId,
      email: expect.any(String),
      emailVerified: true,
      displayName: null,
      localePreference: "cs-CZ",
      accountCreatedAt: "2026-01-05T09:00:00Z",
      accountUpdatedAt: "2026-01-05T09:00:00Z",
      deletionRequested: false,
    });
    expect(Object.keys(archive.object("dotypos-profile.json")).sort()).toEqual([
      "billing",
      "firstName",
      "lastName",
      "phone",
    ]);
    // Dotypos holds no product: it joins from the Workspace record, and a
    // desk booking without one has none.
    expect(archive.json("reservation-history.json")).toEqual([
      expect.objectContaining({
        dotyposReservationId: exportDotyposReservationId,
        product: { kind: "cowork", entryTier: "basic", coffee: false },
      }),
      expect.objectContaining({
        dotyposReservationId: deskDotyposReservationId,
        product: null,
      }),
    ]);
    expect(archive.json("workspace-reservations.json")).toEqual([
      expect.objectContaining({ id: exportReservationId }),
    ]);
    expect(archive.json("payments.json")).toEqual({
      payments: [
        expect.objectContaining({
          amount: { value: 45_050, exponent: 2, currency: "CZK" },
          refundedAmount: null,
        }),
      ],
      latePaymentRecoveries: [],
    });
    expect(archive.json("discount-applications.json")).toHaveLength(1);
    expect(Object.keys(archive.object("invoices.json")).sort()).toEqual([
      "customerEmailDeliveries",
      "invoices",
    ]);
    expect(archive.json("passkeys.json")).toEqual([
      {
        name: "Synthetic laptop key",
        provider: "iCloud Keychain",
        createdAt: "2026-07-01T08:00:00.000Z",
      },
    ]);
    expect(archive.json("connected-assistants.json")).toEqual([
      {
        clientId: "https://assistant.example/client.json",
        name: "Synthetic Assistant",
        host: "assistant.example",
        scopes: ["reservations:read"],
        administration: false,
        connectedAt: "2026-07-02T08:00:00.000Z",
        updatedAt: "2026-07-02T08:00:00.000Z",
      },
    ]);
    expect(archive.json("consents.json")).toEqual({
      marketingConsent: null,
      replacedMarketingConsents: [
        {
          documentHash: "synthetic-marketing-document",
          locale: "cs-CZ",
          grantedAt: "2026-06-01T08:00:00Z",
          withdrawnAt: "2026-06-02T08:00:00Z",
          grantSource: "account",
          replacedAt: "2026-06-03T08:00:00Z",
        },
      ],
      analyticsConsentDecisions: [
        {
          decision: "grant",
          documentHash: "synthetic-privacy-notice",
          locale: "cs-CZ",
          decidedAt: "2026-07-03T08:00:00Z",
          source: "banner",
        },
      ],
      legalEvidenceEvents: [
        expect.objectContaining({ earlyPerformanceConsent: true }),
      ],
    });
    expect(archive.json("access-grants.json")).toEqual({
      accessGrants: [
        expect.objectContaining({
          workspaceReservationId: exportReservationId,
        }),
      ],
      issuedPins: [
        {
          workspaceReservationId: exportReservationId,
          validFrom: "2026-08-09T06:00:00Z",
          validUntil: "2026-08-09T16:00:00Z",
          issuedAt: "2026-08-08T06:30:00Z",
          retiredAt: "2026-08-08T09:00:00Z",
          retirementReason: "booking_moved",
        },
      ],
    });
    expect(archive.json("withdrawals.json")).toEqual([
      {
        contractKind: "reservation",
        contractId: exportReservationId,
        contractLabel: "Office · 10. 8. 2026",
        submittedAt: "2026-08-02T09:00:00Z",
        paidAmount: { value: 45_050, exponent: 2, currency: "CZK" },
        refundAmount: { value: 45_050, exponent: 2, currency: "CZK" },
        status: "completed",
      },
    ]);
  });

  test("exports a null locale preference for an account that never chose one", async () => {
    const { localePreference: _, ...session } = await Effect.runPromise(
      sources.session
    );
    sources = { ...sources, session: Effect.succeed(session) };

    const archive = unzipJson((await download()).bytes);

    expect(archive.object("identity.json")).toMatchObject({
      localePreference: null,
    });
  });

  test("renders each invoice and credit note as a PDF", async () => {
    const archive = unzipJson((await download()).bytes);

    for (const path of [invoicePdfPath, correctiveDocumentPdfPath]) {
      expect(new TextDecoder().decode(archive.bytes(path).subarray(0, 5))).toBe(
        "%PDF-"
      );
    }
  });

  test("reads no credit note for an invoice that isn't cancelled", async () => {
    sources = {
      ...sources,
      invoiceDocuments: Effect.succeed([
        { ...exportInvoice, cancellation: null },
      ]),
    };

    const archive = unzipJson((await download()).bytes);

    expect(reads.map(({ source }) => source)).not.toContain(
      "correctiveDocument"
    );
    expect(archive.names).toContain(invoicePdfPath);
    expect(archive.names).not.toContain(correctiveDocumentPdfPath);
  });

  test("re-authorizes, then reads each owner for the linked customer under the production limits", async () => {
    await download();

    expect(reads).toEqual(expectedReads(productionLimits));
  });

  test("passes a provided policy's limits to every bounded read", async () => {
    await download(smallLimits);

    expect(reads).toEqual(expectedReads(smallLimits));
  });

  test("reads reservation-keyed sections with no ids when the customer has no Workspace reservation", async () => {
    sources = { ...sources, workspaceReservations: Effect.succeed([]) };

    await download(smallLimits);

    expect(reads).toEqual(expectedReads(smallLimits, []));
  });
});

describe("AccountDataExportService refusals", () => {
  for (const [name, refuse] of accountDataExportRefusals) {
    test(`refuses ${name} before reading any section`, async () => {
      sources = refuse(sources);

      expect(await failureOf()).toBeInstanceOf(
        AccountDataExportUnavailableError
      );
      expect(
        reads.filter(({ source }) =>
          sectionSources.some((section) => section === source)
        )
      ).toEqual([]);
    });
  }

  test("fails to load when the account authority can't be read", async () => {
    sources = {
      ...sources,
      resolve: Effect.fail(
        customerAccountUnavailable("authentication.session")
      ),
    };

    expect(await failureOf()).toEqual(
      new AccountDataExportLoadError({
        code: "account.authority",
        kind: "unreadable",
      })
    );
  });
});

describe("AccountDataExportService load failures", () => {
  const codes = {
    profile: "dotypos.profile",
    workspaceReservations: "reservations.workspace",
    bookedReservations: "reservations.dotypos",
    payments: "payments",
    latePaymentRecoveries: "late-payment-recoveries",
    discountApplications: "discount-applications",
    invoices: "invoices",
    invoiceDeliveries: "invoice-deliveries",
    marketingConsent: "marketing-consent",
    replacedMarketingConsents: "marketing-consent",
    legalEvidenceEvents: "legal-evidence",
    accessGrants: "access-grants",
    issuedPins: "access-grants",
    withdrawals: "withdrawals",
    passkeys: "passkeys",
    connectedAssistants: "connected-assistants",
    analyticsConsentDecisions: "analytics-consent",
    invoiceDocuments: "invoice-documents",
    correctiveDocument: "invoice-documents",
  } as const satisfies Record<(typeof sectionSources)[number], string>;

  const cause = new Error("synthetic owner read failure");
  const unreadableQuery = Effect.fail(unreadableExportQuery(cause));
  const failedRead = {
    profile: Effect.fail(unreadableExportProfile(cause)),
    workspaceReservations: unreadableQuery,
    bookedReservations: Effect.fail(
      new CustomerBookedReservationsUnreadableError({
        reason: "malformed-reservation",
      })
    ),
    payments: unreadableQuery,
    latePaymentRecoveries: unreadableQuery,
    discountApplications: unreadableQuery,
    invoices: unreadableQuery,
    invoiceDeliveries: unreadableQuery,
    marketingConsent: Effect.fail(new MarketingConsentUnavailable({ cause })),
    replacedMarketingConsents: Effect.fail(
      new MarketingConsentUnavailable({ cause })
    ),
    legalEvidenceEvents: unreadableQuery,
    accessGrants: Effect.fail(
      new ReservationAccessStorageError({
        operation: "load",
        message: cause.message,
      })
    ),
    issuedPins: Effect.fail(
      new ReservationAccessStorageError({
        operation: "load",
        message: cause.message,
      })
    ),
    withdrawals: unreadableQuery,
    passkeys: unreadableQuery,
    connectedAssistants: unreadableQuery,
    analyticsConsentDecisions: Effect.fail(
      new AnalyticsConsentUnavailable({ cause })
    ),
    invoiceDocuments: unreadableQuery,
    correctiveDocument: unreadableQuery,
  } satisfies Pick<AccountDataExportSources, (typeof sectionSources)[number]>;

  for (const source of sectionSources) {
    test(`fails the whole archive when ${source} can't be read, reading nothing after it`, async () => {
      sources = {
        ...sources,
        [source]: failedRead[source],
      };

      expect(await failureOf()).toEqual(
        new AccountDataExportLoadError({
          code: codes[source],
          kind: "unreadable",
        })
      );
      expect(reads.at(-1)?.source).toBe(source);
    });
  }

  for (const source of sectionSources.filter(
    (name) =>
      name !== "profile" &&
      name !== "marketingConsent" &&
      name !== "correctiveDocument"
  )) {
    test(`fails the whole archive when ${source} exceeds its limit`, async () => {
      sources = {
        ...sources,
        [source]: Effect.fail(new ReadLimitExceededError({ limit: 1 })),
      };

      expect(await failureOf()).toEqual(
        new AccountDataExportLoadError({
          code: codes[source],
          kind: "over-limit",
        })
      );
    });
  }

  test("fails the whole archive when a cancelled invoice has no credit note", async () => {
    sources = { ...sources, correctiveDocument: Effect.succeed(null) };

    expect(await failureOf()).toEqual(
      new AccountDataExportLoadError({
        code: "invoice-documents",
        kind: "unreadable",
      })
    );
  });

  test("stops rendering and fails the whole archive once the PDFs outgrow the archive budget", async () => {
    sources = {
      ...sources,
      invoiceDocuments: Effect.succeed([exportInvoice, exportInvoice]),
    };

    expect(await failureOf({ ...smallLimits, archiveBytes: 1 })).toEqual(
      new AccountDataExportLoadError({
        code: "invoice-documents",
        kind: "over-limit",
      })
    );
    expect(reads.map(({ source }) => source)).not.toContain(
      "correctiveDocument"
    );
  });

  test("fails the whole archive when its sections and PDFs together outgrow the archive budget", async () => {
    sources = {
      ...sources,
      profile: Effect.succeed({
        firstName: "A".repeat(1024 * 1024),
        lastName: null,
        phone: null,
        billing: null,
      }),
    };

    expect(await failureOf(smallLimits)).toEqual(
      new AccountDataExportLoadError({ code: "archive", kind: "over-limit" })
    );
  });

  test("fails rather than archive a section over the archive's size limit", async () => {
    sources = {
      ...sources,
      profile: Effect.succeed({
        firstName: "A".repeat(17 * 1024 * 1024),
        lastName: null,
        phone: null,
        billing: null,
      }),
    };

    expect(
      await failureOf({ ...productionLimits, archiveBytes: 64 * 1024 * 1024 })
    ).toEqual(
      new AccountDataExportLoadError({ code: "archive", kind: "unreadable" })
    );
  });
});

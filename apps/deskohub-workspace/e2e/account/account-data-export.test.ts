import { describe, expect, test } from "bun:test";
import {
  accountDataExportDocumentKinds,
  accountDataExportManifestPath,
  accountDataExportSchemaVersion,
  accountDataExportSections,
} from "@deskohub/workspace-domain/features/account/account-data-export-sections";
import { strToU8, zipSync } from "fflate";
import {
  type AccountDataExportDelivery,
  findAccountDataExportDeliveryProblem,
  findSignedOutAccountDataExportProblem,
  readAccountDataExportArchiveShape,
} from "./account-data-export";

const sectionPaths = accountDataExportSections.map(({ path }) => path);

const [invoiceKind, correctiveDocumentKind] = accountDataExportDocumentKinds;

/** A manifest `documents` entry for `name` in `kind`'s directory. */
const listedDocument = (
  kind: (typeof accountDataExportDocumentKinds)[number],
  name: string
) => ({
  description: kind.manifestDescription,
  path: `${kind.directory}${name}`,
});

const syntheticPdf = "%PDF-1.7\n%synthetic\n";

/** Several documents of every kind, as listed in a manifest. */
const severalDocuments = [
  listedDocument(invoiceKind, "E2E-2026-0001.pdf"),
  listedDocument(invoiceKind, "E2E-2026-0002.pdf"),
  listedDocument(correctiveDocumentKind, "E2E-CN-2026-0001.pdf"),
];

type ManifestDocument = { readonly path: string; readonly description: string };

const archive = (entries: Readonly<Record<string, string>>): Uint8Array =>
  zipSync(
    Object.fromEntries(
      Object.entries(entries).map(([name, text]) => [name, strToU8(text)])
    )
  );

const manifestOf = (documents: readonly ManifestDocument[] = []) => ({
  documents,
  schemaVersion: accountDataExportSchemaVersion,
});

/**
 * Every section, `manifest` as the manifest, and a synthetic PDF entry for
 * each listed document.
 */
const completeEntries = (
  manifest: unknown = manifestOf(),
  documents: readonly ManifestDocument[] = []
): Record<string, string> => ({
  ...Object.fromEntries(sectionPaths.map((path) => [path, "[]"])),
  ...Object.fromEntries(documents.map(({ path }) => [path, syntheticPdf])),
  [accountDataExportManifestPath]: JSON.stringify(manifest),
});

/** A complete archive whose manifest and PDF entries both list `documents`. */
const entriesWithDocuments = (
  documents: readonly ManifestDocument[]
): Record<string, string> => completeEntries(manifestOf(documents), documents);

const filename = "deskohub-account-data-2026-11-09.zip";

const delivered = (
  overrides: Partial<AccountDataExportDelivery> = {}
): AccountDataExportDelivery => ({
  controlState: "delivered",
  download: {
    archive: readAccountDataExportArchiveShape(archive(completeEntries())),
    filename,
  },
  headers: {
    cacheControl: "private, no-store",
    contentDisposition: `attachment; filename="${filename}"`,
    contentType: "application/zip",
    referrerPolicy: "no-referrer",
  },
  status: 200,
  ...overrides,
});

/** A delivery whose download holds an archive of `entries`. */
const downloaded = (
  entries: Readonly<Record<string, string>>
): AccountDataExportDelivery =>
  delivered({
    download: {
      archive: readAccountDataExportArchiveShape(archive(entries)),
      filename,
    },
  });

const withHeaders = (
  headers: Partial<AccountDataExportDelivery["headers"]>
): AccountDataExportDelivery => {
  const base = delivered();
  return delivered({ headers: { ...base.headers, ...headers } });
};

describe("readAccountDataExportArchiveShape", () => {
  test("reads entry names, PDF entries, and the manifest's version and documents", () => {
    expect(
      readAccountDataExportArchiveShape(
        archive(entriesWithDocuments(severalDocuments))
      )
    ).toEqual({
      documents: severalDocuments,
      entryNames: [
        ...sectionPaths,
        ...severalDocuments.map(({ path }) => path),
        accountDataExportManifestPath,
      ],
      kind: "readable",
      pdfEntryNames: severalDocuments.map(({ path }) => path),
      schemaVersion: accountDataExportSchemaVersion,
    });
  });

  test("reads PDF bytes that are not valid UTF-8", () => {
    const [document] = severalDocuments;
    if (!document) throw new Error("no synthetic document");
    const bytes = zipSync({
      [document.path]: new Uint8Array([
        ...strToU8("%PDF-1.7\n%"),
        0xe2,
        0xe3,
        0xcf,
        0xd3,
      ]),
    });
    const shape = readAccountDataExportArchiveShape(bytes);
    expect(shape.kind === "readable" && shape.pdfEntryNames).toEqual([
      document.path,
    ]);
  });

  test("reports no document list for a missing or malformed one", () => {
    for (const documents of [
      undefined,
      {},
      [{ path: "invoices/E2E-2026-0001.pdf" }],
      [{ description: 1, path: "invoices/E2E-2026-0001.pdf" }],
      [null],
    ]) {
      const shape = readAccountDataExportArchiveShape(
        archive(
          completeEntries({
            documents,
            schemaVersion: accountDataExportSchemaVersion,
          })
        )
      );
      expect(shape.kind === "readable" && shape.documents).toBeUndefined();
    }
  });

  test("reports no schema version for a missing, malformed, or non-numeric manifest", () => {
    const withoutManifest = Object.fromEntries(
      sectionPaths.map((path) => [path, "[]"])
    );
    for (const entries of [
      withoutManifest,
      { ...withoutManifest, [accountDataExportManifestPath]: "{" },
      completeEntries({
        ...manifestOf(),
        schemaVersion: String(accountDataExportSchemaVersion),
      }),
      completeEntries(null),
    ]) {
      const shape = readAccountDataExportArchiveShape(archive(entries));
      expect(shape.kind === "readable" && shape.schemaVersion).toBeUndefined();
    }
  });

  test("treats bytes that are not a ZIP as unreadable", () => {
    expect(readAccountDataExportArchiveShape(strToU8("<html>"))).toEqual({
      kind: "unreadable",
    });
  });
});

/** Archives whose documents break the manifest contract, by name. */
const documentProblemCases = (): [string, AccountDataExportDelivery][] => {
  const [invoice, secondInvoice, correctiveDocument] = severalDocuments;
  if (!(invoice && secondInvoice && correctiveDocument))
    throw new Error("missing synthetic documents");
  const misplaced = { ...invoice, path: "receipts/E2E-2026-0001.pdf" };
  const notPdfName = { ...invoice, path: "invoices/E2E-2026-0001.html" };
  const emptyNames = ["invoices/.pdf", "invoices/E2E/.pdf", "invoices//.pdf"];
  return [
    [
      "a PDF entry the manifest does not list",
      downloaded(completeEntries(manifestOf([invoice]), severalDocuments)),
    ],
    [
      "a listed document missing from the archive",
      downloaded(completeEntries(manifestOf(severalDocuments), [invoice])),
    ],
    [
      "a document outside the document directories",
      downloaded(entriesWithDocuments([misplaced])),
    ],
    [
      "a document without a .pdf name",
      downloaded(entriesWithDocuments([notPdfName])),
    ],
    ...emptyNames.map((path): [string, AccountDataExportDelivery] => [
      `a document with an empty file name (${path})`,
      downloaded(entriesWithDocuments([{ ...invoice, path }])),
    ]),
    [
      "a document whose bytes are not a PDF",
      downloaded({
        ...entriesWithDocuments(severalDocuments),
        [secondInvoice.path]: "<html>",
      }),
    ],
    [
      "a document described as another kind",
      downloaded(
        entriesWithDocuments([
          {
            ...correctiveDocument,
            description: invoiceKind.manifestDescription,
          },
        ])
      ),
    ],
    [
      "a document listed twice",
      downloaded(completeEntries(manifestOf([invoice, invoice]), [invoice])),
    ],
  ];
};

describe("findAccountDataExportDeliveryProblem", () => {
  test("accepts the contract without documents", () => {
    expect(findAccountDataExportDeliveryProblem(delivered())).toBeNull();
  });

  test("accepts a document named after a number that contains a slash", () => {
    expect(
      findAccountDataExportDeliveryProblem(
        downloaded(
          entriesWithDocuments([listedDocument(invoiceKind, "2026/0001.pdf")])
        )
      )
    ).toBeNull();
  });

  test("reports an old manifest's schema version before its missing documents", () => {
    expect(
      findAccountDataExportDeliveryProblem(
        downloaded(completeEntries({ schemaVersion: 4 }))
      )
    ).toBe("the export manifest does not carry the current schema version");
  });

  test("accepts the contract with several documents of every kind", () => {
    expect(
      findAccountDataExportDeliveryProblem(
        downloaded(entriesWithDocuments(severalDocuments))
      )
    ).toBeNull();
  });

  test.each([
    ["a failed status", delivered({ status: 500 })],
    ["another content type", withHeaders({ contentType: "application/json" })],
    ["an inline response", withHeaders({ contentDisposition: undefined })],
    [
      "an undated file name",
      withHeaders({
        contentDisposition: 'attachment; filename="account-data.zip"',
      }),
    ],
    ["a cacheable response", withHeaders({ cacheControl: "no-store" })],
    ["a kept referrer", withHeaders({ referrerPolicy: undefined })],
    [
      "an unreadable download",
      delivered({ download: { archive: { kind: "unreadable" }, filename } }),
    ],
    [
      "a missing section",
      downloaded(
        Object.fromEntries(Object.entries(completeEntries()).slice(1))
      ),
    ],
    [
      "an entry outside the sections",
      downloaded({ ...completeEntries(), "sessions.json": "[]" }),
    ],
    [
      "another schema version",
      downloaded(
        completeEntries({
          ...manifestOf(),
          schemaVersion: accountDataExportSchemaVersion + 1,
        })
      ),
    ],
    [
      "the previous schema version",
      downloaded(completeEntries({ ...manifestOf(), schemaVersion: 4 })),
    ],
    [
      "a manifest without a document list",
      downloaded(
        completeEntries({ schemaVersion: accountDataExportSchemaVersion })
      ),
    ],
    ...documentProblemCases(),
    ["no browser download", delivered({ download: undefined })],
    [
      "a download under another name",
      delivered({
        download: {
          archive: readAccountDataExportArchiveShape(
            archive(completeEntries())
          ),
          filename: "export.zip",
        },
      }),
    ],
    ["an error state", delivered({ controlState: "error" })],
    ["a vanished control", delivered({ controlState: undefined })],
  ])("rejects %s", (_name, delivery) => {
    expect(findAccountDataExportDeliveryProblem(delivery)).toBeString();
  });

  test("names missing sections but only counts unexpected entries", () => {
    const [first] = sectionPaths;
    const missing = downloaded(
      Object.fromEntries(
        Object.entries(completeEntries()).filter(([name]) => name !== first)
      )
    );
    expect(findAccountDataExportDeliveryProblem(missing)).toContain(
      String(first)
    );
    const extra = downloaded({
      ...completeEntries(),
      "synthetic-secret-name.json": "[]",
    });
    expect(findAccountDataExportDeliveryProblem(extra)).not.toContain(
      "synthetic-secret-name"
    );
  });

  test("only counts problem documents, never naming or quoting one", () => {
    const secret = "synthetic-secret";
    const listed = listedDocument(invoiceKind, `${secret}-name.pdf`);
    const described = { ...listed, description: `${secret} description` };
    const misplaced = { ...listed, path: `receipts/${secret}-name.pdf` };
    const misnamed = { ...listed, path: `invoices/${secret}-name.txt` };
    for (const delivery of [
      downloaded(completeEntries(manifestOf([listed]))),
      downloaded(completeEntries(manifestOf(), [listed])),
      downloaded({
        ...entriesWithDocuments([listed]),
        [listed.path]: "<html>",
      }),
      downloaded(completeEntries(manifestOf([listed, listed]), [listed])),
      downloaded(entriesWithDocuments([misplaced])),
      downloaded(entriesWithDocuments([misnamed])),
      downloaded(entriesWithDocuments([described])),
    ]) {
      const problem = findAccountDataExportDeliveryProblem(delivery);
      expect(problem).toBeString();
      expect(problem).not.toContain(secret);
    }
  });

  test("never echoes a control state outside the rendered set", () => {
    expect(
      findAccountDataExportDeliveryProblem(
        delivered({ controlState: "synthetic-page-text" })
      )
    ).not.toContain("synthetic-page-text");
  });
});

describe("findSignedOutAccountDataExportProblem", () => {
  const refusal = {
    bodyLength: 0,
    cacheControl: "private, no-store",
    status: 404,
  };

  test("accepts an empty private 404", () => {
    expect(findSignedOutAccountDataExportProblem(refusal)).toBeNull();
  });

  test.each([
    ["a served export", { ...refusal, status: 200 }],
    ["a redirect", { ...refusal, status: 307 }],
    ["a cacheable refusal", { ...refusal, cacheControl: undefined }],
    ["a refusal with a body", { ...refusal, bodyLength: 9 }],
  ])("rejects %s", (_name, observed) => {
    expect(findSignedOutAccountDataExportProblem(observed)).toBeString();
  });
});

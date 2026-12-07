import {
  accountDataExportDocumentKinds,
  accountDataExportManifestPath,
  accountDataExportSchemaVersion,
  accountDataExportSections,
} from "@deskohub/workspace-domain/features/account/account-data-export-sections";
import { strFromU8, unzipSync } from "fflate";

/**
 * What the lane learns from one account data export: the response the
 * legal-page control received and what the control did with it. It holds the
 * archive's entry names, which entries are PDF files, and the manifest's
 * schema version and document list, never a section's or document's contents,
 * so nothing the export reads about the synthetic account can reach a failure
 * message, annotation, or log.
 */
export type AccountDataExportDelivery = {
  readonly status: number;
  readonly headers: {
    readonly cacheControl: string | undefined;
    readonly contentDisposition: string | undefined;
    readonly contentType: string | undefined;
    readonly referrerPolicy: string | undefined;
  };
  /** The browser download the control started, if any. */
  readonly download: AccountDataExportDownload | undefined;
  /** The control's `data-state` once it stopped pending. */
  readonly controlState: string | undefined;
};

/**
 * The file the browser saved from the control: its suggested name and the
 * shape of the archive read from the saved file, which is what a customer
 * receives.
 */
export type AccountDataExportDownload = {
  readonly filename: string;
  readonly archive: AccountDataExportArchiveShape;
};

/** One entry of the manifest's `documents` list. */
type AccountDataExportManifestDocument = {
  readonly path: string;
  readonly description: string;
};

type ReadableAccountDataExportArchive = {
  readonly kind: "readable";
  readonly entryNames: readonly string[];
  /** The entries whose bytes open with the PDF signature. */
  readonly pdfEntryNames: readonly string[];
  /** The manifest's `schemaVersion` when it is a number. */
  readonly schemaVersion: number | undefined;
  /**
   * The manifest's `documents` list when it is an array of path and
   * description strings.
   */
  readonly documents: readonly AccountDataExportManifestDocument[] | undefined;
};

export type AccountDataExportArchiveShape =
  | ReadableAccountDataExportArchive
  | { readonly kind: "unreadable" };

/** What a signed-out request for the export received. */
export type AccountDataExportRefusal = {
  readonly status: number;
  readonly cacheControl: string | undefined;
  readonly bodyLength: number;
};

/**
 * The entries every archive carries: every section, then the manifest. The
 * only other permitted entries are the PDF documents the manifest lists.
 */
const expectedEntryNames: readonly string[] = [
  ...accountDataExportSections.map(({ path }) => path),
  accountDataExportManifestPath,
];

const pdfSignature = "%PDF-";
const pdfExtension = ".pdf";

const exportFilenamePattern = /^deskohub-account-data-\d{4}-\d{2}-\d{2}\.zip$/;
const attachmentFilenamePattern = /^attachment; filename="([^"]+)"$/;
const privateCacheControl = "private, no-store";

/** The control states the export block renders. */
const controlStates = new Set(["idle", "pending", "delivered", "error"]);

type ManifestFacts = Pick<
  ReadableAccountDataExportArchive,
  "documents" | "schemaVersion"
>;

const noManifestFacts: ManifestFacts = {
  documents: undefined,
  schemaVersion: undefined,
};

const isManifestDocument = (
  value: unknown
): value is AccountDataExportManifestDocument =>
  typeof value === "object" &&
  value !== null &&
  "path" in value &&
  typeof value.path === "string" &&
  "description" in value &&
  typeof value.description === "string";

const readManifestDocuments = (
  documents: unknown
): readonly AccountDataExportManifestDocument[] | undefined =>
  Array.isArray(documents) && documents.every(isManifestDocument)
    ? documents.map(({ description, path }) => ({ description, path }))
    : undefined;

const readManifestFacts = (manifest: Uint8Array): ManifestFacts => {
  let parsed: unknown;
  try {
    parsed = JSON.parse(strFromU8(manifest));
  } catch {
    return noManifestFacts;
  }
  if (typeof parsed !== "object" || parsed === null) return noManifestFacts;
  const schemaVersion =
    "schemaVersion" in parsed && typeof parsed.schemaVersion === "number"
      ? parsed.schemaVersion
      : undefined;
  const documents =
    "documents" in parsed ? readManifestDocuments(parsed.documents) : undefined;
  return { documents, schemaVersion };
};

const startsWithPdfSignature = (bytes: Uint8Array): boolean =>
  strFromU8(bytes.subarray(0, pdfSignature.length), true) === pdfSignature;

/**
 * Reads the entry names, the PDF entries, and the manifest's schema version
 * and document list of an export archive held in memory. Anything that is
 * not a ZIP is unreadable.
 */
export const readAccountDataExportArchiveShape = (
  bytes: Uint8Array
): AccountDataExportArchiveShape => {
  let entries: Record<string, Uint8Array>;
  try {
    entries = unzipSync(bytes);
  } catch {
    return { kind: "unreadable" };
  }
  const manifest = entries[accountDataExportManifestPath];
  return {
    entryNames: Object.keys(entries),
    kind: "readable",
    pdfEntryNames: Object.entries(entries)
      .filter(([, content]) => startsWithPdfSignature(content))
      .map(([name]) => name),
    ...(manifest ? readManifestFacts(manifest) : noManifestFacts),
  };
};

const documentKindOf = (path: string) =>
  accountDataExportDocumentKinds.find(({ directory }) =>
    path.startsWith(directory)
  );

/** A `<directory><name>.pdf` path with a non-empty name. */
const hasPdfFileName = (path: string, directory: string): boolean =>
  path.endsWith(pdfExtension) &&
  path.length > directory.length + pdfExtension.length;

/**
 * Why the manifest's document list and the archive's document entries
 * disagree, or `null`: every listed document is a uniquely named PDF in a
 * known document directory, described as its kind, and present in the
 * archive as PDF bytes. Problems carry counts, never a document's name.
 */
const findDocumentProblem = (
  archive: ReadableAccountDataExportArchive
): string | null => {
  const { documents } = archive;
  if (!documents) return "the export manifest has no well-formed document list";
  const paths = documents.map(({ path }) => path);
  const repeated = paths.length - new Set(paths).size;
  if (repeated > 0)
    return `the export manifest lists ${repeated} documents more than once`;
  const outsideDirectories = paths.filter(
    (path) => !documentKindOf(path)
  ).length;
  if (outsideDirectories > 0)
    return `the export manifest lists ${outsideDirectories} documents outside the document directories`;
  const misnamed = paths.filter((path) => {
    const kind = documentKindOf(path);
    return kind !== undefined && !hasPdfFileName(path, kind.directory);
  }).length;
  if (misnamed > 0)
    return `the export manifest lists ${misnamed} documents without a PDF file name`;
  const misdescribed = documents.filter(
    ({ description, path }) =>
      documentKindOf(path)?.manifestDescription !== description
  ).length;
  if (misdescribed > 0)
    return `the export manifest describes ${misdescribed} documents unlike their kind`;
  const absent = paths.filter(
    (path) => !archive.entryNames.includes(path)
  ).length;
  if (absent > 0)
    return `the export archive lacks ${absent} documents its manifest lists`;
  const notPdf = paths.filter(
    (path) => !archive.pdfEntryNames.includes(path)
  ).length;
  if (notPdf > 0)
    return `the export archive holds ${notPdf} listed documents that are not PDF files`;
  return null;
};

/**
 * Why a delivered export breaks its contract, as a code-owned sentence, or
 * `null` when it holds: a private, dated ZIP attachment that the browser
 * downloaded under its attachment name, whose entries are exactly the export
 * sections, the manifest, and the PDF documents the manifest lists, with a
 * manifest at the current schema version, and that left the control
 * delivered.
 */
export const findAccountDataExportDeliveryProblem = (
  delivery: AccountDataExportDelivery
): string | null => {
  const { download, headers } = delivery;
  if (delivery.status !== 200)
    return `the export responded with status ${delivery.status}`;
  if (headers.contentType !== "application/zip")
    return "the export was not served as application/zip";
  const filename = attachmentFilenamePattern.exec(
    headers.contentDisposition ?? ""
  )?.[1];
  if (!filename || !exportFilenamePattern.test(filename))
    return "the export was not a dated account data ZIP attachment";
  if (headers.cacheControl !== privateCacheControl)
    return "the export response was not private and uncached";
  if (headers.referrerPolicy !== "no-referrer")
    return "the export response did not suppress the referrer";
  if (!download) return "the control started no browser download of the export";
  const { archive } = download;
  if (archive.kind === "unreadable")
    return "the downloaded export was not a readable ZIP archive";
  const missing = expectedEntryNames.filter(
    (name) => !archive.entryNames.includes(name)
  );
  if (missing.length > 0)
    return `the export archive lacks ${missing.join(", ")}`;
  if (archive.schemaVersion !== accountDataExportSchemaVersion)
    return "the export manifest does not carry the current schema version";
  const documentProblem = findDocumentProblem(archive);
  if (documentProblem) return documentProblem;
  const documentPaths = (archive.documents ?? []).map(({ path }) => path);
  const unexpected = archive.entryNames.filter(
    (name) =>
      !expectedEntryNames.includes(name) && !documentPaths.includes(name)
  ).length;
  if (unexpected > 0)
    return `the export archive has ${unexpected} entries outside the export sections and listed documents`;
  if (download.filename !== filename)
    return "the control did not save the export under its attachment name";
  if (delivery.controlState !== "delivered") {
    const state =
      delivery.controlState !== undefined &&
      controlStates.has(delivery.controlState)
        ? delivery.controlState
        : "unknown";
    return `the export control settled as ${state}, not delivered`;
  }
  return null;
};

/**
 * Why a signed-out export request was not refused privately, or `null`: an
 * empty, private, uncached 404 that does not reveal the export exists.
 */
export const findSignedOutAccountDataExportProblem = (
  refusal: AccountDataExportRefusal
): string | null => {
  if (refusal.status !== 404)
    return `the signed-out export responded with status ${refusal.status}`;
  if (refusal.cacheControl !== privateCacheControl)
    return "the signed-out refusal was not private and uncached";
  if (refusal.bodyLength !== 0) return "the signed-out refusal carried a body";
  return null;
};

import { zipSync } from "fflate";

/**
 * The hard ceiling on how many files one archive may carry. It fits the
 * account data export's manifest, sections, and up to 500 invoice and 500
 * credit note PDFs; the bound exists so a caller cannot turn unbounded input
 * into unbounded output.
 */
export const zipArchiveMaxEntries = 1024;

/**
 * The hard ceiling on the uncompressed total payload size in bytes. When the
 * caller exceeds it, assembly fails instead of silently truncating content.
 */
const zipArchiveMaxTotalBytes = 64 * 1024 * 1024;

/**
 * The hard ceiling on one entry's uncompressed content size in bytes.
 */
const zipArchiveMaxEntryBytes = 16 * 1024 * 1024;

/**
 * One file inside the assembled archive: UTF-8 text, or bytes such as a PDF.
 * The path is the exact archive entry name: it must not start with a slash,
 * contain `..`, or be blank, so an entry can never escape or shadow another
 * entry.
 */
export type ZipArchiveEntry = {
  readonly path: string;
  readonly content: string | Uint8Array;
};

/** The entry's content as the bytes the archive stores. */
const entryBytes = ({ content }: ZipArchiveEntry): Uint8Array =>
  content instanceof Uint8Array ? content : Buffer.from(content, "utf8");

/**
 * A path that is safe to use verbatim as an archive entry name: nonblank,
 * no leading slash, no `..` segment, no backslash, no control characters.
 */
export const isSafeZipEntryPath = (path: string): boolean =>
  path.length > 0 &&
  path.length <= 255 &&
  !path.startsWith("/") &&
  !path.includes("\\") &&
  !path.split("/").includes("..") &&
  ![...path].some((character) => {
    const code = character.charCodeAt(0);
    return code < 0x20 || code === 0x7f;
  });

/**
 * The collected reasons an archive could not be assembled. Assembly is
 * fail-closed: the caller receives this error instead of a truncated or
 * partial archive, and nothing is written anywhere.
 */
export class ZipArchiveAssemblyError extends Error {
  constructor(reasons: readonly string[]) {
    super(`zip archive assembly failed closed: ${reasons.join("; ")}`);
    this.name = "ZipArchiveAssemblyError";
  }
}

/**
 * Assembles text and binary entries into an in-memory ZIP archive. Every limit is
 * enforced before any byte leaves the function: an unsafe path, a duplicate
 * entry, an oversized entry, or an oversized total fails the whole assembly
 * with a {@link ZipArchiveAssemblyError}. The result exists only in the
 * caller's memory; this module never writes to disk or a store.
 */
export const buildZipArchive = (
  entries: readonly ZipArchiveEntry[],
  limits: {
    readonly maxEntries?: number;
    readonly maxTotalBytes?: number;
    readonly maxEntryBytes?: number;
  } = {}
): Uint8Array => {
  const maxEntries = limits.maxEntries ?? zipArchiveMaxEntries;
  const maxTotalBytes = limits.maxTotalBytes ?? zipArchiveMaxTotalBytes;
  const maxEntryBytes = limits.maxEntryBytes ?? zipArchiveMaxEntryBytes;

  const reasons: string[] = [];
  if (entries.length > maxEntries) {
    reasons.push(`entry count ${entries.length} exceeds ${maxEntries}`);
  }
  const seen = new Set<string>();
  const files: Record<string, Uint8Array> = {};
  let totalBytes = 0;
  for (const entry of entries) {
    if (!isSafeZipEntryPath(entry.path)) {
      reasons.push(`unsafe entry path rejected`);
      continue;
    }
    if (seen.has(entry.path)) {
      reasons.push(`duplicate entry path`);
      continue;
    }
    seen.add(entry.path);
    const bytes = entryBytes(entry);
    if (bytes.byteLength > maxEntryBytes) {
      reasons.push(`entry exceeds per-entry limit`);
      continue;
    }
    totalBytes += bytes.byteLength;
    files[entry.path] = bytes;
  }
  if (totalBytes > maxTotalBytes) {
    reasons.push(`total content ${totalBytes} bytes exceeds ${maxTotalBytes}`);
  }
  if (reasons.length > 0) throw new ZipArchiveAssemblyError(reasons);

  try {
    return zipSync(files, { level: 6 });
  } catch (cause) {
    throw new ZipArchiveAssemblyError([
      `zip encoder rejected the archive: ${cause instanceof Error ? cause.name : "unknown"}`,
    ]);
  }
};

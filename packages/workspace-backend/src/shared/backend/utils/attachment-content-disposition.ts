/**
 * The `Content-Disposition` of a file download named `filename`. Every
 * character outside ASCII letters, digits, `_`, `.`, and `-` becomes `_`, so
 * the name stays inside its quotes.
 */
export const attachmentContentDisposition = (
  /** An ASCII file name such as `WS-FV-2026-000042.pdf`. */
  filename: string
) => `attachment; filename="${filename.replaceAll(/[^\w.-]/g, "_")}"`;

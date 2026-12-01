import { Data, Effect } from "effect";
import type { CorrectiveDocument } from "../corrective-document-schema";

/**
 * The PDF renderer initializes its fonts when it loads, so it loads with the
 * first render, never at import, and a host bundle without its font files
 * still starts.
 */
const loadCorrectiveDocumentPdfDocument = Effect.promise(
  () => import("./corrective-document-pdf-document")
);

export class CorrectiveDocumentPdfRenderingError extends Data.TaggedError(
  "CorrectiveDocumentPdfRenderingError"
)<{
  readonly message: string;
}> {}

/** A corrective document's PDF as a file to download, named by its number. */
export interface CorrectiveDocumentPdfFile {
  readonly bytes: Uint8Array;
  /** `<document number>.pdf`; the number is ASCII letters, digits and hyphens. */
  readonly fileName: string;
}

/**
 * Renders the corrective document's PDF on demand from its stored document
 * alone; like the invoice PDF, it is never persisted.
 */
export const renderCorrectiveDocumentPdfFile = (
  document: CorrectiveDocument
): Effect.Effect<
  CorrectiveDocumentPdfFile,
  CorrectiveDocumentPdfRenderingError
> =>
  Effect.flatMap(
    loadCorrectiveDocumentPdfDocument,
    ({ renderCorrectiveDocumentPdfDocument }) =>
      renderCorrectiveDocumentPdfDocument(document)
  );

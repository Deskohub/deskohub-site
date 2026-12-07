import { normalizeCustomerAvatar } from "@deskohub/workspace-backend/features/account/backend/customer-avatar-normalization";
import { renderAccountingDocumentPdfProbe } from "@deskohub/workspace-backend/features/accounting/backend/accounting-document-pdf-probe";
import { Effect } from "effect";

/**
 * Proves the built image carries what its lazily loaded features need: the
 * sharp native addon for avatar uploads and the font files for accounting
 * PDFs. Run by `test-image.sh`; it never ships in a deployed image.
 */

// A synthetic 2x2 RGB PNG.
const syntheticPng = Uint8Array.from(
  Buffer.from(
    "iVBORw0KGgoAAAANSUhEUgAAAAIAAAACCAIAAAD91JpzAAAAEklEQVR4nGM4IScnd0KOAUIBAB3SBBHfPB1bAAAAAElFTkSuQmCC",
    "base64"
  )
);

const ascii = (bytes: Uint8Array, start: number, end: number) =>
  Buffer.from(bytes.subarray(start, end)).toString("latin1");

const avatar = await Effect.runPromise(normalizeCustomerAvatar(syntheticPng));
if (ascii(avatar, 0, 4) !== "RIFF" || ascii(avatar, 8, 12) !== "WEBP") {
  throw new Error("Avatar normalization did not produce WebP bytes.");
}

const pdf = await Effect.runPromise(renderAccountingDocumentPdfProbe());
if (
  ascii(pdf, 0, 5) !== "%PDF-" ||
  !ascii(pdf, pdf.length - 8, pdf.length).includes("%%EOF")
) {
  throw new Error("Accounting PDF rendering did not produce PDF bytes.");
}

console.log(
  `Container smoke passed: ${avatar.length} avatar bytes, ${pdf.length} PDF bytes.`
);

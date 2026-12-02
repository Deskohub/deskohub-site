import { Document, Page, Text } from "@react-pdf/renderer";
import { Data, Effect } from "effect";
import {
  accountingDocumentPdfStyles,
  renderAccountingDocumentPdf,
} from "./accounting-document-pdf";

export class AccountingDocumentPdfProbeError extends Data.TaggedError(
  "AccountingDocumentPdfProbeError"
) {}

/**
 * Renders a one-line synthetic page in the accounting documents' font, so a
 * host image can prove the PDF renderer and its font files load there.
 */
export const renderAccountingDocumentPdfProbe = () =>
  renderAccountingDocumentPdf(
    <Document>
      <Page size="A4" style={accountingDocumentPdfStyles.page}>
        <Text>Žluťoučký kůň 0123456789</Text>
      </Page>
    </Document>,
    () => new AccountingDocumentPdfProbeError()
  );

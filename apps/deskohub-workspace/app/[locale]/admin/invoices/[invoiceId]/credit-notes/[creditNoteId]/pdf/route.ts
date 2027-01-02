import { loadInvoiceAdministrationPartialCreditPdf } from "@/features/accounting/admin/page-data.server";

export async function GET(
  _request: Request,
  {
    params,
  }: {
    readonly params: Promise<{
      readonly locale: string;
      readonly invoiceId: string;
      readonly creditNoteId: string;
    }>;
  }
) {
  const { locale, invoiceId, creditNoteId } = await params;
  const pdf = await loadInvoiceAdministrationPartialCreditPdf(
    locale,
    invoiceId,
    creditNoteId
  );
  return new Response(Uint8Array.from(pdf.bytes), {
    headers: {
      "Content-Disposition": `inline; filename="${pdf.fileName}"`,
      "Content-Type": "application/pdf",
      "Cache-Control": "private, no-store",
    },
  });
}

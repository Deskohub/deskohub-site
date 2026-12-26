import Check from "lucide-react-native/icons/check";
import Download from "lucide-react-native/icons/download";
import Receipt from "lucide-react-native/icons/receipt";
import { StyleSheet, View } from "react-native";
import type { AppLocale } from "../../i18n/app-locale";
import { m } from "../../i18n/messages";
import { Badge } from "../../ui/badge";
import { Button, ButtonRow } from "../../ui/controls";
import { Icon } from "../../ui/icon";
import { ListRow } from "../../ui/list";
import { listRowAccessibleLabel } from "../../ui/list-row-presentation";
import { LoadingIndicator } from "../../ui/loading-indicator";
import { Text } from "../../ui/text";
import { color, space } from "../../ui/tokens";
import {
  downloadableCreditNoteNumber,
  downloadablePartialCredits,
  formatInvoiceTotal,
  InvoiceDownload,
  type InvoiceRow,
  invoiceDownloadKey,
  invoiceRowText,
} from "./invoice-list-model";

/**
 * One invoice of the list: what it was for, when and the total, marked
 * cancelled once a credit note negates it, or partially credited when partial
 * credit notes reduce it. Tapping it downloads its PDF. A row with any
 * downloadable credit note offers separate download buttons for the invoice
 * and each credit note.
 */
export function InvoiceListRow({
  row,
  locale,
  downloading,
  held,
  amountColumn = false,
  onDownload,
}: {
  readonly row: InvoiceRow;
  readonly locale: AppLocale;
  /** Which of this row's documents is downloading, if any (keyed by `invoiceDownloadKey`). */
  readonly downloading: string | undefined;
  /** Some download runs, so no row starts another. */
  readonly held: boolean;
  readonly amountColumn?: boolean;
  readonly onDownload: (download: InvoiceDownload) => void;
}) {
  const text = invoiceRowText(row, locale);
  const partialCredits = downloadablePartialCredits(row);
  const hasPartialCredits =
    row.cancellation === undefined && row.partialCredits.length > 0;
  let status: string | undefined;
  if (row.cancellation !== undefined) {
    status = m.invoices_status_credited({}, { locale });
  } else if (hasPartialCredits) {
    status = m.invoices_status_partially_credited({}, { locale });
  }
  const badgeTone = row.cancellation !== undefined ? "positive" : "neutral";
  const badge =
    status === undefined || amountColumn ? undefined : (
      <Badge
        tone={badgeTone}
        icon={row.cancellation !== undefined ? Check : undefined}
        label={status}
      />
    );
  const remainingLine =
    hasPartialCredits && row.remainingTotal !== undefined
      ? m.invoices_row_remaining(
          { amount: formatInvoiceTotal(row.remainingTotal, locale) },
          { locale }
        )
      : undefined;
  const amountAndNumber =
    row._tag === "Described"
      ? m.invoices_row_amount_number(
          { amount: text.amount, number: row.invoiceNumber },
          { locale }
        )
      : text.amount;
  const invoiceNumber =
    row._tag === "Described"
      ? m.invoices_row_number({ number: row.invoiceNumber }, { locale })
      : undefined;
  const description = amountColumn
    ? [text.when, invoiceNumber, remainingLine]
        .filter((line) => line !== undefined)
        .join("\n")
    : [text.when, amountAndNumber, remainingLine]
        .filter((line) => line !== undefined)
        .join("\n");
  const amounts = amountColumn && (
    <View style={styles.amounts}>
      <Text variant="bodyStrong" style={styles.amountText}>
        {text.amount}
      </Text>
    </View>
  );
  const credited =
    status === undefined ? undefined : (
      <Badge
        tone={badgeTone}
        icon={row.cancellation !== undefined ? Check : undefined}
        label={status}
      />
    );
  const invoice = InvoiceDownload.Invoice({
    id: row.id,
    invoiceNumber: row.invoiceNumber,
  });
  const invoiceDownloadingLabel = m.invoices_downloading(
    { number: row.invoiceNumber },
    { locale }
  );
  const creditNoteNumber = downloadableCreditNoteNumber(row);

  if (creditNoteNumber !== undefined || partialCredits.length > 0) {
    const creditNoteDownloadingLabel =
      creditNoteNumber === undefined
        ? undefined
        : m.invoices_credit_note_downloading(
            { number: creditNoteNumber },
            { locale }
          );
    return (
      <ListRow
        icon={Receipt}
        label={text.title}
        badge={badge}
        description={description}
        trailing={
          amountColumn ? (
            <View style={styles.withoutDownload}>
              <View style={styles.amountStatus}>
                {amounts}
                {credited}
              </View>
            </View>
          ) : undefined
        }
        below={
          <View style={styles.downloads}>
            <ButtonRow>
              {[
                <Button
                  key="invoice"
                  variant="secondary"
                  size="small"
                  icon={Download}
                  label={m.invoices_download_invoice_button({}, { locale })}
                  accessibilityLabel={
                    downloading === "Invoice"
                      ? invoiceDownloadingLabel
                      : m.invoices_download_label(
                          { number: row.invoiceNumber },
                          { locale }
                        )
                  }
                  busy={downloading === "Invoice"}
                  disabled={held && downloading !== "Invoice"}
                  onPress={() => onDownload(invoice)}
                />,
                ...partialCredits.map((credit) => {
                  const download = InvoiceDownload.PartialCreditNote({
                    id: row.id,
                    creditNoteId: credit.id,
                    correctiveDocumentNumber: credit.documentNumber,
                  });
                  const key = invoiceDownloadKey(download);
                  const amountLabel = formatInvoiceTotal(
                    {
                      amount: `-${credit.creditedAmount.amount}`,
                      currency: credit.creditedAmount.currency,
                    },
                    locale
                  );
                  return (
                    <Button
                      key={credit.id}
                      variant="secondary"
                      size="small"
                      icon={Download}
                      label={m.invoices_download_partial_credit_button(
                        { amount: amountLabel },
                        { locale }
                      )}
                      accessibilityLabel={
                        downloading === key
                          ? m.invoices_credit_note_downloading(
                              { number: credit.documentNumber },
                              { locale }
                            )
                          : m.invoices_credit_note_download_label(
                              { number: credit.documentNumber },
                              { locale }
                            )
                      }
                      busy={downloading === key}
                      disabled={held && downloading !== key}
                      onPress={() => onDownload(download)}
                    />
                  );
                }),
                ...(creditNoteNumber !== undefined &&
                creditNoteDownloadingLabel !== undefined
                  ? [
                      <Button
                        key="credit-note"
                        variant="secondary"
                        size="small"
                        icon={Download}
                        label={m.invoices_download_credit_note_button(
                          {},
                          { locale }
                        )}
                        accessibilityLabel={
                          downloading === "CreditNote"
                            ? creditNoteDownloadingLabel
                            : m.invoices_credit_note_download_label(
                                { number: creditNoteNumber },
                                { locale }
                              )
                        }
                        busy={downloading === "CreditNote"}
                        disabled={held && downloading !== "CreditNote"}
                        onPress={() =>
                          onDownload(
                            InvoiceDownload.CreditNote({
                              id: row.id,
                              correctiveDocumentNumber: creditNoteNumber,
                            })
                          )
                        }
                      />,
                    ]
                  : []),
              ]}
            </ButtonRow>
          </View>
        }
      />
    );
  }

  const downloadIcon =
    downloading === "Invoice" ? (
      <LoadingIndicator
        size="inline"
        tone="navy"
        label={invoiceDownloadingLabel}
      />
    ) : (
      <Icon
        icon={Download}
        size={20}
        color={amountColumn ? color.action : color.ink2}
      />
    );

  return (
    <ListRow
      kind="action"
      icon={Receipt}
      label={text.title}
      badge={badge}
      description={description}
      // While it downloads, the row says so in place of its action.
      accessibilityLabel={listRowAccessibleLabel({
        label:
          downloading === "Invoice"
            ? invoiceDownloadingLabel
            : m.invoices_download_label(
                { number: row.invoiceNumber },
                { locale }
              ),
        description: [text.title, status, text.when, amountAndNumber]
          .filter((part) => part !== undefined)
          .join(", "),
      })}
      trailing={
        amountColumn ? (
          <View style={styles.trailing}>
            <View style={styles.amountStatus}>
              {amounts}
              {credited}
            </View>
            <View style={styles.downloadIcon}>{downloadIcon}</View>
          </View>
        ) : (
          downloadIcon
        )
      }
      disabled={held}
      onPress={() => onDownload(invoice)}
    />
  );
}

const downloadIconWidth = 20;

const styles = StyleSheet.create({
  downloads: { marginTop: space.md },
  trailing: { alignItems: "center", flexDirection: "row", gap: space.md },
  amounts: { flexShrink: 1, minWidth: 0 },
  amountStatus: { alignItems: "flex-end", gap: space.xxs },
  amountText: { textAlign: "right" },
  downloadIcon: { alignItems: "center", width: downloadIconWidth },
  withoutDownload: { paddingEnd: downloadIconWidth + space.md },
});

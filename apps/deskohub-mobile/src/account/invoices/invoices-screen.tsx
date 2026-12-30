import { useAtomRefresh, useAtomSet, useAtomValue } from "@effect/atom-react";
import { Match } from "effect";
import { AsyncResult } from "effect/reactivity";
import ExternalLink from "lucide-react-native/icons/external-link";
import Receipt from "lucide-react-native/icons/receipt";
import { Fragment, type ReactElement, useState } from "react";
import { AsyncView } from "../../customer-api/async-view";
import { sharedViewErrorMessage } from "../../customer-api/customer-view-error-message";
import { DownloadShareFailure } from "../../customer-api/share-downloaded-file";
import type { AppLocale } from "../../i18n/app-locale";
import { useAppLocale } from "../../i18n/locale-context";
import { m } from "../../i18n/messages";
import { openWorkspacePage } from "../../routing/open-workspace-page";
import { Card } from "../../ui/card";
import { Button } from "../../ui/controls";
import { EmptyState } from "../../ui/empty-state";
import { ListGroup, SectionHeader } from "../../ui/list";
import { Notice } from "../../ui/notice";
import type { WithRequiredChildren } from "../../ui/required-children";
import { ScrollScreen } from "../../ui/scroll-screen";
import { SkeletonGroup } from "../../ui/skeleton";
import { useToast } from "../../ui/toast";
import { useViewport, wideGutter } from "../../ui/viewport";
import {
  type InvoiceDownload,
  type InvoiceRow,
  invoiceDownloadKey,
} from "./invoice-list-model";
import { InvoiceListRow } from "./invoice-list-row";
import {
  invoiceDownloadAtom,
  invoiceDownloadState,
  invoiceListAtom,
} from "./invoices-state";

const InvoiceContent: WithRequiredChildren<
  typeof Fragment,
  [exportAction: ReactElement, rows: ReactElement]
> = Fragment;
const ExportCard: WithRequiredChildren<
  typeof Card,
  [heading: ReactElement, action: ReactElement]
> = Card;

/**
 * Invoices (board 38): the account's issued invoices, newest first, one row
 * each with what it was for, when and the total; tapping a row downloads
 * its PDF and hands it to the share sheet (a download on the web). A
 * cancelled invoice's row also downloads its credit note.
 */
export function InvoicesScreen() {
  const locale = useAppLocale();
  const list = useAtomValue(invoiceListAtom(locale));
  const refresh = useAtomRefresh(invoiceListAtom(locale));
  return (
    <ScrollScreen
      // The first load shows the skeleton alone.
      refreshing={list.waiting && !AsyncResult.isInitial(list)}
      onRefresh={refresh}
    >
      <AsyncView
        result={list}
        onRetry={refresh}
        loading={
          <SkeletonGroup rows={3} label={m.account_loading({}, { locale })} />
        }
      >
        {(loaded) =>
          loaded.kind === "empty" ? (
            <Card padding="none">
              <EmptyState
                icon={Receipt}
                title={m.invoices_empty({}, { locale })}
              />
            </Card>
          ) : (
            <InvoiceContent>
              <InvoiceExportHandoff />
              <InvoiceRows rows={loaded.rows} />
            </InvoiceContent>
          )
        }
      </AsyncView>
    </ScrollScreen>
  );
}

/** CSV export is served by the signed-in website and remains an explicit customer action. */
function InvoiceExportHandoff() {
  const locale = useAppLocale();
  const toast = useToast();
  const [opening, setOpening] = useState(false);
  return (
    <ExportCard>
      <SectionHeader first title={m.account_section_invoices({}, { locale })} />
      <Button
        label={m.invoices_export_website({}, { locale })}
        icon={ExternalLink}
        iconPlacement="end"
        busy={opening}
        onPress={() => {
          setOpening(true);
          void openWorkspacePage("/account/billing", locale)
            .catch(() =>
              toast.show({
                message: m.passes_renewal_open_failed({}, { locale }),
                tone: "neutral",
              })
            )
            .finally(() => setOpening(false));
        }}
      />
    </ExportCard>
  );
}

/**
 * The rows and the download they share: one at a time, every row held
 * while one downloads, the last one's progress and failure above the list.
 */
function InvoiceRows({ rows }: { readonly rows: ReadonlyArray<InvoiceRow> }) {
  const locale = useAppLocale();
  const { availableWidth, fontScale, isWide } = useViewport();
  const amountColumn =
    isWide && availableWidth - 2 * wideGutter >= 480 && fontScale < 1.3;
  const download = useAtomSet(invoiceDownloadAtom);
  const state = invoiceDownloadState(useAtomValue(invoiceDownloadAtom));
  const [attempted, setAttempted] = useState<InvoiceDownload | undefined>();
  const downloading = state.kind === "downloading";
  return (
    <>
      {/* Kept mounted so assistive tech announces each change. */}
      <Notice
        tone="error"
        message={
          state.kind === "failed"
            ? downloadFailureMessage(state.failure, locale)
            : undefined
        }
      />
      <ListGroup>
        {rows.map((row) => (
          <InvoiceListRow
            key={row.id}
            row={row}
            locale={locale}
            downloading={
              downloading && attempted?.id === row.id
                ? invoiceDownloadKey(attempted)
                : undefined
            }
            held={downloading}
            amountColumn={amountColumn}
            onDownload={(document) => {
              setAttempted(document);
              download(document);
            }}
          />
        ))}
      </ListGroup>
    </>
  );
}

const downloadFailureMessage = (
  failure: DownloadShareFailure,
  locale: AppLocale
) =>
  DownloadShareFailure.$match(failure, {
    Share: () => m.reservations_invoice_share_failed({}, { locale }),
    Download: ({ error }) =>
      Match.value(error).pipe(
        Match.tag("NotFound", () =>
          m.invoices_download_not_found({}, { locale })
        ),
        Match.orElse(
          (other) =>
            sharedViewErrorMessage(other, locale) ??
            m.account_error_unexpected({}, { locale })
        )
      ),
  });

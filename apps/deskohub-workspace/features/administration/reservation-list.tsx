import { Suspense } from "react";
import type { Locale } from "@/features/i18n";
import { getRequestLocale } from "@/features/i18n/server/request-locale";
import { loadReservationPassLinks } from "@/features/passes/admin/pass-page-data.server";
import type { ReservationPassLink } from "@/features/passes/admin/pass-reads";
import type { WorkspaceReservationId } from "@/features/reservation/persistence-contracts";
import { AdministrationLink as Link } from "./admin-link";
import { Pagination } from "./components";
import { ReservationsAdministrationFilterForm } from "./filter-forms";
import { m } from "./i18n";
import {
  AdministrationCollectionLoading,
  AdministrationCountLoading,
  AdministrationFiltersLoading,
} from "./loading";
import { AdministrationAlert } from "./notice";
import {
  type AdministrationSearchParams,
  loadAdministrationReservationAttention,
  loadAdministrationReservationsPage,
} from "./page-data.server";
import { AdministrationPage } from "./page-frame";
import {
  ReservationAttention,
  type ReservationAttentionCounts,
} from "./reservation-attention";
import {
  getAdministrationReservationDateShortcuts,
  getAdministrationReservationListDefaultDateRange,
} from "./reservation-date-range";
import { reservationListQuery } from "./reservation-list-query";
import { ReservationLookup } from "./reservation-lookup";
import { ReservationTable } from "./reservation-table";
import {
  AdministrationTableCount,
  AdministrationTableToolbar,
} from "./table-toolbar";

type ReservationsPage = ReturnType<typeof loadAdministrationReservationsPage>;
type ReservationsData = {
  readonly input: Awaited<ReservationsPage["input"]>;
  readonly result: Awaited<ReservationsPage["result"]>;
};

/**
 * The reservation list screen. It awaits only the route locale, which
 * prerendering knows, and streams the count, filters and table separately.
 */
export async function AdministrationReservationList({
  searchParams,
}: {
  readonly searchParams: AdministrationSearchParams;
}) {
  const { input, result } = loadAdministrationReservationsPage(searchParams);
  const attention = loadAdministrationReservationAttention();
  const locale = await getRequestLocale();

  return (
    <AdministrationPage>
      <h1 className="sr-only">
        {m.administrationReservationListTitle({}, { locale })}
      </h1>
      <Suspense fallback={null}>
        <ReservationListAttention counts={attention} input={input} />
      </Suspense>
      <AdministrationTableToolbar
        count={
          <Suspense
            fallback={
              <AdministrationCountLoading
                label={m.administrationReservationListCountLoading(
                  {},
                  { locale }
                )}
              />
            }
          >
            <ReservationCount locale={locale} result={result} />
          </Suspense>
        }
        filters={
          <Suspense fallback={<AdministrationFiltersLoading fields={4} />}>
            <ReservationFiltersContent input={input} />
          </Suspense>
        }
        exportHref={input.then(reservationListQuery.exportHref)}
        label={m.administrationReservationListToolbarLabel({}, { locale })}
        search={
          <Suspense fallback={null}>
            <ReservationSearchContent input={input} />
          </Suspense>
        }
      />
      <Suspense
        fallback={
          <AdministrationCollectionLoading
            label={m.administrationReservationListLoading({}, { locale })}
            columns={6}
          />
        }
      >
        <ReservationResultsContent
          input={input}
          locale={locale}
          result={result}
        />
      </Suspense>
    </AdministrationPage>
  );
}

async function ReservationCount({
  locale,
  result,
}: {
  readonly locale: Locale;
  readonly result: Promise<ReservationsData["result"]>;
}) {
  const count = (await result).total;
  return (
    <AdministrationTableCount
      count={count}
      label={m.administrationReservationListCount({ count }, { locale })}
    />
  );
}

async function ReservationListAttention({
  counts,
  input,
}: {
  readonly counts: Promise<ReservationAttentionCounts>;
  readonly input: Promise<ReservationsData["input"]>;
}) {
  return <ReservationAttention counts={counts} status={(await input).status} />;
}

async function ReservationSearchContent({
  input,
}: {
  readonly input: Promise<ReservationsData["input"]>;
}) {
  return <ReservationLookup query={await input} variant="toolbar" />;
}

async function ReservationFiltersContent({
  input,
}: {
  readonly input: Promise<ReservationsData["input"]>;
}) {
  const resolvedInput = await input;

  return (
    <ReservationsAdministrationFilterForm
      defaultFrom={getAdministrationReservationListDefaultDateRange().from}
      query={resolvedInput}
      shortcuts={getAdministrationReservationDateShortcuts()}
    />
  );
}

async function ReservationResultsContent({
  input,
  locale,
  result,
}: {
  readonly input: Promise<ReservationsData["input"]>;
  readonly locale: Locale;
  readonly result: Promise<ReservationsData["result"]>;
}) {
  const [resolvedInput, resolvedResult] = await Promise.all([input, result]);
  const passLinks = await loadReservationPassLinks(
    resolvedResult.items.map(({ id }) => id)
  );
  return (
    <ReservationResults
      input={resolvedInput}
      locale={locale}
      result={resolvedResult}
      passLinks={passLinks}
    />
  );
}

function ReservationResults({
  input,
  locale,
  passLinks,
  result,
}: ReservationsData & {
  readonly locale: Locale;
  readonly passLinks?: ReadonlyMap<WorkspaceReservationId, ReservationPassLink>;
}) {
  return (
    <>
      {input.customerId && (
        <div className="mb-4 flex flex-wrap items-center justify-between gap-3 rounded-lg border border-navy-blue/10 bg-white px-4 py-3 text-sm">
          <p>{m.administrationReservationListCustomerNotice({}, { locale })}</p>
          <Link
            className="font-semibold hover:underline"
            href={reservationListQuery.href({
              ...input,
              customerId: undefined,
            })}
          >
            {m.administrationReservationListCustomerClear({}, { locale })}
          </Link>
        </div>
      )}
      {result.dateFilterUnavailable && (
        <AdministrationAlert className="mb-4" status="warning">
          {m.administrationReservationListDateFilterUnavailable({}, { locale })}
        </AdministrationAlert>
      )}
      {result.dateSortUnavailable && (
        <AdministrationAlert className="mb-4" status="warning">
          {m.administrationReservationListDateSortUnavailable({}, { locale })}
        </AdministrationAlert>
      )}
      <ReservationTable
        passLinks={passLinks}
        query={input}
        reservations={result.items}
      />
      <Pagination
        href={(page) => reservationListQuery.href(input, { page })}
        locale={locale}
        page={result.page}
        pageCount={result.pageCount}
      />
    </>
  );
}

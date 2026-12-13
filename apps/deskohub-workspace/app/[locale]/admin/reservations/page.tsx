import { Suspense } from "react";
import type { AdministrationSearchParams } from "@/features/administration/page-data.server";
import { AdministrationReservationList } from "@/features/administration/reservation-list";
import { StaffBackfillGuidance } from "@/features/administration/staff-backfill-guidance";
import { getRequestLocale } from "@/features/i18n/server/request-locale";

export default function ReservationsAdministrationPage({
  searchParams,
}: {
  readonly searchParams: AdministrationSearchParams;
}) {
  return (
    <>
      <Suspense fallback={null}>
        <ReservationProductDetailsBackfill searchParams={searchParams} />
      </Suspense>
      <AdministrationReservationList searchParams={searchParams} />
    </>
  );
}

async function ReservationProductDetailsBackfill({
  searchParams,
}: {
  readonly searchParams: AdministrationSearchParams;
}) {
  const [params, locale] = await Promise.all([
    searchParams,
    getRequestLocale(),
  ]);
  return (
    <StaffBackfillGuidance
      expanded={params.workflow === "product-details-backfill"}
      kind="product-details"
      locale={locale}
    />
  );
}

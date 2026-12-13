import { Suspense } from "react";
import { AdministrationPage } from "@/features/administration/components";
import { StaffBackfillGuidance } from "@/features/administration/staff-backfill-guidance";
import { AdministratorRoster } from "@/features/administrators/admin/administrator-roster";
import {
  AdministratorsLoading,
  AdministratorsPageHeader,
} from "@/features/administrators/admin/administrators-page-header";
import { loadAdministrators } from "@/features/administrators/admin/page-data.server";
import { getRequestLocale } from "@/features/i18n/server/request-locale";

type SearchParams = {
  readonly workflow?: string | string[];
};

export default function AdministratorsPage({
  searchParams,
}: {
  readonly searchParams?: Promise<SearchParams>;
}) {
  return (
    <AdministrationPage>
      <AdministratorsPageHeader />
      <Suspense fallback={null}>
        <LegacyAdministratorBackfill searchParams={searchParams} />
      </Suspense>
      <Suspense fallback={<AdministratorsLoading />}>
        <AdministratorsContent />
      </Suspense>
    </AdministrationPage>
  );
}

async function LegacyAdministratorBackfill({
  searchParams,
}: {
  readonly searchParams?: Promise<SearchParams>;
}) {
  const [params, locale] = await Promise.all([
    searchParams ?? Promise.resolve<SearchParams>({}),
    getRequestLocale(),
  ]);
  return (
    <StaffBackfillGuidance
      expanded={params.workflow === "legacy-administrator-backfill"}
      kind="legacy-administrator"
      locale={locale}
    />
  );
}

async function AdministratorsContent() {
  return <AdministratorRoster {...(await loadAdministrators())} />;
}

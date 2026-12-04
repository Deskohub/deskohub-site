"use client";

import { AdministrationPageHeader } from "@/features/administration/components";
import { m } from "@/features/administration/i18n";
import { AdministrationCollectionLoading } from "@/features/administration/loading";
import { useRouteLocale } from "@/shared/i18n/route-locale";

export function SecretsPageHeader() {
  const locale = useRouteLocale();
  return (
    <AdministrationPageHeader
      description={m.secretsPageDescription({}, { locale })}
      title={m.secretsPageTitle({}, { locale })}
    />
  );
}

export function SecretsLoading() {
  const locale = useRouteLocale();
  return (
    <AdministrationCollectionLoading
      columns={3}
      label={m.secretsListLabel({}, { locale })}
      rows={6}
    />
  );
}

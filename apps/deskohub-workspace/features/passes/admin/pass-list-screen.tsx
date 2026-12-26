import { type ReactNode, Suspense } from "react";
import { m } from "@/features/administration/i18n";
import { AdministrationPage } from "@/features/administration/page-frame";
import { getRequestLocale } from "@/features/i18n/server/request-locale";
import {
  PassChangeAttention,
  UnreleasedPassAttention,
} from "./pass-change-attention";
import { AdminPassFilters } from "./pass-list";
import { loadAdminPasses } from "./pass-page-data.server";
import { PassWithdrawalAttention } from "./pass-withdrawal-attention";

export async function AdminPassListScreen({
  actions,
}: {
  readonly actions?: ReactNode;
}) {
  const [locale, initialPage] = await Promise.all([
    getRequestLocale(),
    loadAdminPasses(),
  ]);
  return (
    <AdministrationPage>
      <h1 className="sr-only">{m.passesTitle({}, { locale })}</h1>
      <Suspense fallback={null}>
        <PassWithdrawalAttention locale={locale} />
      </Suspense>
      <Suspense fallback={null}>
        <PassChangeAttention locale={locale} />
      </Suspense>
      <Suspense fallback={null}>
        <UnreleasedPassAttention locale={locale} />
      </Suspense>
      <AdminPassFilters
        actions={actions}
        initialPage={initialPage}
        locale={locale}
      />
    </AdministrationPage>
  );
}

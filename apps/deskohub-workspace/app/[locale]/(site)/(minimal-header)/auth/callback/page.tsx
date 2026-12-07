import { Effect, Result } from "effect";
import type { Metadata } from "next";
import Link from "next/link";
import { connection } from "next/server";
import { Suspense } from "react";
import { CustomerAuthentication } from "@/features/account/backend/customer-authentication.service";
import { AuthCallbackLoading } from "@/features/account/components/auth-callback-loading";
import { AuthCallbackRedirect } from "@/features/account/components/auth-callback-redirect";
import {
  getAccountSignInPath,
  readAuthCallbackReturnTo,
  signInCallbackReturnParam,
} from "@/features/account/routes";
import { type Locale, m } from "@/features/i18n";
import { runWithRequestLocale } from "@/features/i18n/server/request-locale";
import { runWorkspaceEffect } from "@/shared/backend/workspace-effect";
import { Button } from "@/shared/components/ui/button";
import { PanelCard } from "@/shared/components/ui/panel-card";
import { getSearchParam, type SearchParamsRecord } from "@/shared/utils";

export const instant = false;

export async function generateMetadata(): Promise<Metadata> {
  return runWithRequestLocale((locale) => ({
    title: m.accountCallbackMetadataTitle({}, { locale }),
    description: m.accountCallbackMetadataDescription({}, { locale }),
    robots: { index: false, follow: false },
  }));
}

/**
 * Recovery page for consumed magic links. The authoritative session is the
 * only success signal: any signed-in visitor continues to the validated
 * `returnTo` or the account, and everyone else sees one safe failure state
 * for expired, replayed, and unknown links alike.
 */
const CustomerAuthCallbackSession = async ({
  locale,
  searchParams,
}: {
  readonly locale: Locale;
  readonly searchParams: Promise<SearchParamsRecord>;
}) => {
  await connection();

  const session = await Effect.flatMap(
    CustomerAuthentication,
    (authentication) => authentication.currentUser
  ).pipe(
    Effect.provide(CustomerAuthentication.Default),
    Effect.result,
    runWorkspaceEffect("account.callback", { boundary: "page" })
  );
  const returnTo = readAuthCallbackReturnTo(
    getSearchParam(await searchParams, signInCallbackReturnParam)
  );
  if (Result.isSuccess(session) && session.success) {
    return (
      <AuthCallbackRedirect
        locale={locale}
        returning={returnTo !== undefined}
      />
    );
  }
  // Signing in again keeps the original return target.
  const signInPath = getAccountSignInPath(locale, returnTo);

  return (
    <main className="relative min-h-[calc(100dvh-var(--site-header-height))] overflow-hidden bg-page-stone px-4 pb-20 pt-[calc(var(--site-header-height)+4rem)] sm:px-6">
      <div className="pointer-events-none absolute inset-0 bg-site-glow" />
      <div className="relative mx-auto flex max-w-lg justify-center">
        <PanelCard className="w-full" padding="default">
          <h1 className="text-3xl text-navy-blue">
            {m.accountCallbackFailedTitle({}, { locale })}
          </h1>
          <p className="mt-4 leading-7 text-navy-blue/68">
            {m.accountCallbackFailedBody({}, { locale })}
          </p>
          <Button asChild className="mt-8">
            <Link href={signInPath} prefetch={false}>
              {m.accountCallbackFailedAction({}, { locale })}
            </Link>
          </Button>
        </PanelCard>
      </div>
    </main>
  );
};

export default async function CustomerAuthCallbackPage({
  searchParams,
}: {
  readonly searchParams: Promise<SearchParamsRecord>;
}) {
  return runWithRequestLocale((locale) => (
    <Suspense fallback={<AuthCallbackLoading locale={locale} />}>
      <CustomerAuthCallbackSession
        locale={locale}
        searchParams={searchParams}
      />
    </Suspense>
  ));
}

import { Effect, Result } from "effect";
import type { Metadata } from "next";
import Link from "next/link";
import { redirect } from "next/navigation";
import { connection } from "next/server";
import { CustomerAuthentication } from "@/features/account/backend/customer-authentication.service";
import {
  getAccountPath,
  getAccountSignInPath,
} from "@/features/account/routes";
import { m } from "@/features/i18n";
import { runWithRequestLocale } from "@/features/i18n/server/request-locale";
import { runWorkspaceEffect } from "@/shared/backend/workspace-effect";
import { Button } from "@/shared/components/ui/button";
import { PanelCard } from "@/shared/components/ui/panel-card";

export async function generateMetadata(): Promise<Metadata> {
  return runWithRequestLocale((locale) => ({
    title: m.accountDeletedMetadataTitle({}, { locale }),
    description: m.accountDeletedMetadataDescription({}, { locale }),
    robots: { index: false, follow: false },
  }));
}

/**
 * The after-deletion page. A visitor with a live authoritative session has no
 * deleted account and is sent to the account itself.
 */
export default async function CustomerAccountDeletedPage() {
  await connection();
  return runWithRequestLocale(async (locale) => {
    const session = await Effect.flatMap(
      CustomerAuthentication,
      (authentication) => authentication.currentUser
    ).pipe(
      Effect.provide(CustomerAuthentication.Default),
      Effect.result,
      runWorkspaceEffect("account.deleted", { boundary: "page" })
    );
    if (Result.isSuccess(session) && session.success) {
      redirect(getAccountPath(locale));
    }

    return (
      <main className="relative min-h-dvh overflow-hidden bg-page-stone px-4 pb-24 pt-[calc(var(--site-header-height)+3rem)] sm:px-6 lg:pt-[calc(var(--site-header-height)+4.5rem)]">
        <div className="pointer-events-none absolute inset-0 bg-site-glow-soft" />
        <div className="relative mx-auto max-w-xl">
          <PanelCard size="compact" padding="default">
            <div className="text-center">
              <h1 className="text-3xl text-navy-blue sm:text-4xl">
                {m.accountDeletedTitle({}, { locale })}
              </h1>
              <Button asChild className="mt-8">
                <Link href={getAccountSignInPath(locale)} prefetch={false}>
                  {m.accountDeletedSignInAgain({}, { locale })}
                </Link>
              </Button>
            </div>
          </PanelCard>
        </div>
      </main>
    );
  });
}

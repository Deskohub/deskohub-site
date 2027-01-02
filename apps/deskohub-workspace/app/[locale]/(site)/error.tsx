"use client";

import Link from "next/link";
import { m } from "@/features/i18n";
import { getLocalizedPagePath } from "@/features/i18n/page-path";
import { Button } from "@/shared/components/ui/button";
import { useRouteLocale } from "@/shared/i18n/route-locale";

export default function ErrorPage({ retry }: { readonly retry: () => void }) {
  const locale = useRouteLocale();

  return (
    <main className="grid min-h-dvh grid-cols-1 place-items-center bg-page-warm px-4 py-20 text-navy-blue">
      <div className="min-w-0 max-w-xl hyphens-auto text-center wrap-break-word">
        <h1 className="text-balance text-[min(2.25rem,13vw)] leading-tight sm:text-5xl">
          {m.errorPageTitle({}, { locale })}
        </h1>
        <p className="mt-5 text-lg leading-8 text-navy-blue/70">
          {m.errorPageDescription({}, { locale })}
        </p>
        <div className="mt-8 flex flex-wrap justify-center gap-3">
          <Button type="button" onClick={retry} wrap>
            {m.errorPageRetry({}, { locale })}
          </Button>
          <Button asChild variant="secondary" wrap>
            <Link href={`/${locale}`}>
              {m.notFoundHomeLink({}, { locale })}
            </Link>
          </Button>
          <Button asChild variant="secondary" wrap>
            <Link href={getLocalizedPagePath(locale, "/[locale]/contact")}>
              {m.landingFooterContactCta({}, { locale })}
            </Link>
          </Button>
        </div>
      </div>
    </main>
  );
}

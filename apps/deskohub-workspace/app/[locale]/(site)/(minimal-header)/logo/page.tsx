import type { Metadata } from "next";
import { m } from "@/features/i18n";
import {
  getRequestLocale,
  runWithRequestLocale,
} from "@/features/i18n/server/request-locale";
import { createNoindexedPageMetadata } from "@/features/public-pages/page-metadata";
import { HorizontalLogo, Logo } from "@/shared/components/logo";

export const instant = false;

export async function generateMetadata(): Promise<Metadata> {
  return runWithRequestLocale((locale) =>
    createNoindexedPageMetadata({
      locale,
      title: { page: m.logoVariantsTitle({}, { locale }) },
      followLinks: true,
    })
  );
}

const SIZE = 64;

export default async function LogoPage() {
  const locale = await getRequestLocale();

  return (
    <main className="flex min-h-dvh flex-col gap-8 bg-preview-backdrop pt-[calc(var(--site-header-height)+2rem)]">
      <h1 className="sr-only">{m.logoVariantsTitle({}, { locale })}</h1>
      <div className="flex gap-4 items-center justify-center">
        <Logo styling={{ color: "dark", variant: "small" }} width={SIZE} />
        <Logo styling={{ color: "dark", variant: "color" }} width={SIZE} />
        <Logo styling={{ color: "dark", variant: "cutout" }} width={SIZE} />
        <Logo styling={{ color: "dark", variant: "fancy" }} width={SIZE} />
        <Logo styling={{ color: "dark", variant: "plain" }} width={SIZE} />

        <Logo styling={{ color: "light", variant: "small" }} width={SIZE} />
        <Logo styling={{ color: "light", variant: "color" }} width={SIZE} />
        <Logo styling={{ color: "light", variant: "cutout" }} width={SIZE} />
        <Logo styling={{ color: "light", variant: "fancy" }} width={SIZE} />
        <Logo styling={{ color: "light", variant: "plain" }} width={SIZE} />
      </div>
      <div className="flex flex-wrap gap-4 items-center justify-center">
        <HorizontalLogo
          styling={{ color: "dark", variant: "color" }}
          className="rounded-lg bg-navy-blue"
        />
        <HorizontalLogo
          styling={{ color: "dark", variant: "cutout" }}
          className="rounded-lg bg-navy-blue"
        />
        <HorizontalLogo
          styling={{ color: "dark", variant: "fancy" }}
          className="rounded-lg bg-navy-blue"
        />
        <HorizontalLogo
          styling={{ color: "dark", variant: "plain" }}
          className="rounded-lg bg-navy-blue"
        />
        <HorizontalLogo
          styling={{ color: "light", variant: "color" }}
          className="rounded-lg bg-silver"
        />
        <HorizontalLogo
          styling={{ color: "light", variant: "cutout" }}
          className="rounded-lg bg-silver"
        />
        <HorizontalLogo
          styling={{ color: "light", variant: "fancy" }}
          className="rounded-lg bg-silver"
        />
        <HorizontalLogo
          styling={{ color: "light", variant: "plain" }}
          className="rounded-lg bg-silver"
        />
      </div>
    </main>
  );
}

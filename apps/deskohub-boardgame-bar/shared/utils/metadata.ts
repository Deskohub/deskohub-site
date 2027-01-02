import { readPathnameHeader } from "@deskohub/i18n/next";
import type { Metadata, ResolvingMetadata } from "next";
import { headers } from "next/headers";
import type { RouteProps_locale } from "@/app/[locale]/route";
import { type Locale, setLocale } from "@/features/i18n";
import { getAllLocalizedPaths } from "@/features/i18n/utils/locale-url";
import { PATHNAME_HEADER } from "@/shared/utils/constants";

type MetadataText = (locale: Locale) => string;

export function metadata({
  title,
  description,
}: {
  title: MetadataText;
  description: MetadataText;
}) {
  return async function generateMetadata(
    { params }: RouteProps_locale,
    _parent: ResolvingMetadata
  ): Promise<Metadata> {
    const path = readPathnameHeader(await headers(), PATHNAME_HEADER);
    const { locale } = await params;
    setLocale(locale, { reload: false });

    const resolvedTitle = title(locale);
    const resolvedDescription = description(locale);
    const localizedPaths = path ? getAllLocalizedPaths(path) : undefined;

    return {
      title: { default: resolvedTitle, template: `%s | ${resolvedTitle}` },
      description: resolvedDescription,
      alternates: localizedPaths
        ? {
            canonical: localizedPaths.get(locale),
            languages: Object.fromEntries(localizedPaths.entries()),
          }
        : undefined,
    };
  };
}

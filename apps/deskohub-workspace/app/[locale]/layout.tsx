import type { Metadata, Viewport } from "next";
import localFont from "next/font/local";
import { notFound } from "next/navigation";
import type { ReactNode } from "react";
import { loadGlobalRelease } from "@/features/feature-flags/backend/global-release.server";
import { isLocale, locales, m } from "@/features/i18n";
import {
  getLocaleFontStyle,
  languageNameFontStyle,
} from "@/features/i18n/locale-fonts";
import {
  getPublicPageTitle,
  publicSiteShareImage,
} from "@/features/public-pages/page-metadata";
import { siteIcons } from "@/features/public-pages/site-icons";
import { getSharedWorkspaceSummary } from "@/features/public-pages/workspace-summary";
import { RouteLocaleProvider } from "@/shared/i18n/route-locale";
import { TemporalLoader } from "@/shared/polyfills/temporal-loader";
import { cn, workspaceSiteOrigin } from "@/shared/utils";
import "../globals.css";

// Only the regular face is preloaded: few pages render italic text, and the
// browser fetches the italic face when one does. Next names a font's family
// after its const, so the italic face joins the regular face's `sculpin`
// family and italic text still finds it. Both files are variable fonts, so
// declaring their whole weight axis gives medium, semibold and bold text the
// designed instances instead of a synthesized bold.
const sculpin = localFont({
  src: "../../assets/fonts/Sculpin/regular.woff2",
  weight: "300 900",
  style: "normal",
  display: "swap",
  variable: "--font-sculpin",
});

// Nothing reads its variable; applying it keeps the italic face in the CSS.
const sculpinItalic = localFont({
  src: "../../assets/fonts/Sculpin/italic.woff2",
  weight: "300 900",
  style: "italic",
  display: "swap",
  preload: false,
  adjustFontFallback: false,
  variable: "--font-sculpin-italic",
  declarations: [{ prop: "font-family", value: "sculpin" }],
});

export async function generateMetadata({
  params,
}: Pick<LocaleLayoutProps, "params">): Promise<Metadata> {
  const { locale } = await params;
  if (!isLocale(locale)) notFound();

  return {
    metadataBase: new URL(workspaceSiteOrigin),
    // Pages without a title of their own share the home page's.
    title: getPublicPageTitle({ page: m.landingMetadataTitle({}, { locale }) }),
    // The products every visitor can book. The layout is static, so it reads
    // the office gate only as decided for everyone.
    description: getSharedWorkspaceSummary({
      locale,
      officeRelease: await loadGlobalRelease("office_page"),
    }),
    // Pages that set their own card name the image through the page builder.
    openGraph: { images: [publicSiteShareImage] },
    // Installing from any page installs the app served under /app/.
    manifest: "/app/manifest.webmanifest",
    icons: siteIcons,
  };
}

export const viewport: Viewport = {
  width: "device-width",
  initialScale: 1,
  // The header's brand navy.
  themeColor: "#00024f",
};

export function generateStaticParams() {
  return locales.map((locale) => ({ locale }));
}

type LocaleLayoutProps = {
  children: ReactNode;
  params: Promise<{ locale: string }>;
};

export default async function LocaleLayout({
  children,
  params,
}: LocaleLayoutProps) {
  const { locale } = await params;
  if (!isLocale(locale)) notFound();
  // A script Sculpin can't set, such as Ukrainian Cyrillic, sets its text in
  // a stack built around Sculpin. Every page names each language in itself,
  // so it also carries the faces of the language names in those scripts.
  const fontStyle = {
    ...languageNameFontStyle,
    ...getLocaleFontStyle(locale, sculpin.style.fontFamily),
  };

  return (
    <html
      lang={locale}
      className={cn(sculpin.variable, sculpinItalic.variable)}
      style={fontStyle}
    >
      <head>
        <TemporalLoader />
        {/* Points agents and developers from every page, the home page
            included, to llms.txt: the site's pages and its MCP server, with
            its sign-in and tools. */}
        <link
          rel="alternate"
          type="text/markdown"
          title="llms.txt"
          href="/llms.txt"
        />
      </head>
      <body>
        <RouteLocaleProvider locale={locale}>{children}</RouteLocaleProvider>
      </body>
    </html>
  );
}

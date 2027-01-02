import type { PostHogFeatureFlagKey } from "@deskohub/workspace-domain/features/feature-flags/generated/contract";
import { Effect } from "effect";
import { NextResponse } from "next/server";
import { loadGlobalRelease } from "@/features/feature-flags/backend/global-release.server";
import {
  baseLocale,
  getWorkspaceAlternates,
  isLocale,
  type Locale,
} from "@/features/i18n";
import { CoworkPassesReleaseGate } from "@/features/passes/backend/cowork-passes-release-gate";
import { CoworkUnlimitedAutoRenewalReleaseGate } from "@/features/passes/backend/cowork-unlimited-auto-renewal-release-gate";
import { offersUnlimitedAutoRenewal } from "@/features/passes/unlimited-auto-renewal";
import { PublishedPublicPagesService } from "@/features/public-pages/backend";
import {
  decidePublicPageMarkdownReleases,
  renderPublicPageMarkdown,
} from "@/features/public-pages/backend/public-page-markdown.server";
import { renderNotFoundMarkdown } from "@/features/public-pages/not-found-markdown";
import { findLocalizedPublicPage } from "@/features/public-pages/page-markdown-negotiation";
import type { PublicPagePathname } from "@/features/public-pages/public-pages";
import {
  defineWorkspaceRoute,
  WorkspaceRouteFailure,
} from "@/shared/backend/workspace-route";
import { markdownContentType } from "@/shared/markdown/markdown";

type PageMarkdownRouteContext = {
  readonly params: Promise<{
    readonly locale: string;
    readonly segments?: ReadonlyArray<string>;
  }>;
};

/**
 * The Markdown variant names its HTML page as canonical and stays out of
 * search indexes, which list the HTML page instead.
 */
const markdownHeaders = (locale: Locale, pathname: PublicPagePathname) => ({
  "Content-Type": markdownContentType,
  Vary: "Accept",
  Link: `<${getWorkspaceAlternates(locale, pathname).canonical}>; rel="canonical"`,
  "X-Robots-Tag": "noindex",
});

// A path with no published page, including one the proxy found no page for,
// answers with a Markdown 404 that points to the pages that exist.
const notFound = (locale: string) =>
  new NextResponse(
    renderNotFoundMarkdown(isLocale(locale) ? locale : baseLocale),
    {
      status: 404,
      headers: {
        "Content-Type": markdownContentType,
        Vary: "Accept",
        "X-Robots-Tag": "noindex",
      },
    }
  );

/**
 * A public page as Markdown. The proxy rewrites a page request whose `Accept`
 * header prefers Markdown here; the URL is never linked. Release gates are
 * read per request, as the HTML pages read them, so a gated page has no
 * Markdown while it is not served, and the render reads the decisions made
 * here.
 */
export const GET = defineWorkspaceRoute(
  {
    operation: "publicPageMarkdown.get",
    cancellation: "interrupt-on-disconnect",
    caller: "client",
  },
  Effect.fn("publicPageMarkdown.respond")(
    function* (_request: Request, { params }: PageMarkdownRouteContext) {
      const { locale, segments = [] } = yield* Effect.promise(() => params);
      const page = findLocalizedPublicPage(["", locale, ...segments].join("/"));
      if (!page) return notFound(locale);

      const releases = yield* decidePublicPageMarkdownReleases;
      if (!releases.publishedPathnames.includes(page.pathname)) {
        return notFound(locale);
      }

      const markdown = yield* Effect.tryPromise(async () => {
        const isReleased = async (flag: PostHogFeatureFlagKey) =>
          (await loadGlobalRelease(flag)) === "on";
        const [passesOpen, unlimitedAutoRenewalEnabled, overnightStays] =
          await Promise.all([
            isReleased(CoworkPassesReleaseGate.flag),
            isReleased(CoworkUnlimitedAutoRenewalReleaseGate.flag),
            isReleased("overnight_stays"),
          ]);
        return renderPublicPageMarkdown(page.locale, page.pathname, {
          ...releases,
          unlimitedAutoRenewalEnabled,
          overnightStays,
          ...(passesOpen && {
            passes: {
              offersAutoRenewal: offersUnlimitedAutoRenewal(
                page.locale,
                unlimitedAutoRenewalEnabled
              ),
            },
          }),
        });
      });
      return new NextResponse(markdown, {
        headers: markdownHeaders(page.locale, page.pathname),
      });
    },
    Effect.provide(PublishedPublicPagesService.Live),
    Effect.mapError(
      WorkspaceRouteFailure.internal("The page could not be rendered.")
    )
  )
);

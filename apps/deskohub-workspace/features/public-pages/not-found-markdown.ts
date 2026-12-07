import { prefixPathnameWithLocale } from "@deskohub/i18n/pathname";
import { type Locale, m } from "@/features/i18n";
import {
  markdownHeading,
  markdownLink,
  markdownList,
  markdownListItem,
  markdownParagraph,
  serializeMarkdown,
} from "@/shared/markdown/markdown";
import { getWorkspaceCanonicalUrl } from "@/shared/utils/site-constants";

/**
 * The 404 an agent that prefers Markdown gets: the not-found page's copy and
 * links to the homepage, `llms.txt` and the sitemap, where it can find the
 * pages that exist.
 */
export const renderNotFoundMarkdown = (locale: Locale) =>
  serializeMarkdown([
    markdownHeading(1, m.notFoundTitle({}, { locale })),
    markdownParagraph(m.notFoundDescription({}, { locale })),
    markdownList([
      markdownListItem(
        markdownLink(
          getWorkspaceCanonicalUrl(prefixPathnameWithLocale("/", locale)),
          m.notFoundHomeLink({}, { locale })
        )
      ),
      markdownListItem(
        markdownLink(getWorkspaceCanonicalUrl("/llms.txt"), "llms.txt")
      ),
      markdownListItem(
        markdownLink(getWorkspaceCanonicalUrl("/sitemap.xml"), "sitemap.xml")
      ),
    ]),
  ]);

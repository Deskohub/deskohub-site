import "server-only";

import { customerAgentCatalog } from "@deskohub/workspace-backend/features/agent-tools/customer-agent-catalog";
import { Effect } from "effect";
import type { GlobalRelease } from "@/features/feature-flags/backend/global-release";
import { llmsTxtLocale, llmsTxtMarkdown } from "../llms-txt";
import {
  type PublicPageMarkdownReleases,
  readMarkdownForRequest,
  readSharedMarkdown,
  renderFromMarkdownSources,
} from "./public-page-markdown.server";

const llmsTxtRender = (
  releases: PublicPageMarkdownReleases,
  siteToolsRelease: GlobalRelease
) => ({
  operation: "llmsTxt.render",
  render: renderFromMarkdownSources(
    llmsTxtLocale,
    releases,
    ({ offerings, teamTablePrices }) =>
      Effect.map(
        Effect.all(
          { loaded: offerings, tablePrices: teamTablePrices },
          { concurrency: "unbounded" }
        ),
        ({ loaded, tablePrices }) =>
          llmsTxtMarkdown({
            pages: releases.publishedPathnames,
            offerings: loaded,
            teamTablePrices: tablePrices,
            agentInterfaces: {
              ...customerAgentCatalog.published,
              siteToolsRelease,
            },
          })
      )
  ),
});

async function readSharedLlmsTxt(
  releases: PublicPageMarkdownReleases,
  siteToolsRelease: GlobalRelease
): Promise<string> {
  "use cache";

  return await readSharedMarkdown(llmsTxtRender(releases, siteToolsRelease));
}

/**
 * `llms.txt` for the published pages and the published agent tools. It reads
 * no per-request data, so it is shared like other public content, except on
 * an installed PR preview; a render that had to fall back to catalog prices
 * is not shared.
 */
export const renderLlmsTxt = (
  releases: PublicPageMarkdownReleases,
  siteToolsRelease: GlobalRelease
): Promise<string> =>
  readMarkdownForRequest(llmsTxtRender(releases, siteToolsRelease), () =>
    readSharedLlmsTxt(releases, siteToolsRelease)
  );

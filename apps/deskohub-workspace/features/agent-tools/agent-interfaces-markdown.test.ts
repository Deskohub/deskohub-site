import { describe, expect, test } from "bun:test";
import { existsSync } from "node:fs";
import { customerAgentCatalog } from "@deskohub/workspace-backend/features/agent-tools/customer-agent-catalog";
import { locales } from "@/features/i18n";
import {
  type PublicPagePathname,
  publicPagePathnames,
} from "@/features/public-pages/public-pages";
import { serializeMarkdown } from "@/shared/markdown/markdown";
import { markdownLinkUrls } from "@/shared/markdown/markdown.test-utils";
import { workspaceSiteOrigin } from "@/shared/utils/site-constants";
import {
  type AgentInterfaces,
  agentInterfacesMarkdown,
  agentInterfacesSubheadings,
  type DescribedAgentTool,
  whenToUseJobs,
} from "./agent-interfaces-markdown";
import { prepareReservationToolName } from "./webmcp/prepare-reservation-site-tool-description";

const render = (
  interfaces: Partial<AgentInterfaces> = {},
  pages: ReadonlyArray<PublicPagePathname> = publicPagePathnames
) =>
  serializeMarkdown(
    agentInterfacesMarkdown(
      {
        ...customerAgentCatalog.published,
        siteToolsRelease: "on",
        ...interfaces,
      },
      pages
    )
  );

/** The list lines under the when-to-use subheading. */
const whenToUseSection = (markdown: string) => {
  const lines = markdown.split("\n");
  const start = lines.indexOf(`### ${agentInterfacesSubheadings.whenToUse}`);
  const end = lines.findIndex(
    (line, index) => index > start && line.startsWith("#")
  );
  return lines.slice(start + 1, end).filter((line) => line.startsWith("- "));
};

/** The tool names listed under a subheading, in order. */
const listedTools = (markdown: string, subheading: string) => {
  const lines = markdown.split("\n");
  const start = lines.indexOf(`### ${subheading}`);
  if (start === -1) return undefined;
  const end = lines.findIndex(
    (line, index) => index > start && line.startsWith("#")
  );
  return lines
    .slice(start + 1, end === -1 ? undefined : end)
    .flatMap((line) => line.match(/^- `([^`]+)`/)?.slice(1) ?? []);
};

const namesWithAccess = (access: DescribedAgentTool["access"]) =>
  customerAgentCatalog.published.tools
    .filter((tool) => tool.access === access)
    .map(({ name }) => name);

// The route file Next serves a path from.
const routeFileExists = (pathname: string) =>
  existsSync(new URL(`../../app${pathname}/route.ts`, import.meta.url));

describe("agentInterfacesMarkdown", () => {
  test("starts each when-to-use job from a published tool, for published pages only", () => {
    const published = customerAgentCatalog.published.tools.map(
      ({ name }) => name
    );
    const suggested = (pages: ReadonlyArray<PublicPagePathname>) =>
      whenToUseSection(render({}, pages)).flatMap((line) =>
        [...line.matchAll(/`([^`]+)`/g)].map(([, name]) => name)
      );
    const tableJobs = whenToUseJobs.filter(
      ({ page }) => page === "/reservation/table"
    ).length;

    const all = suggested(publicPagePathnames);
    expect(all.length).toBe(whenToUseJobs.length);
    for (const tool of all) expect(published).toContain(tool);
    expect(tableJobs).toBeGreaterThan(0);
    expect(
      suggested(
        publicPagePathnames.filter((page) => page !== "/reservation/table")
      ).length
    ).toBe(whenToUseJobs.length - tableJobs);
  });

  test("gives an example request that posts a JSON-RPC tools/list to the MCP endpoint", () => {
    const example = render().match(/```sh\n([\s\S]*?)\n```/)?.[1];
    const body = example?.match(/-d '([^']+)'/)?.[1];

    expect(example).toContain(`curl -X POST ${workspaceSiteOrigin}/api/mcp`);
    expect(example).toContain("Accept: application/json, text/event-stream");
    expect(JSON.parse(body ?? "null")).toEqual({
      jsonrpc: "2.0",
      id: 1,
      method: "tools/list",
    });
  });

  test("lists every published tool under its access, from the definitions", () => {
    const markdown = render();

    expect(
      listedTools(markdown, agentInterfacesSubheadings.publicTools)
    ).toEqual(namesWithAccess("public"));
    expect(
      listedTools(markdown, agentInterfacesSubheadings.signedInTools)
    ).toEqual(namesWithAccess("signed-in"));
    expect(namesWithAccess("public").length).toBeGreaterThan(0);
    expect(namesWithAccess("signed-in").length).toBeGreaterThan(0);
  });

  test("names each signed-in tool's scope", () => {
    const markdown = render();

    for (const tool of customerAgentCatalog.published.tools) {
      if (tool.access !== "signed-in") continue;
      const item = markdown
        .split("\n")
        .find((line) => line.startsWith(`- \`${tool.name}\``));
      expect(item).toContain(`\`${tool.scope}\``);
    }
  });

  test("leaves out a section without tools", () => {
    const markdown = render({
      tools: customerAgentCatalog.published.tools.filter(
        (tool) => tool.access === "public"
      ),
    });

    expect(
      listedTools(markdown, agentInterfacesSubheadings.signedInTools)
    ).toBeUndefined();
  });

  test("links the MCP server and its OAuth discovery on the site origin", () => {
    const urls = markdownLinkUrls(render()).map((url) => new URL(url));

    expect(urls.map((url) => url.pathname)).toEqual(
      expect.arrayContaining(["/openapi.json", "/.well-known/api-catalog"])
    );
    for (const url of urls) {
      expect(url.origin).toBe(workspaceSiteOrigin);
      expect(routeFileExists(url.pathname)).toBe(true);
      for (const locale of locales) {
        expect(url.pathname.split("/")).not.toContain(locale);
      }
    }
  });

  test("lists the public tools without a view and prepare_reservation as site tools", () => {
    const siteTools = customerAgentCatalog.published.tools
      .filter((tool) => tool.access === "public" && tool.view === undefined)
      .map(({ name }) => name);

    expect(siteTools.length).toBeGreaterThan(0);
    for (const siteToolsRelease of ["on", "undecided"] as const) {
      expect(
        listedTools(
          render({ siteToolsRelease }),
          agentInterfacesSubheadings.siteTools
        )
      ).toEqual([...siteTools, prepareReservationToolName]);
    }
  });

  test("describes the site tools only while they aren't off for every visitor", () => {
    expect(
      listedTools(
        render({ siteToolsRelease: "off" }),
        agentInterfacesSubheadings.siteTools
      )
    ).toBeUndefined();
    expect(render({ siteToolsRelease: "undecided" })).not.toBe(render());
  });
});

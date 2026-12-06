import type { DescribedAgentTool } from "@deskohub/workspace-backend/features/agent-tools/agent-tool";
import { registersAsSiteTool } from "@deskohub/workspace-domain/features/agent-tools/agent-tool-metadata";
import type { ListItem } from "mdast";
import {
  customerAgentDiscoveryPaths,
  customerMcpServerPath,
} from "@/features/account/customer-agent-routes";
import {
  apiCatalogPath,
  openApiDocumentPath,
} from "@/features/customer-api/api-catalog";
import type { GlobalRelease } from "@/features/feature-flags/backend/global-release";
import type { PublicPagePathname } from "@/features/public-pages/public-pages";
import {
  type MarkdownBlocks,
  markdownCode,
  markdownHeading,
  markdownInlineCode,
  markdownLink,
  markdownList,
  markdownListItem,
  markdownParagraph,
} from "@/shared/markdown/markdown";
import { getWorkspaceCanonicalUrl } from "@/shared/utils/site-constants";
import {
  prepareReservationToolDescription,
  prepareReservationToolName,
} from "./webmcp/prepare-reservation-site-tool-description";

/** The agent interfaces the site offers, as `llms.txt` describes them. */
export interface AgentInterfaces {
  /** The tools the customer MCP server publishes. */
  readonly tools: ReadonlyArray<DescribedAgentTool>;
  /** How booking works through them, as the MCP server tells agents. */
  readonly guidance: string;
  readonly siteToolsRelease: GlobalRelease;
}

export const agentInterfacesHeading = "AI agents";

/** The section's parts, each under its own heading. */
export const agentInterfacesSubheadings = {
  whenToUse: "When to use",
  mcpServer: "MCP server",
  httpApi: "HTTP API",
  publicTools: "Public tools",
  signedInTools: "Signed-in tools",
  siteTools: "WebMCP site tools",
} as const;

/**
 * A job Deskohub Workspace suits, the tool an agent starts it with, and the
 * reservation page that must be published for the job to be offered.
 */
interface WhenToUseJob {
  readonly job: string;
  readonly tool: string;
  readonly page?: PublicPagePathname;
}

export const whenToUseJobs: ReadonlyArray<WhenToUseJob> = [
  {
    job: "A customer needs a desk for a day in Prague, near Palmovka (Prague 8): an Open Space desk, or a Reserved Desk with coffee and optional monitors.",
    tool: "list_offerings",
    page: "/reservation/cowork",
  },
  {
    job: "A customer needs a meeting room for a meeting, interview, or workshop, by the hour or for a whole day.",
    tool: "check_availability",
    page: "/reservation/meeting-room",
  },
  {
    job: "A small team needs a Team Table for a few hours.",
    tool: "check_availability",
    page: "/reservation/table",
  },
  {
    job: "A customer wants an exact price for a date and selection before deciding.",
    tool: "get_quote",
  },
  {
    job: "A signed-in customer wants to book: hold the selection and hand them the pay_url.",
    tool: "start_reservation",
  },
  {
    job: "A signed-in customer asks about their own bookings.",
    tool: "list_my_reservations",
  },
];

const whenToUseMarkdown = (
  pages: ReadonlyArray<PublicPagePathname>
): MarkdownBlocks => [
  markdownHeading(3, agentInterfacesSubheadings.whenToUse),
  markdownList([
    ...whenToUseJobs
      .filter(({ page }) => page === undefined || pages.includes(page))
      .map(({ job, tool }) =>
        markdownListItem(job, " Start with ", markdownInlineCode(tool), ".")
      ),
    markdownListItem(
      "Not a fit: paying, which the customer does on the website, or a space outside Prague. For changing or cancelling a booking, point the customer to the website's FAQ, which explains what is possible."
    ),
  ]),
];

const toolItem = (tool: DescribedAgentTool): ListItem =>
  markdownListItem(
    markdownInlineCode(tool.name),
    ` (${tool.title}`,
    ...(tool.access === "signed-in"
      ? ["; scope ", markdownInlineCode(tool.scope)]
      : []),
    `): ${tool.description}`
  );

const toolSection = (
  heading: string,
  intro: string,
  items: ReadonlyArray<ListItem>
): MarkdownBlocks =>
  items.length > 0
    ? [
        markdownHeading(3, heading),
        markdownParagraph(intro),
        markdownList(items),
      ]
    : [];

const siteToolsIntro = {
  on: "In a browser that supports WebMCP, the site's pages register these tools for an agent working in the page:",
  undecided:
    "In a browser that supports WebMCP, the site's pages may register these tools for an agent working in the page; the tools the browser lists are the ones available:",
} satisfies Record<Exclude<GlobalRelease, "off">, string>;

/**
 * The site tools a page registers: the published tools the site registers,
 * as `isSiteTool` selects them from `tools/list`, and `prepare_reservation`
 * on the reservation pages. Nothing while the site tools are off for every
 * visitor.
 */
const siteToolsMarkdown = ({
  tools,
  siteToolsRelease,
}: AgentInterfaces): MarkdownBlocks =>
  siteToolsRelease === "off"
    ? []
    : toolSection(
        agentInterfacesSubheadings.siteTools,
        siteToolsIntro[siteToolsRelease],
        [
          ...tools
            .filter((tool) =>
              registersAsSiteTool({
                access: tool.access,
                viewUri: tool.view?.uri,
              })
            )
            .map((tool) =>
              markdownListItem(
                markdownInlineCode(tool.name),
                `: ${tool.description}`
              )
            ),
          markdownListItem(
            markdownInlineCode(prepareReservationToolName),
            ` (reservation pages only): ${prepareReservationToolDescription}`
          ),
        ]
      );

/**
 * The `llms.txt` section on the agent interfaces: when to use them, the MCP server and how to
 * sign in, its tools by who may call them, and the WebMCP site tools. The
 * tools come from the definitions the server publishes.
 */
export const agentInterfacesMarkdown = (
  interfaces: AgentInterfaces,
  /** The published public pages, which decide the jobs offered. */
  pages: ReadonlyArray<PublicPagePathname>
): MarkdownBlocks => {
  const mcpServerUrl = getWorkspaceCanonicalUrl(customerMcpServerPath);
  const { tools, guidance } = interfaces;

  return [
    markdownHeading(2, agentInterfacesHeading),
    markdownParagraph(guidance),
    ...whenToUseMarkdown(pages),
    markdownHeading(3, agentInterfacesSubheadings.mcpServer),
    markdownList([
      markdownListItem(
        "Endpoint: ",
        markdownLink(mcpServerUrl, mcpServerUrl),
        " (Streamable HTTP, stateless: send every request as a POST)"
      ),
      markdownListItem(
        "Sign-in: OAuth 2.1 with the customer's account. The ",
        markdownLink(
          getWorkspaceCanonicalUrl(
            customerAgentDiscoveryPaths.protectedResource
          ),
          "protected resource metadata"
        ),
        " (RFC 9728) names the authorization server, whose ",
        markdownLink(
          getWorkspaceCanonicalUrl(
            customerAgentDiscoveryPaths.authorizationServer
          ),
          "metadata"
        ),
        " (RFC 8414) lists its endpoints."
      ),
    ]),
    markdownParagraph(
      "Example: list the tools, without signing in. Add an ",
      markdownInlineCode("Authorization: Bearer <access token>"),
      " header to call a signed-in tool."
    ),
    markdownCode(
      [
        `curl -X POST ${mcpServerUrl} \\`,
        "  -H 'Content-Type: application/json' \\",
        "  -H 'Accept: application/json, text/event-stream' \\",
        `  -d '${JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" })}'`,
      ].join("\n"),
      "sh"
    ),
    markdownHeading(3, agentInterfacesSubheadings.httpApi),
    markdownList([
      markdownListItem(
        "Customer HTTP API: ",
        markdownLink(
          getWorkspaceCanonicalUrl(openApiDocumentPath),
          "OpenAPI document"
        ),
        "; the ",
        markdownLink(getWorkspaceCanonicalUrl(apiCatalogPath), "API catalog"),
        " (RFC 9727) lists every API."
      ),
    ]),
    ...toolSection(
      agentInterfacesSubheadings.publicTools,
      "Any agent may call these, without signing in.",
      tools.filter((tool) => tool.access === "public").map(toolItem)
    ),
    ...toolSection(
      agentInterfacesSubheadings.signedInTools,
      "These need an access token from the customer's sign-in that grants the tool's scope.",
      tools.filter((tool) => tool.access === "signed-in").map(toolItem)
    ),
    ...siteToolsMarkdown(interfaces),
  ];
};

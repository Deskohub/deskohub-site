import {
  customerAgentDiscoveryPaths,
  customerMcpServerPath,
  customerMcpServerUrl,
} from "@/features/account/customer-agent-routes";
import { type Locale, m } from "@/features/i18n";
import { workspaceSiteOrigin } from "@/shared/utils/site-constants";

type GuideBlock =
  | { kind: "text" | "code" | "mcp-url"; text: string }
  | { kind: "link"; text: string; path: "/ai-assistants" };

type GuideSection = {
  id: string;
  heading: string;
  blocks: GuideBlock[];
};

export const getDevelopersGuide = (locale: Locale) => ({
  title: m.developersTitle({}, { locale }),
  lead: m.developersLead({}, { locale }),
  sections: [
    {
      id: "mcp",
      heading: m.developersMcpHeading({}, { locale }),
      blocks: [
        {
          kind: "text",
          text: m.developersMcpTransport(
            { server: "dh-workspace" },
            { locale }
          ),
        },
        { kind: "mcp-url", text: customerMcpServerUrl },
        {
          kind: "text",
          text: m.developersMcpOAuth(
            { specification: "mcp-2026-07-28" },
            { locale }
          ),
        },
        { kind: "code", text: customerAgentDiscoveryPaths.protectedResource },
        {
          kind: "code",
          text: `${customerAgentDiscoveryPaths.protectedResource}${customerMcpServerPath}`,
        },
        { kind: "code", text: customerAgentDiscoveryPaths.authorizationServer },
        {
          kind: "text",
          text: m.developersMcpPublic(
            {
              tools:
                "list_offerings, check_availability, get_quote, show_booking",
            },
            { locale }
          ),
        },
        {
          kind: "text",
          text: m.developersMcpCreate(
            { tool: "start_reservation", scope: "reservations:create" },
            { locale }
          ),
        },
        {
          kind: "text",
          text: m.developersMcpRead(
            {
              tools: "get_reservation_status, list_my_reservations",
              scope: "reservations:read",
            },
            { locale }
          ),
        },
        {
          kind: "text",
          text: m.developersMcpAdministration(
            { scope: "administration" },
            { locale }
          ),
        },
        {
          kind: "link",
          text: m.developersAssistantsLink({}, { locale }),
          path: "/ai-assistants",
        },
      ],
    },
    {
      id: "webmcp",
      heading: m.developersWebMcpHeading({}, { locale }),
      blocks: [
        {
          kind: "text",
          text: m.developersWebMcpBody(
            { tool: "prepare_reservation" },
            { locale }
          ),
        },
        { kind: "code", text: "/api/mcp/web" },
      ],
    },
    {
      id: "http-apis",
      heading: m.developersHttpHeading({}, { locale }),
      blocks: [
        {
          kind: "text",
          text: m.developersCustomerApi(
            { header: "x-deskohub-client: workspace-customer-api" },
            { locale }
          ),
        },
        { kind: "code", text: "/api/customer/*" },
        {
          kind: "text",
          text: m.developersPublicAvailability(
            { table: "kind=table", meetingRoom: "kind=meeting-room" },
            { locale }
          ),
        },
        { kind: "code", text: "GET /api/workspace/availability" },
        {
          kind: "code",
          text: "?kind=table&mode=table-slots&date=YYYY-MM-DD&seats=4",
        },
        {
          kind: "code",
          text: "?kind=meeting-room&mode=start-times&date=YYYY-MM-DD&duration=hour:1",
        },
      ],
    },
    {
      id: "dhw-cli",
      heading: m.developersCliHeading({}, { locale }),
      blocks: [
        {
          kind: "text",
          text: m.developersCliBody(
            { origin: workspaceSiteOrigin, variable: "DHW_BASE" },
            { locale }
          ),
        },
        { kind: "code", text: "/api/v1/cli/*" },
        { kind: "text", text: m.developersCliAuth({}, { locale }) },
        { kind: "code", text: "dhw auth --name <device>" },
        { kind: "text", text: m.developersCliCommands({}, { locale }) },
        { kind: "text", text: m.developersCliPlatforms({}, { locale }) },
      ],
    },
  ] satisfies GuideSection[],
});

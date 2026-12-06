import { localeRouteSegment } from "@deskohub/i18n/locale-routing";
import { after } from "next/server";
import type { AgentTraffic } from "@/shared/agent-traffic/agent-traffic";
import { matchLocalePageRoute } from "@/shared/utils/locale-routes";

export interface AgentPageRequest {
  readonly traffic: AgentTraffic;
  readonly locale: string;
  /** The requested pathname, starting with the locale segment. */
  readonly pathname: string;
}

/**
 * The route template of the page a request asked for, without its locale
 * segment, such as `/reservation/status/[orderId]`. A path no page matches,
 * extra segments included, is `unknown`, so no requested value is recorded.
 * Administration pages record no agent page request.
 */
export const agentPageRoute = (pathname: string) => {
  const template = matchLocalePageRoute(pathname);
  if (template === undefined) return "unknown";
  return template.slice(localeRouteSegment.length) || "/";
};

/**
 * Records an agent's page request after the proxy's response is sent. The
 * event's capture code and runtime load only then, and only for agent
 * traffic; a failure never reaches the page request.
 */
export const scheduleAgentPageRequest = ({
  traffic,
  locale,
  pathname,
}: AgentPageRequest) => {
  const timestamp = Temporal.Now.instant();
  after(async () => {
    const { recordAgentTrafficEvent } = await import("./agent-traffic-events");
    await recordAgentTrafficEvent({
      event: "agent page request",
      traffic,
      properties: { route: agentPageRoute(pathname), locale },
      timestamp,
    });
  });
};

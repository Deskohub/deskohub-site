import type { CustomerAccountId } from "@deskohub/workspace-domain/features/account/customer-account";
import { Effect, Match, Option } from "effect";
import { browserPassTools } from "./agent-pass-tools";
import { BrowserAgentAccount } from "./agent-tool-call-budget";
import { serveBrowserAgentToolMcpRequest } from "./agent-tool-mcp-handler";
import {
  type BrowserPassAccessDenied,
  requireBrowserPassCustomer,
} from "./browser-pass-preparation";
import { getBrowserPassQuoteTool } from "./get-quote.tool";

const isJson = (request: Request) =>
  request.headers
    .get("content-type")
    ?.split(";", 1)[0]
    ?.trim()
    .toLowerCase() === "application/json";

/**
 * The answer to a browser request the WebMCP server refuses before it reads
 * any session: one carrying a bearer token, from an origin other than
 * `siteOrigin`, the site's own public origin, or not JSON.
 */
export const refusedBrowserRequest = (request: Request, siteOrigin: string) => {
  if (
    request.headers.get("origin") !== siteOrigin ||
    request.headers.has("authorization")
  ) {
    return Option.some(new Response(null, { status: 403 }));
  }
  if (!isJson(request)) return Option.some(new Response(null, { status: 415 }));
  return Option.none<Response>();
};

/** The empty response a denied pass request answers with. */
export const browserPassDenialResponse = (
  reason: BrowserPassAccessDenied["reason"]
) =>
  new Response(null, {
    status: Match.value(reason).pipe(
      Match.when("passes-closed", () => 404),
      Match.when("unauthorized", () => 401),
      Match.when("unavailable", () => 503),
      Match.exhaustive
    ),
  });

/** Every answer to a pass request is private to its session. */
export const withoutStoring = (response: Response) => {
  const headers = new Headers(response.headers);
  headers.set("cache-control", "no-store");
  return new Response(response.body, { status: response.status, headers });
};

/**
 * Uses the live browser session on a pass request from `siteOrigin`, the
 * site's own public origin, once `refusedBrowserRequest` lets it through.
 */
export const serveBrowserPassRequest = Effect.fnUntraced(function* <E, R>(
  request: Request,
  siteOrigin: string,
  serve: (accountId: CustomerAccountId) => Effect.Effect<Response, E, R>
) {
  const refused = refusedBrowserRequest(request, siteOrigin);
  if (Option.isSome(refused)) return refused.value;
  return yield* requireBrowserPassCustomer.pipe(
    Effect.matchEffect({
      onFailure: ({ reason }) =>
        Effect.succeed(browserPassDenialResponse(reason)),
      onSuccess: serve,
    })
  );
}, Effect.map(withoutStoring));

type BrowserPassTool =
  | typeof getBrowserPassQuoteTool
  | (typeof browserPassTools)[number];
type BrowserPassToolServices = Effect.Services<
  ReturnType<BrowserPassTool["call"]>
>;

/** Serves the pass tools to the signed-in account a browser request carries. */
export const serveBrowserPassTools = (
  request: Request,
  accountId: CustomerAccountId
) =>
  serveBrowserAgentToolMcpRequest<BrowserPassToolServices>({
    tools: [getBrowserPassQuoteTool, ...browserPassTools],
    request,
  }).pipe(Effect.provideService(BrowserAgentAccount, accountId));

/**
 * The site's WebMCP server: the pass tools, called with the current browser
 * session. The remote MCP server uses OAuth instead.
 */
export const answerWebMcp = (request: Request, siteOrigin: string) =>
  serveBrowserPassRequest(request, siteOrigin, (accountId) =>
    serveBrowserPassTools(request, accountId)
  );

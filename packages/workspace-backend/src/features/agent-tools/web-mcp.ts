import type { CustomerAccountId } from "@deskohub/workspace-domain/features/account/customer-account";
import { Effect, Option } from "effect";
import { CurrentCustomerAccount } from "../account/backend/current-customer-account";
import { CoworkPassesReleaseGate } from "../passes/backend/cowork-passes-release-gate";
import { browserPassTools } from "./agent-pass-tools";
import { BrowserAgentAccount } from "./agent-tool-call-budget";
import { serveBrowserAgentToolMcpRequest } from "./agent-tool-mcp-handler";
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

/**
 * Uses the live browser session on a pass request from `siteOrigin`, the
 * site's own public origin, once `refusedBrowserRequest` lets it through.
 */
export const serveBrowserPassRequest = Effect.fnUntraced(
  function* <E, R>(
    request: Request,
    siteOrigin: string,
    serve: (accountId: CustomerAccountId) => Effect.Effect<Response, E, R>
  ) {
    const refused = refusedBrowserRequest(request, siteOrigin);
    if (Option.isSome(refused)) return refused.value;
    if (!(yield* CoworkPassesReleaseGate.isOpen))
      return new Response(null, { status: 404 });

    const account = yield* CurrentCustomerAccount;
    return yield* account.requireActive.pipe(
      Effect.map((session) => ({ accountId: session.accountId })),
      Effect.catchTag("CustomerAccountAccessError", ({ reason }) =>
        Effect.succeed(
          new Response(null, { status: reason === "unavailable" ? 503 : 401 })
        )
      ),
      Effect.flatMap((result) =>
        result instanceof Response
          ? Effect.succeed(result)
          : serve(result.accountId)
      )
    );
  },
  Effect.map((response) => {
    const headers = new Headers(response.headers);
    headers.set("cache-control", "no-store");
    return new Response(response.body, { status: response.status, headers });
  })
);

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

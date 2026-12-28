import { expect } from "bun:test";
import type { SupportedLocale } from "@deskohub/i18n/locale-registry";
import { agentToolErrorResultSchema } from "@deskohub/workspace-domain/features/agent-tools/agent-tool-error";
import {
  agentToolMoneySchema,
  toAgentToolMoney,
} from "@deskohub/workspace-domain/features/agent-tools/agent-tool-money";
import type { WorkspaceReservationId } from "@deskohub/workspace-domain/features/reservation/persistence-contracts";
import { reservationStatusPath } from "@deskohub/workspace-domain/features/reservation/routes";
import type { Money } from "@deskohub/workspace-domain/shared/money/money";

import { Effect, Predicate, Schema } from "effect";
import {
  authorizationQuery,
  makeAgent,
  makePkce,
  readConsentResponse,
  readCustomerConsents,
  readTokenResponse,
} from "@/features/account/backend/auth/customer-agent-oauth.test-utils";
import {
  createPreviewMcpFetch,
  previewMcpUrl,
  withPreviewMcpClient,
} from "./preview-public-discovery.test-utils";
import type { PreviewRoutes } from "./preview-routes.test-utils";

const readOnlyReservationScope = "reservations:read";

export type PreviewOAuthDiscovery = Awaited<
  ReturnType<PreviewRoutes["discovery"]>
>;
export type SyntheticPreviewOAuthAgent = ReturnType<typeof makeAgent>;

const reservationTimes = {
  starts_at: Schema.String,
  ends_at: Schema.String,
};
const decodeListMyReservations = Schema.decodeUnknownSync(
  Schema.Struct({
    current: Schema.Array(
      Schema.Struct({
        ...reservationTimes,
        order_id: Schema.String,
        family: Schema.Literal("cowork"),
        tier: Schema.Literal("open-space"),
        stay: Schema.Literal("day"),
        seats: Schema.Literal(1),
        status: Schema.Literal("confirmed"),
        party: Schema.Literal("own"),
      })
    ),
    past: Schema.Array(Schema.Unknown),
    unavailable: Schema.Array(Schema.Unknown),
  })
);

const decodeReservationStatus = Schema.decodeUnknownSync(
  Schema.Struct({
    ...reservationTimes,
    order_id: Schema.String,
    family: Schema.Literal("cowork"),
    status: Schema.Literal("fulfilled"),
    payment_status: Schema.Literal("paid"),
    fulfillment_status: Schema.Literal("fulfilled"),
    stay: Schema.Literal("day"),
    total: agentToolMoneySchema,
    status_url: Schema.String,
  })
);

const decodeAgentToolError = Schema.decodeUnknownSync(
  agentToolErrorResultSchema
);

let nextSyntheticClientIpOctet = 10;

const nextSyntheticClientIp = () => {
  const octet = nextSyntheticClientIpOctet++;
  return `198.51.100.${(octet % 240) + 1}`;
};

/** Serve only the synthetic clients registered by this booking journey. */
export const createPreviewMcpAgentRegistry = () => {
  const agents = new Map<string, SyntheticPreviewOAuthAgent>();
  return {
    register: (name: string) => {
      const agent = makeAgent(name);
      agents.set(agent.clientId, agent);
      return agent;
    },
    fetchClientMetadataResource: async (
      input: RequestInfo | URL,
      init?: RequestInit
    ) => {
      const request = new Request(input, init);
      const agent = agents.get(request.url);
      if (!agent || request.method !== "GET")
        throw new Error("Unexpected preview agent metadata request");
      return agent.clientMetadataTransport(request);
    },
  };
};

const expectReadOnlyToolCatalog = (
  tools: ReadonlyArray<{ readonly name: string }>
) => {
  const names = tools.map((tool) => tool.name);
  expect(names).toContain("list_my_reservations");
  expect(names).toContain("get_reservation_status");
  expect(names.some((name) => name.startsWith("admin_"))).toBe(false);
};

const assertToolCallSucceeded = (
  toolName: string,
  reply: {
    readonly isError?: boolean;
    readonly structuredContent?: unknown;
    readonly _meta?: unknown;
  }
) => {
  if (!reply.isError) return;
  if (reply.structuredContent !== undefined) {
    const code = decodeAgentToolError(reply.structuredContent).error.code;
    throw new Error(`${toolName} failed with ${code}`);
  }
  if (
    Predicate.isObject(reply._meta) &&
    "mcp/www_authenticate" in reply._meta
  ) {
    throw new Error(`${toolName} failed with oauth_challenge`);
  }
  throw new Error(`${toolName} failed with unknown_tool_error`);
};

interface CustomerConnection {
  readonly origin: string;
  readonly discovery: PreviewOAuthDiscovery;
  readonly routes: Pick<PreviewRoutes, "auth" | "mcp">;
  readonly cookie: string;
  readonly agent: SyntheticPreviewOAuthAgent;
}

const customerConsent = async ({
  routes,
  origin,
  cookie,
  agent,
}: CustomerConnection) => {
  const response = await routes.auth(
    new Request(new URL("/api/auth/oauth2/get-consents", origin), {
      headers: {
        cookie,
        origin,
        "x-vercel-forwarded-for": nextSyntheticClientIp(),
      },
    })
  );
  expect(response.status).toBe(200);
  const own = (await readCustomerConsents(response)).filter(
    (row) => row.clientId === agent.clientId
  );
  expect(own.length).toBeLessThanOrEqual(1);
  return own[0];
};

const answerConsent = async (
  { origin, discovery, routes, cookie, agent }: CustomerConnection,
  accept: boolean
) => {
  expect(discovery.resource).toBe(previewMcpUrl(origin).href);
  expect(new URL(discovery.authorizationEndpoint).origin).toBe(origin);
  expect(new URL(discovery.tokenEndpoint).origin).toBe(origin);

  const pkce = await makePkce();
  const state = crypto.randomUUID();
  const authorizeUrl = new URL(discovery.authorizationEndpoint);
  authorizeUrl.search = authorizationQuery({
    clientId: agent.clientId,
    redirectUri: agent.redirectUri,
    challenge: pkce.challenge,
    state,
    resource: discovery.resource,
    scope: readOnlyReservationScope,
  }).toString();

  const authorizeResponse = await routes.auth(
    new Request(authorizeUrl, {
      method: "GET",
      headers: {
        cookie,
        origin,
        "x-vercel-forwarded-for": nextSyntheticClientIp(),
      },
    })
  );
  expect(authorizeResponse.status).toBe(302);
  const consentLocation = authorizeResponse.headers.get("location");
  if (!consentLocation?.startsWith("/auth/consent?")) {
    throw new Error("Expected explicit OAuth consent redirect");
  }
  const consentPage = new URL(consentLocation, origin);
  expect(consentPage.pathname).toBe("/auth/consent");
  expect(consentPage.searchParams.get("client_id")).toBe(agent.clientId);
  expect(consentPage.searchParams.get("state")).toBe(state);
  expect(consentPage.searchParams.get("scope")).toBe(readOnlyReservationScope);
  expect(consentPage.searchParams.get("resource")).toBe(discovery.resource);
  expect(consentPage.searchParams.get("sig")).toBeTruthy();
  expect(consentPage.searchParams.get("exp")).toBeTruthy();

  const consentResponse = await routes.auth(
    new Request(new URL("/api/auth/oauth2/consent", origin), {
      method: "POST",
      headers: {
        cookie,
        origin,
        "content-type": "application/json",
        "x-vercel-forwarded-for": nextSyntheticClientIp(),
      },
      body: JSON.stringify({
        accept,
        ...(accept && { scope: readOnlyReservationScope }),
        oauth_query: consentPage.search.slice(1),
      }),
    })
  );
  expect(consentResponse.status).toBe(200);
  const consentResult = await readConsentResponse(consentResponse);
  expect(consentResult.redirect).toBe(true);
  const callback = new URL(consentResult.url);
  expect(`${callback.origin}${callback.pathname}`).toBe(agent.redirectUri);
  expect(callback.searchParams.get("state")).toBe(state);
  return { callback, pkce };
};

/** Exercise a customer's consent and reservation reads through one deployment.
 * Keep the issued access token inside the transport. */
export const connectReadOnlyCustomerMcp = (input: CustomerConnection) =>
  Effect.tryPromise(async () => {
    const { origin, discovery, routes, agent } = input;
    const denied = await answerConsent(input, false);
    expect(denied.callback.searchParams.get("error")).toBe("access_denied");
    expect(denied.callback.searchParams.has("code")).toBe(false);
    expect((await customerConsent(input)) === undefined).toBe(true);

    const { callback, pkce } = await answerConsent(input, true);
    expect(callback.searchParams.get("iss")).toBe(discovery.issuer);
    expect(callback.searchParams.has("error")).toBe(false);
    const code = callback.searchParams.get("code");
    if (!code) {
      throw new Error("Expected OAuth authorization code after consent");
    }

    const consent = await customerConsent(input);
    if (!consent) throw new Error("Missing customer consent");
    expect(consent.scopes).toEqual([readOnlyReservationScope]);

    const tokenResponse = await routes.auth(
      new Request(discovery.tokenEndpoint, {
        method: "POST",
        headers: {
          "content-type": "application/x-www-form-urlencoded",
          "x-vercel-forwarded-for": nextSyntheticClientIp(),
        },
        body: new URLSearchParams({
          grant_type: "authorization_code",
          client_id: agent.clientId,
          code,
          code_verifier: pkce.verifier,
          redirect_uri: agent.redirectUri,
          resource: discovery.resource,
        }).toString(),
      })
    );
    expect(tokenResponse.status).toBe(200);
    const tokens = await readTokenResponse(tokenResponse);
    expect(tokens.token_type.toLowerCase()).toBe("bearer");
    expect(tokens.access_token.length).toBeGreaterThan(0);
    expect(tokens.access_token.includes(".")).toBe(false);
    expect(tokens.expires_in).toBeGreaterThan(0);
    expect(tokens.scope).toBe(readOnlyReservationScope);
    expect(tokens.refresh_token === undefined).toBe(true);

    expect(agent.metadataRequests).toContain(agent.clientId);
    const fetchMcp = createPreviewMcpFetch(origin, (request) => {
      const headers = new Headers(request.headers);
      headers.set("authorization", `Bearer ${tokens.access_token}`);
      return routes.mcp(new Request(request, { headers }));
    });

    const callTool = (name: string, send = fetchMcp) =>
      send(previewMcpUrl(origin), {
        method: "POST",
        headers: {
          "content-type": "application/json",
          accept: "application/json, text/event-stream",
        },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 1,
          method: "tools/call",
          params: { name, arguments: {} },
        }),
      });
    const withoutGrant = await callTool(
      "list_my_reservations",
      createPreviewMcpFetch(origin, routes.mcp)
    );
    expect(withoutGrant.status).toBe(401);
    await withoutGrant.arrayBuffer();

    return {
      disconnect: () =>
        Effect.tryPromise(async () => {
          const result = await routes.auth(
            new Request(new URL("/api/auth/oauth2/delete-consent", origin), {
              method: "POST",
              headers: {
                cookie: input.cookie,
                origin,
                "content-type": "application/json",
                "x-vercel-forwarded-for": nextSyntheticClientIp(),
              },
              body: JSON.stringify({ id: consent.id }),
            })
          );
          expect(result.status).toBe(200);
          expect((await customerConsent(input)) === undefined).toBe(true);
          const response = await callTool("list_my_reservations");
          expect(response.status).toBe(401);
        }),
      expectReservations: (expected: {
        readonly orderId: WorkspaceReservationId;
        readonly locale: SupportedLocale;
        readonly booking?: {
          readonly expectedPrice: Money;
          readonly interval: {
            readonly start: Temporal.Instant;
            readonly end: Temporal.Instant;
          };
        };
      }) =>
        withPreviewMcpClient(origin, fetchMcp, async (mcpClient, signal) => {
          const { orderId, locale, booking } = expected;
          const serverVersion = mcpClient.getServerVersion();
          expect(serverVersion?.name).toBe("dh-workspace");
          expect(serverVersion?.websiteUrl).toBe(origin);
          const { tools } = await mcpClient.listTools({}, { signal });
          expectReadOnlyToolCatalog(tools);

          const listReply = await mcpClient.callTool(
            { name: "list_my_reservations", arguments: { locale } },
            { signal }
          );
          assertToolCallSucceeded("list_my_reservations", listReply);
          const list = decodeListMyReservations(listReply.structuredContent);
          expect(list.past).toEqual([]);
          expect(list.unavailable).toEqual([]);

          const statusReply = await mcpClient.callTool(
            {
              name: "get_reservation_status",
              arguments: { order_id: orderId, locale },
            },
            { signal }
          );
          if (!booking) {
            expect(list.current).toEqual([]);
            expect(statusReply.isError).toBe(true);
            const refusal = decodeAgentToolError(statusReply.structuredContent);
            expect(refusal.error.code).toBe("reservation_not_found");
            return;
          }
          assertToolCallSucceeded("get_reservation_status", statusReply);
          const status = decodeReservationStatus(statusReply.structuredContent);
          expect(list.current).toHaveLength(1);
          const [reservation] = list.current;
          if (!reservation) throw new Error("Missing cowork reservation");
          for (const observed of [reservation, status]) {
            expect(observed.order_id).toBe(orderId);
            expect(
              booking.interval.start.equals(
                Temporal.Instant.from(observed.starts_at)
              )
            ).toBe(true);
            expect(
              booking.interval.end.equals(
                Temporal.Instant.from(observed.ends_at)
              )
            ).toBe(true);
          }
          expect(status.total).toEqual(toAgentToolMoney(booking.expectedPrice));
          expect(status.status_url).toBe(
            new URL(
              `${reservationStatusPath}/${encodeURIComponent(orderId)}`,
              origin
            ).href
          );
        }),
      expectWriteToolRefused: () =>
        Effect.tryPromise(async () => {
          const response = await callTool("start_reservation");
          expect(response.status).toBe(403);
          const challenge = response.headers.get("www-authenticate") ?? "";
          expect(challenge).toContain('error="insufficient_scope"');
          expect(challenge).toContain('scope="reservations:create"');
        }),
    };
  });

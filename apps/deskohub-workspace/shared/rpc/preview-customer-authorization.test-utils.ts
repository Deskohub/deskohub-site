import { expect } from "bun:test";
import {
  type CustomerAgentScope,
  customerPassesAgentScope,
} from "@deskohub/workspace-domain/features/account/agent-scopes";
import { agentToolErrorResultSchema } from "@deskohub/workspace-domain/features/agent-tools/agent-tool-error";
import type { Client } from "@modelcontextprotocol/client";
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
} from "./preview-mcp-client.test-utils";
import type { PreviewRoutes } from "./preview-routes.test-utils";

export type PreviewOAuthDiscovery = Awaited<
  ReturnType<PreviewRoutes["discovery"]>
>;
export type SyntheticPreviewOAuthAgent = ReturnType<typeof makeAgent>;

export interface CustomerConnection {
  readonly origin: string;
  readonly discovery: PreviewOAuthDiscovery;
  readonly routes: Pick<PreviewRoutes, "auth" | "mcp">;
  readonly cookie: string;
  readonly agent: SyntheticPreviewOAuthAgent;
}

export const decodeAgentToolError = Schema.decodeUnknownSync(
  agentToolErrorResultSchema
);

let nextSyntheticClientIpOctet = 10;

const nextSyntheticClientIp = () => {
  const octet = nextSyntheticClientIpOctet++;
  return `198.51.100.${(octet % 240) + 1}`;
};

/** Serve only the synthetic clients registered by this preview journey. */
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

export const assertToolCallSucceeded = (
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

const sendToolCall = (
  origin: string,
  send: ReturnType<typeof createPreviewMcpFetch>,
  name: string,
  args: Schema.JsonObject = {}
) =>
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
      params: { name, arguments: args },
    }),
  });

const customerConsentFor = async (
  sendAuth: PreviewRoutes["auth"],
  origin: string,
  agent: SyntheticPreviewOAuthAgent,
  cookie?: string
) => {
  const response = await sendAuth(
    new Request(new URL("/api/auth/oauth2/get-consents", origin), {
      headers: {
        ...(cookie && { cookie }),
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

const assertDiscoveryHost = (
  origin: string,
  discovery: PreviewOAuthDiscovery
) => {
  expect(discovery.resource).toBe(previewMcpUrl(origin).href);
  expect(new URL(discovery.authorizationEndpoint).origin).toBe(origin);
  expect(new URL(discovery.tokenEndpoint).origin).toBe(origin);
};

const requestAuthorization = async (
  input: {
    readonly origin: string;
    readonly discovery: PreviewOAuthDiscovery;
    readonly sendAuth: PreviewRoutes["auth"];
    readonly agent: SyntheticPreviewOAuthAgent;
    readonly cookie?: string;
  },
  scope?: CustomerAgentScope
) => {
  assertDiscoveryHost(input.origin, input.discovery);
  const pkce = await makePkce();
  const state = crypto.randomUUID();
  const authorizeUrl = new URL(input.discovery.authorizationEndpoint);
  authorizeUrl.search = authorizationQuery({
    clientId: input.agent.clientId,
    redirectUri: input.agent.redirectUri,
    challenge: pkce.challenge,
    state,
    resource: input.discovery.resource,
    ...(scope && { scope }),
  }).toString();

  const response = await input.sendAuth(
    new Request(authorizeUrl, {
      method: "GET",
      headers: {
        ...(input.cookie && { cookie: input.cookie }),
        origin: input.origin,
        "x-vercel-forwarded-for": nextSyntheticClientIp(),
      },
    })
  );
  return { response, pkce, state };
};

const readConsentRedirect = (
  origin: string,
  discovery: PreviewOAuthDiscovery,
  agent: SyntheticPreviewOAuthAgent,
  state: string,
  response: Response
) => {
  expect(response.status).toBe(302);
  const consentLocation = response.headers.get("location");
  if (!consentLocation?.startsWith("/auth/consent?")) {
    throw new Error("Expected explicit OAuth consent redirect");
  }
  const consentPage = new URL(consentLocation, origin);
  expect(consentPage.pathname).toBe("/auth/consent");
  expect(consentPage.searchParams.get("client_id")).toBe(agent.clientId);
  expect(consentPage.searchParams.get("state")).toBe(state);
  expect(consentPage.searchParams.get("resource")).toBe(discovery.resource);
  expect(consentPage.searchParams.get("sig")).toBeTruthy();
  expect(consentPage.searchParams.get("exp")).toBeTruthy();
  return consentPage;
};

const answerConsent = async (
  input: CustomerConnection,
  scope: CustomerAgentScope,
  accept: boolean
) => {
  const { response, pkce, state } = await requestAuthorization(
    {
      origin: input.origin,
      discovery: input.discovery,
      sendAuth: input.routes.auth,
      agent: input.agent,
      cookie: input.cookie,
    },
    scope
  );
  const consentPage = readConsentRedirect(
    input.origin,
    input.discovery,
    input.agent,
    state,
    response
  );
  expect(consentPage.searchParams.get("scope")).toBe(scope);

  const consentResponse = await input.routes.auth(
    new Request(new URL("/api/auth/oauth2/consent", input.origin), {
      method: "POST",
      headers: {
        cookie: input.cookie,
        origin: input.origin,
        "content-type": "application/json",
        "x-vercel-forwarded-for": nextSyntheticClientIp(),
      },
      body: JSON.stringify({
        accept,
        ...(accept && { scope }),
        oauth_query: consentPage.search.slice(1),
      }),
    })
  );
  expect(consentResponse.status).toBe(200);
  const consentResult = await readConsentResponse(consentResponse);
  expect(consentResult.redirect).toBe(true);
  const callback = new URL(consentResult.url);
  expect(`${callback.origin}${callback.pathname}`).toBe(
    input.agent.redirectUri
  );
  expect(callback.searchParams.get("state")).toBe(state);
  return { callback, pkce };
};

/** Prove that omitting scope never auto-requests pass access. */
export const expectOmittedScopeExcludesPasses = (input: CustomerConnection) =>
  Effect.tryPromise(async () => {
    const { response, state } = await requestAuthorization({
      origin: input.origin,
      discovery: input.discovery,
      sendAuth: input.routes.auth,
      agent: input.agent,
      cookie: input.cookie,
    });
    const consentPage = readConsentRedirect(
      input.origin,
      input.discovery,
      input.agent,
      state,
      response
    );
    const defaultScopes = (consentPage.searchParams.get("scope") ?? "")
      .split(" ")
      .filter((entry) => entry.length > 0);
    expect(defaultScopes.length).toBeGreaterThan(0);
    expect(defaultScopes).not.toContain(customerPassesAgentScope);
    expect(
      (await customerConsentFor(
        input.routes.auth,
        input.origin,
        input.agent,
        input.cookie
      )) === undefined
    ).toBe(true);
  });

/** Prove that a foreign preview session cannot inspect consents, authorize, or submit consent. */
export const expectForeignOAuthSessionRejected = (input: {
  readonly origin: string;
  readonly discovery: PreviewOAuthDiscovery;
  readonly ownerAuth: PreviewRoutes["auth"];
  readonly foreignAuth: PreviewRoutes["auth"];
  readonly agent: SyntheticPreviewOAuthAgent;
  readonly scope: CustomerAgentScope;
}) =>
  Effect.tryPromise(async () => {
    const consents = await input.foreignAuth(
      new Request(new URL("/api/auth/oauth2/get-consents", input.origin), {
        headers: {
          origin: input.origin,
          "x-vercel-forwarded-for": nextSyntheticClientIp(),
        },
      })
    );
    expect(consents.status).toBe(401);
    await consents.arrayBuffer();

    const { response: foreignAuthorize } = await requestAuthorization(
      {
        origin: input.origin,
        discovery: input.discovery,
        sendAuth: input.foreignAuth,
        agent: input.agent,
      },
      input.scope
    );
    expect(foreignAuthorize.status).toBe(302);
    const loginLocation = foreignAuthorize.headers.get("location") ?? "";
    expect(loginLocation.startsWith("/auth/connect?")).toBe(true);
    await foreignAuthorize.arrayBuffer();

    const { response: ownerAuthorize, state } = await requestAuthorization(
      {
        origin: input.origin,
        discovery: input.discovery,
        sendAuth: input.ownerAuth,
        agent: input.agent,
      },
      input.scope
    );
    const consentPage = readConsentRedirect(
      input.origin,
      input.discovery,
      input.agent,
      state,
      ownerAuthorize
    );

    const foreignConsent = await input.foreignAuth(
      new Request(new URL("/api/auth/oauth2/consent", input.origin), {
        method: "POST",
        headers: {
          origin: input.origin,
          "content-type": "application/json",
          "x-vercel-forwarded-for": nextSyntheticClientIp(),
        },
        body: JSON.stringify({
          accept: true,
          scope: input.scope,
          oauth_query: consentPage.search.slice(1),
        }),
      })
    );
    expect(foreignConsent.status).toBe(401);
    await foreignConsent.arrayBuffer();

    expect(
      (await customerConsentFor(input.ownerAuth, input.origin, input.agent)) ===
        undefined
    ).toBe(true);
  });

/**
 * Exercise a customer's real OAuth 2.1 denial, explicit consent grant, and
 * PKCE token exchange for one minimal scope. Keep the issued access token
 * inside the transport closure.
 */
export const authorizeCustomerMcp = (
  input: CustomerConnection & {
    readonly scope: CustomerAgentScope;
    readonly probeTool: string;
  }
) =>
  Effect.tryPromise(async () => {
    const { origin, discovery, routes, agent, scope, probeTool } = input;
    const denied = await answerConsent(input, scope, false);
    expect(denied.callback.searchParams.get("error")).toBe("access_denied");
    expect(denied.callback.searchParams.has("code")).toBe(false);
    expect(
      (await customerConsentFor(routes.auth, origin, agent, input.cookie)) ===
        undefined
    ).toBe(true);

    const { callback, pkce } = await answerConsent(input, scope, true);
    expect(callback.searchParams.get("iss")).toBe(discovery.issuer);
    expect(callback.searchParams.has("error")).toBe(false);
    const code = callback.searchParams.get("code");
    if (!code) {
      throw new Error("Expected OAuth authorization code after consent");
    }

    const consent = await customerConsentFor(
      routes.auth,
      origin,
      agent,
      input.cookie
    );
    if (!consent) throw new Error("Missing customer consent");
    expect(consent.scopes).toEqual([scope]);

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
    expect(tokens.scope).toBe(scope);
    expect(tokens.refresh_token === undefined).toBe(true);

    expect(agent.metadataRequests).toContain(agent.clientId);
    const fetchMcp = createPreviewMcpFetch(origin, (request) => {
      const headers = new Headers(request.headers);
      headers.set("authorization", `Bearer ${tokens.access_token}`);
      return routes.mcp(new Request(request, { headers }));
    });
    const anonymousMcp = createPreviewMcpFetch(origin, routes.mcp);

    const withoutGrant = await sendToolCall(origin, anonymousMcp, probeTool);
    expect(withoutGrant.status).toBe(401);
    const missingTokenChallenge =
      withoutGrant.headers.get("www-authenticate") ?? "";
    expect(missingTokenChallenge).toContain(
      `resource_metadata="${origin}/.well-known/oauth-protected-resource/api/mcp"`
    );
    expect(missingTokenChallenge).toContain(`scope="${scope}"`);
    await withoutGrant.arrayBuffer();

    const expectToolChallenge = (
      name: string,
      expected: {
        readonly status: 401 | 403;
        readonly error?: string;
        readonly scope?: CustomerAgentScope;
        readonly unauthenticated?: boolean;
      },
      args: Schema.JsonObject = {}
    ) =>
      Effect.tryPromise(async () => {
        const response = await sendToolCall(
          origin,
          expected.unauthenticated ? anonymousMcp : fetchMcp,
          name,
          args
        );
        expect(response.status).toBe(expected.status);
        const challenge = response.headers.get("www-authenticate") ?? "";
        if (expected.error) {
          expect(challenge).toContain(`error="${expected.error}"`);
        }
        if (expected.scope) {
          expect(challenge).toContain(`scope="${expected.scope}"`);
        }
        await response.arrayBuffer();
      });

    return {
      withClient: <A>(
        run: (mcpClient: Client, signal: AbortSignal) => Promise<A>
      ) => withPreviewMcpClient(origin, fetchMcp, run),
      expectToolChallenge,
      expectForeignMcpRejected: (
        targetOrigin: string,
        targetMcp: PreviewRoutes["mcp"],
        toolName: string
      ) =>
        Effect.tryPromise(async () => {
          const foreignFetch = createPreviewMcpFetch(
            targetOrigin,
            (request) => {
              const headers = new Headers(request.headers);
              headers.set("authorization", `Bearer ${tokens.access_token}`);
              return targetMcp(new Request(request, { headers }));
            }
          );
          const response = await sendToolCall(
            targetOrigin,
            foreignFetch,
            toolName
          );
          expect(response.status).toBe(401);
          const challenge = response.headers.get("www-authenticate") ?? "";
          expect(challenge).toContain('error="invalid_token"');
          await response.arrayBuffer();
        }),
      expectDisconnectRefused: (otherAuth: PreviewRoutes["auth"]) =>
        Effect.tryPromise(async () => {
          const result = await otherAuth(
            new Request(new URL("/api/auth/oauth2/delete-consent", origin), {
              method: "POST",
              headers: {
                origin,
                "content-type": "application/json",
                "x-vercel-forwarded-for": nextSyntheticClientIp(),
              },
              body: JSON.stringify({ id: consent.id }),
            })
          );
          expect(result.status).toBe(401);
          await result.arrayBuffer();
          expect(
            await customerConsentFor(routes.auth, origin, agent, input.cookie)
          ).toMatchObject({ id: consent.id, scopes: [scope] });
        }),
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
          expect(
            (await customerConsentFor(
              routes.auth,
              origin,
              agent,
              input.cookie
            )) === undefined
          ).toBe(true);
          const response = await sendToolCall(origin, fetchMcp, probeTool);
          expect(response.status).toBe(401);
          const challenge = response.headers.get("www-authenticate") ?? "";
          expect(challenge).toContain('error="invalid_token"');
          await response.arrayBuffer();
        }),
    };
  });

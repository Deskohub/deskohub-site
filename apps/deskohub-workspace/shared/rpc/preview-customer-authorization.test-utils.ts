import { expect } from "bun:test";
import {
  type AgentScope,
  administrationAgentScope,
  type CustomerAgentScope,
  customerPassesAgentScope,
} from "@deskohub/workspace-domain/features/account/agent-scopes";
import { agentToolErrorResultSchema } from "@deskohub/workspace-domain/features/agent-tools/agent-tool-error";
import type { Client } from "@modelcontextprotocol/client";
import { Array as Arr, Effect, Predicate, Schema } from "effect";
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
  readonly cookie?: string;
  readonly sessionAuth?: PreviewRoutes["auth"];
  readonly agent: SyntheticPreviewOAuthAgent;
}

export const decodeAgentToolError = Schema.decodeUnknownSync(
  agentToolErrorResultSchema
);

const decodeOAuthError = Schema.decodeUnknownSync(
  Schema.Struct({
    error: Schema.String,
  })
);

let nextSyntheticClientIpOctet = 10;

const nextSyntheticClientIp = () => {
  const octet = nextSyntheticClientIpOctet++;
  return `198.51.100.${(octet % 240) + 1}`;
};

const formatScopeValue = (
  scope?: AgentScope | ReadonlyArray<AgentScope>
): string | undefined => {
  if (scope === undefined) return undefined;
  return Arr.ensure(scope).join(" ");
};

const sortedScopeList = (value: string | undefined) =>
  (value ?? "")
    .split(" ")
    .filter((entry) => entry.length > 0)
    .sort();

const resolveSessionAuth = (input: {
  readonly routes: Pick<PreviewRoutes, "auth">;
  readonly cookie?: string;
  readonly sessionAuth?: PreviewRoutes["auth"];
}): PreviewRoutes["auth"] => {
  if (input.sessionAuth) return input.sessionAuth;
  return (request: Request) => {
    if (!input.cookie) return input.routes.auth(request);
    const headers = new Headers(request.headers);
    headers.set("cookie", input.cookie);
    return input.routes.auth(new Request(request, { headers }));
  };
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
  scope?: AgentScope | ReadonlyArray<AgentScope>
) => {
  assertDiscoveryHost(input.origin, input.discovery);
  const pkce = await makePkce();
  const state = crypto.randomUUID();
  const scopeValue = formatScopeValue(scope);
  const authorizeUrl = new URL(input.discovery.authorizationEndpoint);
  authorizeUrl.search = authorizationQuery({
    clientId: input.agent.clientId,
    redirectUri: input.agent.redirectUri,
    challenge: pkce.challenge,
    state,
    resource: input.discovery.resource,
    ...(scopeValue && { scope: scopeValue }),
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
  requestedScopes: ReadonlyArray<AgentScope>,
  grantedScopes: ReadonlyArray<AgentScope>,
  accept: boolean,
  onConsentPage?: (consentPage: URL) => Promise<void>
) => {
  const sessionAuth = resolveSessionAuth(input);
  const requestedScope = requestedScopes.join(" ");
  const grantedScope = grantedScopes.join(" ");
  const { response, pkce, state } = await requestAuthorization(
    {
      origin: input.origin,
      discovery: input.discovery,
      sendAuth: sessionAuth,
      agent: input.agent,
    },
    requestedScopes
  );
  const consentPage = readConsentRedirect(
    input.origin,
    input.discovery,
    input.agent,
    state,
    response
  );
  expect(consentPage.searchParams.get("scope")).toBe(requestedScope);
  if (onConsentPage) {
    await onConsentPage(consentPage);
  }

  const consentResponse = await sessionAuth(
    new Request(new URL("/api/auth/oauth2/consent", input.origin), {
      method: "POST",
      headers: {
        origin: input.origin,
        "content-type": "application/json",
        "x-vercel-forwarded-for": nextSyntheticClientIp(),
      },
      body: JSON.stringify({
        accept,
        ...(accept && { scope: grantedScope }),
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

/** Prove that an unauthorized or scopeless consent submission is refused without storing consent. */
export const expectConsentRefused = (input: {
  readonly origin: string;
  readonly sessionAuth: PreviewRoutes["auth"];
  readonly agent: SyntheticPreviewOAuthAgent;
  readonly consentPage: URL;
  readonly scope?: string;
  readonly expectedStatus: 400 | 403;
  readonly expectedError: string;
}) =>
  Effect.tryPromise(async () => {
    const response = await input.sessionAuth(
      new Request(new URL("/api/auth/oauth2/consent", input.origin), {
        method: "POST",
        headers: {
          origin: input.origin,
          "content-type": "application/json",
          "x-vercel-forwarded-for": nextSyntheticClientIp(),
        },
        body: JSON.stringify({
          accept: true,
          ...(input.scope !== undefined && { scope: input.scope }),
          oauth_query: input.consentPage.search.slice(1),
        }),
      })
    );
    expect(response.status).toBe(input.expectedStatus);
    const body = decodeOAuthError(await response.json());
    expect(body.error).toBe(input.expectedError);
    expect(
      (await customerConsentFor(
        input.sessionAuth,
        input.origin,
        input.agent
      )) === undefined
    ).toBe(true);
  });

/** Prove that a browser cookie alone on /api/mcp exposes no admin tools and does not authenticate MCP. */
export const expectBrowserCookieMcpRefusesAdmin = (input: {
  readonly origin: string;
  readonly mcp: PreviewRoutes["mcp"];
  readonly adminToolName: string;
  readonly customerProbeTool: string;
  readonly customerProbeScope: CustomerAgentScope;
}) =>
  Effect.tryPromise(async () => {
    const fetchMcp = createPreviewMcpFetch(input.origin, input.mcp);
    await Effect.runPromise(
      withPreviewMcpClient(
        input.origin,
        fetchMcp,
        async (mcpClient, signal) => {
          const { tools } = await mcpClient.listTools({}, { signal });
          expect(tools.length).toBeGreaterThan(0);
          expect(tools.some((tool) => tool.name.startsWith("admin_"))).toBe(
            false
          );
          let failed: unknown;
          try {
            await mcpClient.callTool(
              { name: input.adminToolName, arguments: {} },
              { signal }
            );
          } catch (cause) {
            failed = cause;
          }
          expect(failed).toMatchObject({ code: -32602 });
        }
      )
    );

    const adminReply = await sendToolCall(
      input.origin,
      fetchMcp,
      input.adminToolName
    );
    expect(adminReply.headers.get("www-authenticate") ?? "").not.toContain(
      administrationAgentScope
    );
    await adminReply.arrayBuffer();

    const customerReply = await sendToolCall(
      input.origin,
      fetchMcp,
      input.customerProbeTool
    );
    expect(customerReply.status).toBe(401);
    const challenge = customerReply.headers.get("www-authenticate") ?? "";
    expect(challenge).toContain(`scope="${input.customerProbeScope}"`);
    expect(challenge).not.toContain(administrationAgentScope);
    await customerReply.arrayBuffer();
  });

/** Prove that omitting scope never auto-requests pass access. */
export const expectOmittedScopeExcludesPasses = (input: CustomerConnection) =>
  Effect.tryPromise(async () => {
    const sessionAuth = resolveSessionAuth(input);
    const { response, state } = await requestAuthorization({
      origin: input.origin,
      discovery: input.discovery,
      sendAuth: sessionAuth,
      agent: input.agent,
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
      (await customerConsentFor(sessionAuth, input.origin, input.agent)) ===
        undefined
    ).toBe(true);
  });

/** Prove that a foreign preview session cannot inspect consents, authorize, or submit consent. */
export const expectForeignOAuthSessionRejected = (input: {
  readonly origin: string;
  readonly discovery: PreviewOAuthDiscovery;
  readonly ownerAuth: PreviewRoutes["auth"];
  readonly foreignAuth: PreviewRoutes["auth"];
  readonly agent: SyntheticPreviewOAuthAgent;
  readonly scope: AgentScope | ReadonlyArray<AgentScope>;
}) =>
  Effect.tryPromise(async () => {
    const scopeValue = formatScopeValue(input.scope);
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
          scope: scopeValue,
          oauth_query: consentPage.search.slice(1),
        }),
      })
    );
    expect(foreignConsent.status).toBe(
      sortedScopeList(scopeValue).includes(administrationAgentScope) ? 403 : 401
    );
    await foreignConsent.arrayBuffer();

    expect(
      (await customerConsentFor(input.ownerAuth, input.origin, input.agent)) ===
        undefined
    ).toBe(true);
  });

/**
 * Exercise an account's real OAuth 2.1 denial, explicit consent grant, and
 * PKCE token exchange for one or more scopes. Keep the issued access token
 * inside the transport closure.
 */
export const authorizeAgentMcp = (
  input: CustomerConnection & {
    readonly requestedScopes: readonly [AgentScope, ...AgentScope[]];
    readonly grantedScopes?: readonly [AgentScope, ...AgentScope[]];
    readonly probeTool: string;
    readonly challengeScope: CustomerAgentScope;
    readonly onConsentPage?: (consentPage: URL) => Promise<void>;
  }
) =>
  Effect.tryPromise(async () => {
    const {
      origin,
      discovery,
      routes,
      agent,
      requestedScopes,
      probeTool,
      challengeScope,
      onConsentPage,
    } = input;
    const sessionAuth = resolveSessionAuth(input);
    const grantedScopes = input.grantedScopes ?? requestedScopes;
    const expectedScopes = [...grantedScopes].sort();

    const denied = await answerConsent(
      input,
      requestedScopes,
      grantedScopes,
      false
    );
    expect(denied.callback.searchParams.get("error")).toBe("access_denied");
    expect(denied.callback.searchParams.has("code")).toBe(false);
    expect(
      (await customerConsentFor(sessionAuth, origin, agent)) === undefined
    ).toBe(true);

    const { callback, pkce } = await answerConsent(
      input,
      requestedScopes,
      grantedScopes,
      true,
      onConsentPage
    );
    expect(callback.searchParams.get("iss")).toBe(discovery.issuer);
    expect(callback.searchParams.has("error")).toBe(false);
    const code = callback.searchParams.get("code");
    if (!code) {
      throw new Error("Expected OAuth authorization code after consent");
    }

    const consent = await customerConsentFor(sessionAuth, origin, agent);
    if (!consent) throw new Error("Missing customer consent");
    expect([...consent.scopes].sort()).toEqual(expectedScopes);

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
    expect(sortedScopeList(tokens.scope)).toEqual(expectedScopes);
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
    expect(missingTokenChallenge).toContain(`scope="${challengeScope}"`);
    expect(missingTokenChallenge).not.toContain(administrationAgentScope);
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
        expect(challenge).not.toContain(administrationAgentScope);
        await response.arrayBuffer();
      });

    const expectUnknownTool = (name: string, args: Schema.JsonObject = {}) =>
      Effect.tryPromise(async () => {
        await Effect.runPromise(
          withPreviewMcpClient(origin, fetchMcp, async (mcpClient, signal) => {
            let failed: unknown;
            try {
              await mcpClient.callTool({ name, arguments: args }, { signal });
            } catch (cause) {
              failed = cause;
            }
            expect(failed).toMatchObject({ code: -32602 });
            expect(
              failed instanceof Error && failed.message.includes(name)
            ).toBe(true);
          })
        );
        const raw = await sendToolCall(origin, fetchMcp, name, args);
        expect(raw.headers.get("www-authenticate") ?? "").not.toContain(
          administrationAgentScope
        );
        await raw.arrayBuffer();
      });

    return {
      withClient: <A>(
        run: (mcpClient: Client, signal: AbortSignal) => Promise<A>
      ) => withPreviewMcpClient(origin, fetchMcp, run),
      expectToolChallenge,
      expectUnknownTool,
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
          expect(challenge).not.toContain(administrationAgentScope);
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
          const current = await customerConsentFor(sessionAuth, origin, agent);
          expect(current?.id).toBe(consent.id);
          expect([...(current?.scopes ?? [])].sort()).toEqual(expectedScopes);
        }),
      disconnect: () =>
        Effect.tryPromise(async () => {
          const result = await sessionAuth(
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
          expect(result.status).toBe(200);
          expect(
            (await customerConsentFor(sessionAuth, origin, agent)) === undefined
          ).toBe(true);
          const response = await sendToolCall(origin, fetchMcp, probeTool);
          expect(response.status).toBe(401);
          const challenge = response.headers.get("www-authenticate") ?? "";
          expect(challenge).toContain('error="invalid_token"');
          await response.arrayBuffer();
        }),
    };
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
  authorizeAgentMcp({
    ...input,
    requestedScopes: [input.scope],
    challengeScope: input.scope,
  });

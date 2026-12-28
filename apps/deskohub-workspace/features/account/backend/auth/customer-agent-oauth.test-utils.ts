import { Option, Schema } from "effect";

export const CLIENT_NAME = "Example Agent";

/** A synthetic agent that publishes its Client ID Metadata Document. */
export const makeAgent = (clientName = CLIENT_NAME) => {
  const base = `https://client.example/${crypto.randomUUID()}`;
  const clientId = `${base}/oauth-client.json`;
  const redirectUri = `${base}/callback`;
  const metadataRequests: string[] = [];
  const document = {
    client_id: clientId,
    client_name: clientName,
    redirect_uris: [redirectUri],
    token_endpoint_auth_method: "none",
    grant_types: ["authorization_code", "refresh_token"],
    response_types: ["code"],
  };
  const clientMetadataTransport = async (input: RequestInfo | URL) => {
    const url = input instanceof Request ? input.url : String(input);
    metadataRequests.push(url);
    return url === clientId
      ? Response.json(document, {
          headers: { "cache-control": "max-age=300" },
        })
      : new Response("not found", { status: 404 });
  };
  return {
    clientId,
    redirectUri,
    document,
    metadataRequests,
    clientMetadataTransport,
  };
};

/** PKCE S256: a random verifier and its challenge. */
export const makePkce = async () => {
  const verifier = Buffer.from(
    crypto.getRandomValues(new Uint8Array(32))
  ).toString("base64url");
  const challenge = Buffer.from(
    await crypto.subtle.digest("SHA-256", new TextEncoder().encode(verifier))
  ).toString("base64url");
  return { verifier, challenge };
};

/** A malformed OAuth reply may contain credentials, including in its URL. */
const oauthResponse = <A>(schema: Schema.Decoder<A>) => {
  const decode = Schema.decodeUnknownOption(schema);
  return async (response: Response) => {
    const data: unknown = await response.json().catch(() => undefined);
    return Option.getOrThrowWith(
      decode(data),
      () => new Error("Invalid OAuth response")
    );
  };
};

export const readConsentResponse = oauthResponse(
  Schema.Struct({ redirect: Schema.Boolean, url: Schema.String })
);

export const readCustomerConsents = oauthResponse(
  Schema.Array(
    Schema.Struct({
      id: Schema.String,
      clientId: Schema.String,
      scopes: Schema.Array(Schema.String),
    })
  )
);

// Replay checks compare the whole response except for the remaining lifetime.
const tokenResponseSchema = Schema.StructWithRest(
  Schema.Struct({
    access_token: Schema.String,
    refresh_token: Schema.optionalKey(Schema.String),
    token_type: Schema.String,
    expires_in: Schema.Finite,
    expires_at: Schema.optionalKey(Schema.Finite),
    scope: Schema.optionalKey(Schema.String),
  }),
  [Schema.Record(Schema.String, Schema.Unknown)]
);
export type TokenResponse = typeof tokenResponseSchema.Type;

export const readTokenResponse = oauthResponse(tokenResponseSchema);

export interface AuthorizationRequest {
  readonly clientId: string;
  readonly redirectUri: string;
  readonly challenge: string;
  readonly state: string;
  readonly scope?: string;
  readonly prompt?: string;
  readonly resource?: string;
}

export const authorizationQuery = (
  authorization: AuthorizationRequest & { readonly resource: string }
) => {
  const query = new URLSearchParams({
    response_type: "code",
    client_id: authorization.clientId,
    redirect_uri: authorization.redirectUri,
    state: authorization.state,
    code_challenge: authorization.challenge,
    code_challenge_method: "S256",
    resource: authorization.resource,
  });
  if (authorization.scope) query.set("scope", authorization.scope);
  if (authorization.prompt) query.set("prompt", authorization.prompt);
  return query;
};

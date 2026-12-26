import { Schema } from "effect";
import { Rpc, RpcGroup } from "effect/rpc";
import { CallerContext } from "./caller";

export const authGatewayScreeningHeader = "x-deskohub-auth-screening";
export const authGatewayPasskeyGateHeader = "x-deskohub-auth-passkey-gate";
export const authGatewaySignInCodeGateHeader =
  "x-deskohub-auth-sign-in-code-gate";

/** Better Auth request bodies are capped at 256 KiB, below the 16 MiB RPC frame cap. */
export const gatewayRequestBodyLimit = 256 * 1024;

const HttpExchangeHeaders = Schema.Array(
  Schema.Tuple([Schema.String, Schema.String])
);

export const HttpExchangeRequest = Schema.Struct({
  surface: Schema.Literals([
    "better-auth",
    "customer-api",
    "admin-api",
    "agent-tools",
    "web-mcp",
  ]),
  method: Schema.Literals([
    "GET",
    "POST",
    "PUT",
    "PATCH",
    "DELETE",
    "HEAD",
    "OPTIONS",
  ]),
  pathAndQuery: Schema.String,
  headers: HttpExchangeHeaders,
  body: Schema.optional(Schema.Uint8Array),
});

/**
 * The PostHog person of an account an exchange deleted, or whose analytics
 * consent it withdrew, which Vercel anonymises after its response: the
 * backend can't run work after its response. A reader refuses a reason it
 * doesn't know, so a new one must ship reader-first (Vercel before backend).
 */
export const PersonAnonymisationRequest = Schema.Struct({
  reason: Schema.Literals(["deleted-account", "withdrawn-account"]),
  accountId: Schema.NonEmptyString,
});

export const HttpExchangeResponse = Schema.Struct({
  status: Schema.Int,
  headers: HttpExchangeHeaders,
  body: Schema.Uint8Array,
  /** Internal synthetic preview delivery, consumed at Vercel. */
  previewSignInEmail: Schema.optionalKey(
    Schema.Struct({
      recipient: Schema.String,
      text: Schema.String,
    })
  ),
  personAnonymisation: Schema.optionalKey(PersonAnonymisationRequest),
});

/**
 * One frame of a streamed HTTP exchange. The backend sends exactly one `Head`
 * first, then any number of `Body` frames. New members must ship
 * reader-first (Vercel before backend).
 */
export const HttpExchangeChunk = Schema.Union([
  Schema.Struct({
    _tag: Schema.Literal("Head"),
    status: Schema.Int,
    headers: HttpExchangeHeaders,
  }),
  Schema.Struct({
    _tag: Schema.Literal("Body"),
    bytes: Schema.Uint8Array,
  }),
]);

export class GatewaySurfaceRejected extends Schema.TaggedError<GatewaySurfaceRejected>()(
  "GatewaySurfaceRejected",
  {}
) {}

export const EdgeGatewayRpcs = RpcGroup.make(
  Rpc.make("EdgeGateway.forward", {
    payload: HttpExchangeRequest,
    success: HttpExchangeResponse,
    error: GatewaySurfaceRejected,
  }),
  Rpc.make("EdgeGateway.forwardStream", {
    payload: HttpExchangeRequest,
    success: HttpExchangeChunk,
    error: GatewaySurfaceRejected,
    stream: true,
  })
).middleware(CallerContext);

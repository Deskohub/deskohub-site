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
});

export class GatewaySurfaceRejected extends Schema.TaggedError<GatewaySurfaceRejected>()(
  "GatewaySurfaceRejected",
  {}
) {}

export const EdgeGatewayRpcs = RpcGroup.make(
  Rpc.make("EdgeGateway.forward", {
    payload: HttpExchangeRequest,
    success: HttpExchangeResponse,
    error: GatewaySurfaceRejected,
  })
).middleware(CallerContext);

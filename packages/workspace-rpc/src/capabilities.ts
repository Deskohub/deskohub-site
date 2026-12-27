import { supportedLocales } from "@deskohub/i18n/locale-registry";
import { Schema } from "effect";
import { Rpc, RpcGroup } from "effect/rpc";
import { CallerContext } from "./caller";

export const CapabilityExchange = Schema.Struct({
  kind: Schema.Literals(["reservation-access", "invitation", "unlimited-pass"]),
  token: Schema.NonEmptyString.check(Schema.isMaxLength(4096)).pipe(
    Schema.brand("CapabilityExchangeToken")
  ),
  locale: Schema.Literals(supportedLocales),
  orderId: Schema.NonEmptyString.check(Schema.isMaxLength(256)),
});

export const CapabilityCookie = Schema.Struct({
  name: Schema.String.check(
    Schema.isPattern(
      /^__Host-deskohub-(?:reservation-access|reservation-invitation|unlimited-access)-[a-zA-Z0-9_-]{43}$/
    )
  ),
  value: Schema.NonEmptyString.check(
    Schema.isMaxLength(4096),
    Schema.isPattern(/^[a-zA-Z0-9_-]+\.[a-zA-Z0-9_-]+$/)
  ),
  httpOnly: Schema.Literal(true),
  maxAge: Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: 86400 })),
  path: Schema.Literal("/"),
  sameSite: Schema.Literal("lax"),
  secure: Schema.Literal(true),
  expiresAt: Schema.optionalKey(Schema.Int),
  /**
   * How long the browser keeps the cookie, when longer than `maxAge`. The
   * backend decides on each request whether an older cookie still counts. A
   * website from before the field keeps the cookie for `maxAge`.
   */
  keepForSeconds: Schema.optionalKey(
    Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: 34_560_000 }))
  ),
});

export class CapabilityExchangeRejected extends Schema.TaggedError<CapabilityExchangeRejected>()(
  "CapabilityExchangeRejected",
  {}
) {}

export class CapabilitiesRpcs extends RpcGroup.make(
  Rpc.make("Capabilities.exchange", {
    payload: CapabilityExchange,
    success: CapabilityCookie,
    error: CapabilityExchangeRejected,
  })
).middleware(CallerContext) {}

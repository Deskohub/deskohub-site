import { Schema } from "effect";
import { Rpc, RpcGroup } from "effect/rpc";
import { CallerContext } from "./caller";

/** An amount in major currency units, such as 290 for CZK 290. */
const WebMcpMoney = Schema.Struct({
  amount: Schema.Finite,
  currency: Schema.String,
});

/** The funded quote the mounted WebMCP form shows, with its price proof. */
const WebMcpPreparedQuote = Schema.Struct({
  family: Schema.String,
  total: WebMcpMoney,
  regular_price: WebMcpMoney,
  discount: WebMcpMoney,
  lines: Schema.optionalKey(
    Schema.Tuple([
      Schema.Struct({
        type: Schema.Literal("table-base"),
        seats: Schema.Int,
        amount: WebMcpMoney,
      }),
      Schema.Struct({
        type: Schema.Literal("table-usage"),
        duration_minutes: Schema.Int,
        amount: WebMcpMoney,
      }),
    ])
  ),
  quoted_at: Schema.String,
  note: Schema.String,
  reservation_url: Schema.String,
  advertised_price_token: Schema.String,
});

/** A refused tool call: the code agents branch on and its localized message. */
const WebMcpToolRefusal = Schema.TaggedStruct("Refused", {
  error: Schema.Struct({
    code: Schema.String,
    message: Schema.String,
    field: Schema.optionalKey(Schema.String),
    earliest: Schema.optionalKey(Schema.String),
    latest: Schema.optionalKey(Schema.String),
  }),
});

export const WebMcpPrepareQuoteRequest = Schema.Struct({
  /** The form's parsed JSON body; `null` when the body was not JSON. */
  input: Schema.Json,
  /** The release decisions the frontend made for this request. */
  release: Schema.Struct({
    coworkPasses: Schema.Boolean,
    office: Schema.Boolean,
    teamTable: Schema.Boolean,
    overnight: Schema.Boolean,
  }),
});

/**
 * A quote, or a tool refusal such as a spent call budget or an invalid
 * selection. The frontend answers either without its tag.
 */
export const WebMcpPrepareQuoteResult = Schema.Union([
  Schema.TaggedStruct("Quoted", { quote: WebMcpPreparedQuote }),
  WebMcpToolRefusal,
]);

/** Pass funding is closed, so the form is not mounted. */
export class WebMcpPassesClosed extends Schema.TaggedError<WebMcpPassesClosed>()(
  "WebMcpPassesClosed",
  {}
) {}

/**
 * The caller has no active customer account: no session, an unverified
 * email, or a pending deletion.
 */
export class WebMcpCustomerUnauthorized extends Schema.TaggedError<WebMcpCustomerUnauthorized>()(
  "WebMcpCustomerUnauthorized",
  {}
) {}

/** The customer account could not be read. */
export class WebMcpUnavailable extends Schema.TaggedError<WebMcpUnavailable>()(
  "WebMcpUnavailable",
  {}
) {}

export const webMcpPrepareQuote = "WebMcp.prepareQuote";

export class WebMcpRpcs extends RpcGroup.make(
  Rpc.make(webMcpPrepareQuote, {
    payload: WebMcpPrepareQuoteRequest,
    success: WebMcpPrepareQuoteResult,
    error: Schema.Union([
      WebMcpPassesClosed,
      WebMcpCustomerUnauthorized,
      WebMcpUnavailable,
    ]),
  })
).middleware(CallerContext) {}

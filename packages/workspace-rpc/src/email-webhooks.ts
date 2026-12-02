import { Schema } from "effect";
import { Rpc, RpcGroup } from "effect/rpc";
import { CallerContext } from "./caller";

const signedRequest = {
  body: Schema.NullOr(Schema.String),
  id: Schema.NullOr(Schema.String),
  timestamp: Schema.NullOr(Schema.String),
  signature: Schema.NullOr(Schema.String),
};

export const ResendWebhookRequest = Schema.Struct(signedRequest);
export const PostHogEmailWebhookRequest = Schema.Struct(signedRequest);

export const ResendWebhookReceipt = Schema.Union([
  Schema.Struct({ status: Schema.Literal("processed") }),
  Schema.Struct({
    status: Schema.Literal("ignored"),
    reason: Schema.String,
  }),
]);

export const PostHogEmailWebhookReceipt = Schema.Struct({
  status: Schema.Literals(["polled", "not-configured"]),
  reason: Schema.optionalKey(Schema.String),
});

export class EmailWebhookRefused extends Schema.TaggedError<EmailWebhookRefused>()(
  "EmailWebhookRefused",
  {
    status: Schema.Literals([400, 401, 500]),
    code: Schema.String,
    logsOnly: Schema.optionalKey(Schema.Boolean),
  }
) {}

export class EmailWebhookRpcs extends RpcGroup.make(
  Rpc.make("EmailWebhooks.receiveResend", {
    payload: ResendWebhookRequest,
    success: ResendWebhookReceipt,
    error: EmailWebhookRefused,
  }),
  Rpc.make("EmailWebhooks.receivePostHog", {
    payload: PostHogEmailWebhookRequest,
    success: PostHogEmailWebhookReceipt,
    error: EmailWebhookRefused,
  })
).middleware(CallerContext) {}

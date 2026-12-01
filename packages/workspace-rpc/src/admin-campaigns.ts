import { Schema } from "effect";
import { Rpc, RpcGroup } from "effect/rpc";
import { CallerContext, RequireAdministrator } from "./caller";

/** The backend couldn't run the campaign operation or encode its answer. */
export class AdminCampaignsUnavailable extends Schema.TaggedError<AdminCampaignsUnavailable>()(
  "AdminCampaignsUnavailable",
  {}
) {}

/**
 * One operation of the admin API's campaign registry, by name, with its
 * input in the operation's encoded form. Each end decodes the input and
 * output with the registry's schemas, which the contract can't import, so
 * the wire carries them as JSON.
 */
export const CampaignOperationRequest = Schema.Struct({
  operation: Schema.NonEmptyString,
  input: Schema.Json,
});

/**
 * The operation's encoded output, or its port failure encoded as data. A
 * refused operation is an answer the Admin UI words, not a transport
 * failure.
 */
export const CampaignOperationAnswer = Schema.Union([
  Schema.TaggedStruct("Success", { output: Schema.Json }),
  Schema.TaggedStruct("Failure", { error: Schema.Json }),
]);

/**
 * Campaign and automation administration through the campaign operations
 * port, the one the CLI calls too. The website expires the pages an
 * operation changes by path, so answers invalidate no cache tags.
 */
export class AdminCampaignsRpcs extends RpcGroup.make(
  Rpc.make("AdminCampaigns.runOperation", {
    payload: CampaignOperationRequest,
    success: CampaignOperationAnswer,
    error: AdminCampaignsUnavailable,
  })
)
  .middleware(RequireAdministrator)
  .middleware(CallerContext) {}

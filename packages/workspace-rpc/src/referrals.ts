import { Schema } from "effect";
import { Rpc, RpcGroup } from "effect/rpc";
import { Mutation } from "./cache-tags";
import { CallerContext, RequireCustomer } from "./caller";

export const ReferralRequest = Schema.Struct({
  /** Ignored: the backend decides its switches itself. Older websites send it. */
  released: Schema.optionalKey(Schema.Boolean),
});

export const ReferralSummaryRequest = Schema.Struct({
  ...ReferralRequest.fields,
  accountId: Schema.NonEmptyString,
  dotyposCustomerId: Schema.NonEmptyString,
});

const ReferralSummary = Schema.Struct({
  code: Schema.String.check(
    Schema.isPattern(/^[A-Z0-9][A-Z0-9_-]{2,63}$/)
  ).pipe(Schema.brand("ReferralCode")),
  inviteeCount: Schema.Int,
  eligibleInviteeCount: Schema.Int,
  discount: Schema.String,
  savings: Schema.Array(
    Schema.Struct({
      value: Schema.Int,
      exponent: Schema.Int,
      currency: Schema.String,
    })
  ),
});

export class ReferralsUnavailable extends Schema.TaggedError<ReferralsUnavailable>()(
  "ReferralsUnavailable",
  {}
) {}

export class ReferralNoticeAccessRefused extends Schema.TaggedError<ReferralNoticeAccessRefused>()(
  "ReferralNoticeAccessRefused",
  {
    reason: Schema.Literals([
      "unauthenticated",
      "deletion-pending",
      "profile-error",
    ]),
  }
) {}

export class ReferralsRpcs extends RpcGroup.make(
  Rpc.make("Referrals.accountSummary", {
    payload: ReferralSummaryRequest,
    success: Mutation(ReferralSummary),
    error: ReferralsUnavailable,
  }).middleware(RequireCustomer),
  Rpc.make("Referrals.acknowledgeSignupNotice", {
    payload: ReferralRequest,
    success: Mutation(
      Schema.Struct({ status: Schema.Literal("acknowledged") })
    ),
    error: Schema.Union([ReferralsUnavailable, ReferralNoticeAccessRefused]),
  }).middleware(RequireCustomer)
).middleware(CallerContext) {}

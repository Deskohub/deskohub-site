import { PostHogDistinctId } from "@deskohub/analytics-posthog/identifiers";
import { allowlistCallerCookies, Caller } from "@deskohub/workspace-rpc";
import { Effect, Option, Schema } from "effect";
import type { WorkspaceDatabase } from "../../../db/database.service";
import {
  anonymousVisitor,
  type VisitorIdentity,
} from "../../../shared/backend/analytics/visitor-identity";
import {
  CurrentFeatureFlagAccount,
  CurrentVisitorIdentity,
  CurrentWorkspaceRequestHeaders,
} from "../../../shared/backend/workspace-request-context";
import { cached } from "../../../shared/cached";
import { AnalyticsConsentLedger } from "../../legal/backend/analytics-consent-ledger";
import { consentedFlagAccount } from "../../legal/backend/consented-flag-account";
import { callerSession } from "./rpc-session";

const decodeDistinctId = Schema.decodeUnknownOption(PostHogDistinctId);

/**
 * The account release switches are evaluated for: the caller's verified
 * session's, while the account isn't being deleted, isn't a review account
 * and its consent ledger grants analytics. An unreadable session or ledger
 * names no account.
 */
const callerFlagAccount = Effect.gen(function* () {
  const session = yield* callerSession;
  if (session === null || session.deletionPending || session.review)
    return undefined;
  return yield* consentedFlagAccount(session.customer.accountId);
}).pipe(
  Effect.provide(AnalyticsConsentLedger.Default),
  Effect.orElseSucceed(() => undefined)
);

/**
 * The account to evaluate `caller`'s releases for: unset for a signed-out
 * caller, and none for a signed-in one whose device didn't consent. The
 * session and the ledger are read only for a flag that targets accounts.
 */
const flagAccountOf = Effect.fnUntraced(function* (
  caller: typeof Caller.Service,
  signedIn: boolean
) {
  if (!signedIn) return undefined;
  if (caller.analyticsConsent === undefined) return Effect.succeed(undefined);
  const database = yield* Effect.context<WorkspaceDatabase>();
  return yield* cached(
    callerFlagAccount.pipe(
      Effect.provideService(Caller, caller),
      Effect.provideContext(database)
    )
  );
});

/**
 * Runs a release decision for the visitor behind an RPC call, as the website
 * evaluates its pages for them: the account of a signed-in caller whose
 * device and account both consented to analytics, a consenting signed-out
 * visitor, and the anonymous release subject for everyone else.
 *
 * Decide every switch a call reads in one such run, before the call uses
 * any. The decision's gates then share one evaluation, and no part of the
 * call can see a second answer. Only the decision sees the visitor: the rest
 * of the call must not attribute analytics events to them.
 */
export const decideReleaseForCaller = Effect.fnUntraced(function* <A, E, R>(
  decision: Effect.Effect<A, E, R>
) {
  const caller = yield* Caller;
  const signedIn =
    allowlistCallerCookies(caller.cookie, "customer") !== undefined;
  const visitor: VisitorIdentity = signedIn
    ? anonymousVisitor
    : {
        distinctId: Option.getOrUndefined(
          decodeDistinctId(caller.analyticsConsent?.visitorId)
        ),
      };
  const account = yield* flagAccountOf(caller, signedIn);
  return yield* decision.pipe(
    // One object per call, which its gates share their evaluation by.
    Effect.provideService(CurrentWorkspaceRequestHeaders, new Headers()),
    Effect.provideService(CurrentVisitorIdentity, Option.some(visitor)),
    Effect.provideService(CurrentFeatureFlagAccount, account)
  );
});

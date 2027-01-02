import { classifyAgentTraffic } from "@deskohub/workspace-domain/shared/agent-traffic/agent-traffic";
import {
  type AnonymousCaller,
  Caller,
  CallerContext,
  CampaignUnsubscribeRejected,
  CapabilitiesRpcs,
  CapabilityExchangeRejected,
  decodeCallerHeaders,
  EmailPreferencesRpcs,
  MarketingManagementAccessToken,
} from "@deskohub/workspace-rpc";
import {
  Cause,
  Clock,
  Effect,
  Exit,
  Layer,
  Match,
  Option,
  References,
} from "effect";
import {
  resolveRpcSession,
  WorkspaceSessionAuthority,
} from "./features/account/auth/rpc-session";
import { CampaignUnsubscribeService } from "./features/email-campaigns/backend/campaign-unsubscribe.service";
import { exchangeCapability } from "./features/reservation/backend/exchange-capability";
import { ReviewAccounts } from "./features/review-accounts/backend/review-accounts.repository";
import { logUnavailableFailure } from "./shared/answer-unavailable";
import { CurrentAgentTraffic } from "./shared/backend/workspace-request-context";
import { startRequestTime } from "./shared/request-time";

/** A crash whose reason is already logged and must not reach the website. */
class LoggedCrash extends Error {}

/**
 * Logs why a call crashed: its client only learns that it did. A crash beside
 * a failure is on the line that `answerFailure` logs for the failure.
 */
const logCrash = <A, E, R>(call: Effect.Effect<A, E, R>) =>
  Effect.tapCause(call, (cause) =>
    Cause.hasDies(cause) &&
    !Cause.hasFails(cause) &&
    !(Cause.squash(cause) instanceof LoggedCrash)
      ? Effect.logError("RPC call crashed", { cause })
      : Effect.void
  );

/** The agent traffic of the website's visitor, as the website classifies it. */
const callerAgentTraffic = ({
  signatureAgent,
  userAgent,
}: Pick<AnonymousCaller, "signatureAgent" | "userAgent">) =>
  classifyAgentTraffic({
    get: (name) =>
      name === "signature-agent"
        ? (signatureAgent ?? null)
        : Option.getOrNull(userAgent),
  });

export const CallerContextLive = Layer.effect(
  CallerContext,
  Effect.gen(function* () {
    const authority = yield* Effect.serviceOption(WorkspaceSessionAuthority);
    const reviews = yield* Effect.serviceOption(ReviewAccounts);
    return (effect, { headers, rpc }) =>
      Effect.flatMap(decodeCallerHeaders(headers), (caller) =>
        Effect.flatMap(
          Effect.result(resolveRpcSession(caller.cookie, authority, reviews)),
          (session) =>
            effect.pipe(
              Effect.provideService(Caller, { ...caller, session }),
              Effect.provideService(
                CurrentAgentTraffic,
                callerAgentTraffic(caller)
              ),
              Effect.annotateSpans({ correlationId: caller.correlationId })
            )
        ).pipe(
          logCrash,
          Effect.annotateLogs({
            correlationId: caller.correlationId,
            rpcMethod: rpc._tag,
          })
        )
      ).pipe(startRequestTime);
  })
);

const campaignRpc = <A, E extends { readonly _tag: string }, R>(
  effect: Effect.Effect<A, E, R>
) =>
  Effect.catch(effect, (error) =>
    Match.value(error._tag).pipe(
      Match.when("CampaignUnsubscribeTokenInvalid", () =>
        Effect.fail(new CampaignUnsubscribeRejected())
      ),
      // The crash reaches the website, so the failure isn't its cause.
      Match.orElse(() =>
        Effect.andThen(
          logUnavailableFailure("EmailPreferencesUnavailable", error),
          Effect.die(new LoggedCrash("Email preferences are unavailable"))
        )
      )
    )
  );

type ObservedRpcError =
  | CampaignUnsubscribeRejected
  | CapabilityExchangeRejected;
type ObservedRpcMethod =
  | keyof ReturnType<typeof EmailPreferencesRpcs.of>
  | keyof ReturnType<typeof CapabilitiesRpcs.of>;

const rpcCompletion = (
  exit: Exit.Exit<unknown, ObservedRpcError>,
  rpcMethod: ObservedRpcMethod
) => {
  if (Exit.isSuccess(exit)) {
    return {
      level: "Info",
      rpcOutcome: "success",
      rpcErrorTag: "none",
    } as const;
  }
  if (!Cause.hasDies(exit.cause) && Cause.hasFails(exit.cause)) {
    return {
      level: "Warn",
      rpcOutcome: "typed_failure",
      rpcErrorTag:
        rpcMethod === "Capabilities.exchange"
          ? "CapabilityExchangeRejected"
          : "CampaignUnsubscribeRejected",
    } as const;
  }
  return {
    level: "Error",
    rpcOutcome: "defect",
    rpcErrorTag: "defect",
  } as const;
};

const observeRpc = Effect.fnUntraced(function* <
  A,
  E extends ObservedRpcError,
  R,
>(rpcMethod: ObservedRpcMethod, effect: Effect.Effect<A, E, R>) {
  const startedAt = yield* Clock.currentTimeMillis;
  return yield* Effect.onExit(
    effect,
    Effect.fnUntraced(function* (exit) {
      const completedAt = yield* Clock.currentTimeMillis;
      const durationMs = Math.max(0, Math.trunc(completedAt - startedAt));
      if (
        Exit.isFailure(exit) &&
        !Cause.hasDies(exit.cause) &&
        !Cause.hasFails(exit.cause)
      ) {
        yield* Effect.logInfo("rpc_interrupted").pipe(
          Effect.annotateLogs({ rpcMethod, durationMs }),
          Effect.provideService(References.CurrentLogAnnotations, {})
        );
        return;
      }
      const { level, rpcOutcome, rpcErrorTag } = rpcCompletion(exit, rpcMethod);
      yield* Effect.logWithLevel(level)("rpc_outcome").pipe(
        Effect.annotateLogs({ rpcMethod, rpcOutcome, rpcErrorTag, durationMs }),
        Effect.provideService(References.CurrentLogAnnotations, {})
      );
    })
  );
});

export const WorkspaceRpcHandlers = EmailPreferencesRpcs.toLayer(
  Effect.gen(function* () {
    const preferences = yield* CampaignUnsubscribeService;
    return EmailPreferencesRpcs.of({
      "EmailPreferences.openPreferences": ({ token }) =>
        observeRpc(
          "EmailPreferences.openPreferences",
          campaignRpc(preferences.openPreferences(token)).pipe(
            Effect.map((accessToken) => ({
              accessToken: MarketingManagementAccessToken.make(accessToken),
            }))
          )
        ),
      "EmailPreferences.unsubscribeOneClick": ({ token }) =>
        observeRpc(
          "EmailPreferences.unsubscribeOneClick",
          campaignRpc(Effect.uninterruptible(preferences.unsubscribe(token)))
        ),
    });
  })
);

export const CapabilityRpcHandlers = CapabilitiesRpcs.toLayer(
  CapabilitiesRpcs.of({
    "Capabilities.exchange": (input) =>
      observeRpc(
        "Capabilities.exchange",
        Effect.flatMap(Caller, ({ locale }) =>
          locale === input.locale
            ? exchangeCapability(input)
            : Effect.fail(new CapabilityExchangeRejected())
        )
      ),
  })
);

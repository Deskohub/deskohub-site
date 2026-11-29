import {
  Caller,
  CallerContext,
  CampaignUnsubscribeRejected,
  CapabilitiesRpcs,
  decodeCallerHeaders,
  EmailPreferencesRpcs,
  MarketingManagementAccessToken,
} from "@deskohub/workspace-rpc";
import { Cause, Clock, Effect, Exit, Layer, Match, References } from "effect";
import { CampaignUnsubscribeService } from "./features/email-campaigns/backend/campaign-unsubscribe.service";
import { exchangeCapability } from "./features/reservation/backend/exchange-capability";

export const CallerContextLive = Layer.succeed(
  CallerContext,
  (effect, { headers }) =>
    Effect.flatMap(decodeCallerHeaders(headers), (caller) =>
      effect.pipe(
        Effect.provideService(Caller, caller),
        Effect.annotateLogs({ correlationId: caller.correlationId }),
        Effect.annotateSpans({ correlationId: caller.correlationId })
      )
    )
);

const campaignRpc = <A, E extends { readonly _tag: string }, R>(
  effect: Effect.Effect<A, E, R>
) =>
  Effect.catch(effect, (error) =>
    Match.value(error._tag).pipe(
      Match.when("CampaignUnsubscribeTokenInvalid", () =>
        Effect.fail(new CampaignUnsubscribeRejected())
      ),
      Match.orElse(() =>
        Effect.die(new Error("Email preferences are unavailable"))
      )
    )
  );

const rpcCompletion = (
  exit: Exit.Exit<unknown, CampaignUnsubscribeRejected>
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
      rpcErrorTag: "CampaignUnsubscribeRejected",
    } as const;
  }
  return {
    level: "Error",
    rpcOutcome: "defect",
    rpcErrorTag: "defect",
  } as const;
};

const observeRpc = Effect.fnUntraced(function* <A, R>(
  rpcMethod: keyof ReturnType<typeof EmailPreferencesRpcs.of>,
  effect: Effect.Effect<A, CampaignUnsubscribeRejected, R>
) {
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
      const { level, rpcOutcome, rpcErrorTag } = rpcCompletion(exit);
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
      Effect.flatMap(Caller, ({ locale }) => exchangeCapability(input, locale)),
  })
);

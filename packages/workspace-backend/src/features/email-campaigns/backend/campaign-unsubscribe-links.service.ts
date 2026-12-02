import { Context, Effect, Layer } from "effect";
import { WorkspaceDatabase } from "../../../db/database.service";
import { workspaceCallbackOriginConfig } from "../../../shared/deployment/workspace-url.config";
import { withVercelPreviewProtectionBypass } from "../../checkout/backend/checkout/vercel-preview-protection-bypass";
import { getRuntimeMarketingPreferencesAccessUrl } from "../../legal/backend/marketing-preferences-access-url";
import {
  CampaignUnsubscribeService,
  type ICampaignUnsubscribeService,
} from "./campaign-unsubscribe.service";

type WorkspaceUrlConfigError = Effect.Error<
  typeof workspaceCallbackOriginConfig
>;

export interface ICampaignUnsubscribeLinksService {
  readonly unsubscribe: ICampaignUnsubscribeService["unsubscribe"];
  readonly unsubscribeUrl: (
    recipient: Parameters<ICampaignUnsubscribeService["sign"]>[0]
  ) => Effect.Effect<string, WorkspaceUrlConfigError>;
  readonly preferencesUrl: (
    token: string
  ) => Effect.Effect<
    string,
    | Effect.Error<ReturnType<ICampaignUnsubscribeService["openPreferences"]>>
    | WorkspaceUrlConfigError
  >;
}

/** Builds public unsubscribe and preferences links on the frontend origin. */
export class CampaignUnsubscribeLinksService extends Context.Service<
  CampaignUnsubscribeLinksService,
  ICampaignUnsubscribeLinksService
>()(
  "@deskohub/workspace-backend/email-campaigns/CampaignUnsubscribeLinksService"
) {
  static Default = Layer.effect(
    this,
    Effect.gen(function* () {
      const unsubscribe = yield* CampaignUnsubscribeService;
      return {
        unsubscribe: unsubscribe.unsubscribe,
        unsubscribeUrl: Effect.fn(
          "CampaignUnsubscribeLinksService.unsubscribeUrl"
        )(function* (recipient) {
          const url = new URL(
            "/api/email-campaigns/unsubscribe",
            yield* workspaceCallbackOriginConfig
          );
          url.searchParams.set("token", yield* unsubscribe.sign(recipient));
          yield* withVercelPreviewProtectionBypass(url);
          return url.href;
        }),
        preferencesUrl: (token) =>
          unsubscribe
            .openPreferences(token)
            .pipe(
              Effect.flatMap((accessToken) =>
                getRuntimeMarketingPreferencesAccessUrl(accessToken)
              )
            ),
      };
    })
  ).pipe(Layer.provide(CampaignUnsubscribeService.Configured));

  static Live = this.Default.pipe(Layer.provide(WorkspaceDatabase.Default));
}

import { EmailServiceTag } from "@deskohub/email";
import { makeEmailConfigLayer } from "@deskohub/email/backend/email-config";
import { EmailProviders } from "@deskohub/email/backend/email-providers";
import {
  makeResendEmailProvider,
  resendRequestTimeouts,
} from "@deskohub/email-resend";
import type { DeploymentStage } from "@deskohub/workspace-domain/shared/deployment/deployment-stage";
import { workspaceSiteConstants } from "@deskohub/workspace-domain/shared/utils/site-constants";
import { Config, Effect, Layer, Match, Option } from "effect";
import { FetchHttpClient } from "effect/http";
import type { WorkspaceDatabase } from "../../../db/database.service";
import { type MagicLinkSendFunction, readMagicLinkLocale } from "./auth-server";
import { onSignInHost } from "./container-sign-in";
import { lookupMagicLinkDeliveryLocale } from "./customer-locale-preference";
import { renderMagicLinkEmail } from "./magic-link-email";
import { reportPreviewAuthDelivery } from "./preview-auth-delivery";
import type { RunAuthEffect } from "./run-auth-effect";
import {
  emitAuthorizedMagicLinkLine,
  makeMagicLinkEmailDelivery,
  workspaceDefaultFromAddress,
} from "./send-magic-link-email";

const sender = {
  name: workspaceSiteConstants.brand.name,
  email: workspaceDefaultFromAddress,
};

const emailLayer = (production: boolean) =>
  EmailServiceTag.RecipientRouted.pipe(
    Layer.provide(
      Layer.merge(
        makeEmailConfigLayer(Config.succeed(sender)),
        Layer.effect(
          EmailProviders,
          Config.option(Config.String("EMAIL_API_KEY")).pipe(
            Effect.map(Option.getOrUndefined),
            Effect.map((apiKey) => ({
              transactional: apiKey
                ? [
                    makeResendEmailProvider({
                      apiKey,
                      timeouts: production
                        ? resendRequestTimeouts.production
                        : resendRequestTimeouts.nonProduction,
                    }),
                  ]
                : [],
              marketing: [],
              marketingCategories: new Set<string>(),
            }))
          )
        )
      )
    ),
    Layer.provide(FetchHttpClient.layer)
  );

export const containerSendMagicLink = (
  environment: Layer.Layer<WorkspaceDatabase>,
  runEffect: RunAuthEffect,
  stage: DeploymentStage
): MagicLinkSendFunction => {
  const delivery = makeMagicLinkEmailDelivery(
    renderMagicLinkEmail,
    {
      isVercelPreview: stage === "preview",
      isLocalDevelopment: stage === "development",
    },
    emailLayer(stage === "production"),
    stage === "development"
      ? emitAuthorizedMagicLinkLine
      : reportPreviewAuthDelivery
  );
  return (data) =>
    runEffect("account.magic-link.deliver", { boundary: "task" })(
      lookupMagicLinkDeliveryLocale(data.email).pipe(
        Effect.orElseSucceed(() => ({ kind: "read-failed" }) as const),
        Effect.flatMap((result) =>
          Match.value(result).pipe(
            Match.when({ kind: "read-failed" }, () =>
              Effect.logWarning(
                "Magic-link delivery skipped for an existing account with an unreadable language preference.",
                { code: "account.magic-link.locale.read-failed" }
              )
            ),
            Match.orElse((lookup) =>
              delivery
                .deliver({
                  email: data.email,
                  url: data.url,
                  code: data.code,
                  locale:
                    lookup.kind === "account"
                      ? lookup.locale
                      : readMagicLinkLocale(data),
                })
                .pipe(Effect.asVoid)
            )
          )
        ),
        onSignInHost(stage),
        Effect.catch((_error: Config.ConfigError) =>
          Effect.logWarning("Magic-link email delivery failed.", {
            code: "account.magic-link.delivery-failed",
          })
        ),
        Effect.withSpan("account.magic-link.deliver", { root: true }),
        Effect.provide(environment)
      )
    );
};

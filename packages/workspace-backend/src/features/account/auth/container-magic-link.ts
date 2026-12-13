import { EmailServiceTag } from "@deskohub/email";
import { makeEmailConfigLayer } from "@deskohub/email/backend/email-config";
import { EmailProviders } from "@deskohub/email/backend/email-providers";
import { escapeHtml } from "@deskohub/email/backend/escaping";
import {
  makeResendEmailProvider,
  resendRequestTimeouts,
} from "@deskohub/email-resend";
import csCZ from "@deskohub/i18n/messages/workspace-auth/cs-CZ.json" with {
  type: "json",
};
import deDE from "@deskohub/i18n/messages/workspace-auth/de-DE.json" with {
  type: "json",
};
import enUS from "@deskohub/i18n/messages/workspace-auth/en-US.json" with {
  type: "json",
};
import hiIN from "@deskohub/i18n/messages/workspace-auth/hi-IN.json" with {
  type: "json",
};
import skSK from "@deskohub/i18n/messages/workspace-auth/sk-SK.json" with {
  type: "json",
};
import ukUA from "@deskohub/i18n/messages/workspace-auth/uk-UA.json" with {
  type: "json",
};
import viVN from "@deskohub/i18n/messages/workspace-auth/vi-VN.json" with {
  type: "json",
};
import type { DeploymentStage } from "@deskohub/workspace-domain/shared/deployment/deployment-stage";
import { workspaceSiteConstants } from "@deskohub/workspace-domain/shared/utils/site-constants";
import { Config, Effect, Layer, Match, Option } from "effect";
import { FetchHttpClient } from "effect/http";
import { WorkspaceDatabase } from "../../../db/database.service";
import { type MagicLinkSendFunction, readMagicLinkLocale } from "./auth-server";
import { lookupMagicLinkDeliveryLocale } from "./customer-locale-preference";
import { reportPreviewAuthDelivery } from "./preview-auth-delivery";
import type { RunAuthEffect } from "./run-auth-effect";
import {
  emitAuthorizedMagicLinkLine,
  type MagicLinkDeliveryRequest,
  makeMagicLinkEmailDelivery,
  workspaceDefaultFromAddress,
} from "./send-magic-link-email";

const catalog = {
  "cs-CZ": csCZ,
  "de-DE": deDE,
  "en-US": enUS,
  "hi-IN": hiIN,
  "sk-SK": skSK,
  "uk-UA": ukUA,
  "vi-VN": viVN,
};

const renderMagicLinkEmail = ({
  locale,
  url,
  code,
}: MagicLinkDeliveryRequest) =>
  Effect.sync(() => {
    const copy = catalog[locale];
    const heading = copy.accountMagicLinkEmailHeading;
    const body = copy.accountMagicLinkEmailBody;
    const button = copy.accountMagicLinkEmailButton;
    const note = copy.accountMagicLinkEmailNote;
    const codeLines = code
      ? [
          copy.accountMagicLinkEmailCodeIntro,
          code,
          copy.accountMagicLinkEmailCodeExpiry,
        ]
      : [];
    return {
      subject: copy.accountMagicLinkEmailSubject,
      html: [
        `<h1>${escapeHtml(heading)}</h1>`,
        `<p>${escapeHtml(body)}</p>`,
        `<p><a href="${escapeHtml(url)}">${escapeHtml(button)}</a></p>`,
        ...codeLines.map((line) => `<p>${escapeHtml(line)}</p>`),
        `<p>${escapeHtml(note)}</p>`,
      ].join(""),
      text: [heading, body, url, ...codeLines, note].join("\n\n"),
    };
  });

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
  database: WorkspaceDatabase["Service"],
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
        Effect.provideService(WorkspaceDatabase, database),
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
        )
      )
    );
};

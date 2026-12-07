import type { EmailRecipient } from "@deskohub/email";
import { EMAIL_TEST_DOMAIN } from "@deskohub/test-email";
import { CampaignEmailNotConfigured } from "@deskohub/workspace-domain/features/email-campaigns/errors";
import type { DeploymentEnvironment } from "@deskohub/workspace-domain/shared/deployment/deployment-stage";
import { workspaceSiteConstants } from "@deskohub/workspace-domain/shared/utils/site-constants";
import { Config, Context, Effect, Layer, Option } from "effect";
import { deploymentStageConfig } from "../../../shared/deployment/deployment-stage.config";

export interface ICampaignEmailConfig {
  readonly deploymentEnvironment: DeploymentEnvironment;
  readonly from: EmailRecipient;
  readonly replyTo: EmailRecipient;
  /** Always receives a test send; the admin can't remove it. */
  readonly adminInbox: string;
}

/** Campaign sender, reply-to, and admin inbox for the running deployment. */
export class CampaignEmailConfig extends Context.Service<
  CampaignEmailConfig,
  ICampaignEmailConfig
>()("@deskohub/workspace-backend/email-campaigns/CampaignEmailConfig") {
  /**
   * Reads the deployment stage and campaign addresses from configuration, so
   * every host shares one stage contract. A stage that is not a deployment
   * stage is a misconfigured host and dies.
   */
  static Default = Layer.effect(
    this,
    Effect.gen(function* () {
      const deploymentEnvironment = yield* deploymentStageConfig.pipe(
        Effect.orDie
      );
      const EMAIL_CAMPAIGN_FROM = yield* optionalAddress("EMAIL_CAMPAIGN_FROM");
      const EMAIL_CAMPAIGN_REPLY_TO = yield* optionalAddress(
        "EMAIL_CAMPAIGN_REPLY_TO"
      );
      const EMAIL_CAMPAIGN_ADMIN_INBOX = yield* optionalAddress(
        "EMAIL_CAMPAIGN_ADMIN_INBOX"
      );
      return yield* resolveCampaignEmailConfig({
        deploymentEnvironment,
        EMAIL_CAMPAIGN_FROM,
        EMAIL_CAMPAIGN_REPLY_TO,
        EMAIL_CAMPAIGN_ADMIN_INBOX,
      });
    })
  );
}

/** A campaign address variable; an empty value counts as unset. */
const optionalAddress = (name: (typeof campaignEmailVariables)[number]) =>
  Config.option(Config.NonEmptyString(name)).pipe(
    Config.map(Option.getOrUndefined),
    Effect.orDie
  );

const campaignEmailVariables = [
  "EMAIL_CAMPAIGN_FROM",
  "EMAIL_CAMPAIGN_REPLY_TO",
  "EMAIL_CAMPAIGN_ADMIN_INBOX",
] as const;

/**
 * Production needs every campaign address configured. Elsewhere a missing
 * address falls back to the email test domain, whose mail only reaches the
 * Console provider.
 */
export const resolveCampaignEmailConfig = (
  input: {
    readonly deploymentEnvironment: DeploymentEnvironment;
  } & Readonly<
    Record<(typeof campaignEmailVariables)[number], string | undefined>
  >
): Effect.Effect<ICampaignEmailConfig, CampaignEmailNotConfigured> => {
  const missing = campaignEmailVariables.filter((name) => !input[name]);
  if (input.deploymentEnvironment === "production" && missing.length > 0) {
    return Effect.fail(new CampaignEmailNotConfigured({ variables: missing }));
  }
  const from = input.EMAIL_CAMPAIGN_FROM ?? `campaigns@${EMAIL_TEST_DOMAIN}`;
  return Effect.succeed({
    deploymentEnvironment: input.deploymentEnvironment,
    from: { email: from, name: workspaceSiteConstants.brand.name },
    replyTo: { email: input.EMAIL_CAMPAIGN_REPLY_TO ?? from },
    adminInbox:
      input.EMAIL_CAMPAIGN_ADMIN_INBOX ?? `campaign-admin@${EMAIL_TEST_DOMAIN}`,
  });
};

/**
 * The settings the composer shows. The test-send inbox is null where campaign
 * email isn't configured: the composer still loads, and a test send reports
 * the missing settings.
 */
export const toCampaignSettings = (
  config: Effect.Effect<ICampaignEmailConfig, CampaignEmailNotConfigured>
) =>
  config.pipe(
    Effect.map(({ adminInbox }) => ({ testSendInbox: adminInbox })),
    Effect.catchTag("CampaignEmailNotConfigured", () =>
      Effect.succeed({ testSendInbox: null })
    )
  );

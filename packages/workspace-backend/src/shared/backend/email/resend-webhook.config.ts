import { Context } from "effect";

export class ResendWebhookConfig extends Context.Service<
  ResendWebhookConfig,
  {
    readonly apiKey?: string;
    readonly deploymentEnvironment: string;
    readonly webhookSecret: string;
  }
>()("@deskohub/workspace/ResendWebhookConfig") {}

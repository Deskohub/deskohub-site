import { Config, Layer, Option } from "effect";
import type { EmailConfig, EmailRecipient } from "../types/email.types";
import { EmailConfigTag } from "./capabilities";

/** Shared delivery configuration for every app: sender, default reply-to, and Resend key. */
export const makeEmailConfigLayer = (
  defaultFrom: Config.Config<EmailRecipient>,
  defaultReplyTo?: Config.Config<EmailRecipient>
) =>
  Layer.effect(
    EmailConfigTag,
    Config.all({
      defaultFrom,
      defaultReplyTo: defaultReplyTo
        ? Config.map(defaultReplyTo, Option.some)
        : Config.succeed(Option.none<EmailRecipient>()),
      apiKey: Config.option(Config.String("EMAIL_API_KEY")),
    }).pipe(
      Config.map(
        ({ defaultFrom, defaultReplyTo, apiKey }): EmailConfig => ({
          defaultFrom,
          ...(Option.isSome(defaultReplyTo) && {
            defaultReplyTo: defaultReplyTo.value,
          }),
          apiKey: Option.getOrUndefined(apiKey),
        })
      )
    )
  );

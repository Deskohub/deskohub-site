import "server-only";

import { baseLocale } from "@deskohub/i18n/locale-registry";
import {
  type EmailWebhookProvider,
  emailWebhookRefusal,
  readEmailWebhookDelivery,
} from "@deskohub/workspace-backend/shared/backend/email/email-webhook-delivery";
import type {
  BackendUnavailable,
  EmailWebhookRefused,
} from "@deskohub/workspace-rpc";
import { Effect, Option } from "effect";
import { emailWebhooksBackend } from "@/shared/rpc/workspace-backend-preview.server";
import {
  RequestCaller,
  withWorkspaceRpcClient,
} from "@/shared/rpc/workspace-rpc-client.server";

export const receiveEmailWebhookOnBackend = Effect.fnUntraced(function* (
  request: Request,
  provider: EmailWebhookProvider
) {
  const { transport, preview } = yield* emailWebhooksBackend;
  if (transport === "local") return Option.none();

  const input = yield* readEmailWebhookDelivery(request, provider);
  return yield* withWorkspaceRpcClient(
    RequestCaller.public(baseLocale),
    preview,
    (
      client
    ): Effect.Effect<
      { readonly status: string; readonly reason?: string },
      BackendUnavailable | EmailWebhookRefused
    > =>
      provider === "resend"
        ? client.receiveResend(input)
        : client.receivePostHog(input),
    "standard",
    provider === "posthog" ? "55 seconds" : undefined
  ).pipe(
    Effect.asSome,
    Effect.catchTag("EmailWebhookRefused", (refused) =>
      Effect.fail(emailWebhookRefusal(refused))
    )
  );
});

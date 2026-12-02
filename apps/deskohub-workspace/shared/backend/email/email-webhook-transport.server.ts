import "server-only";

import { baseLocale } from "@deskohub/i18n/locale-registry";
import type {
  BackendUnavailable,
  EmailWebhookRefused,
} from "@deskohub/workspace-rpc";
import { Effect, Option } from "effect";
import { WebhookRefusal } from "@/shared/backend/service-route";
import { emailWebhooksBackend } from "@/shared/rpc/workspace-backend-preview.server";
import {
  RequestCaller,
  withWorkspaceRpcClient,
} from "@/shared/rpc/workspace-rpc-client.server";

export const receiveEmailWebhookOnBackend = Effect.fnUntraced(function* (
  request: Request,
  provider: "resend" | "posthog"
) {
  const { transport, preview } = yield* emailWebhooksBackend;
  if (transport === "local") return Option.none();

  const prefix = provider === "resend" ? "svix" : "webhook";
  const body = yield* Effect.tryPromise(() => request.text()).pipe(
    Effect.orElseSucceed(() => null)
  );
  const input = {
    body,
    id: request.headers.get(`${prefix}-id`),
    timestamp: request.headers.get(`${prefix}-timestamp`),
    signature: request.headers.get(`${prefix}-signature`),
  };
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
    Effect.catchTag("EmailWebhookRefused", ({ status, code, logsOnly }) =>
      Effect.fail(
        new WebhookRefusal({
          disposition:
            status === 500
              ? { kind: "retry", severity: "error" }
              : { kind: "rejected", status, severity: "error" },
          code,
          publicMessage:
            code === "posthog_webhook_processing_failed"
              ? "PostHog webhook processing failed"
              : undefined,
          codeVisibility: logsOnly ? "logs-only" : undefined,
        })
      )
    )
  );
});

---
name: deskohub-email
description: Email sending, Workspace email template look, email button, email dark mode, contrast, word wrapping, @deskohub/email, @deskohub/email-resend, @deskohub/email-posthog, EmailServiceTag, provider chain, transactional or marketing stream, provider fallback, EmailDeliveryObserver, email provider timeouts or retries.
---

# Email providers and chains

`@deskohub/email` is the service and the chain runner; it ships no provider
and reads no provider settings. Each app composes its own provider chains.
Providers live in their own packages. In `packages/email/backend/`: the
chain in `email-provider-chain.ts`, `EmailProviders` and `EmailStream` in
`email-providers.ts`, failure kinds in `capabilities.ts` and
`network-error.ts`, the observer in `email-delivery-observer.ts`, and the
services in `service.ts`.

## Packages

- `@deskohub/email`: `EmailServiceTag.Default` sends each message through
  its stream's chain; `EmailServiceTag.RecipientRouted` does the same but
  sends a message addressed only to `deskohub.test` recipients to Console.
  An empty chain sends to the internal Console provider
  (`isConsoleEmailDeliveryId` recognises its IDs). `EmailProviders` is the
  context service holding `transactional` and `marketing` chains
  (`ReadonlyArray<EmailProvider>`) and `marketingCategories`. Result types:
  `EmailSendResult`, `EmailSendFailure` (`{ status: "failed", provider,
  timestamp, error }`), `EmailBatchResult`.
- `@deskohub/email-resend`: `makeResendEmailProvider({ apiKey, timeouts })`
  and `deploymentResendRequestTimeouts` (5 s, 10 s for a batch, in
  production; 30 s elsewhere, by `servesProduction` of
  `@deskohub/provider-request/production-deployment`, which reads
  `WORKSPACE_DEPLOYMENT_STAGE` before `VERCEL_ENV`). It owns Resend's retries.
  The app reads `EMAIL_API_KEY` and passes it in. Keys over 256 characters
  go to Resend as `sha256-<hex>`, and once an attempt had an unknown outcome
  the send stays unknown unless a later attempt succeeds. Its error
  classification table is the `classifyResendError` docblock in
  `packages/email-resend/backend/resend-provider.ts`.
- `@deskohub/email-posthog`: `makePostHogEmailProvider(config)` (provider
  name `posthog`) sends one message per request to PostHog's transactional
  email API, and `fetchPostHogEmailStatus(config, messageId)` reads a
  message's status (`Found` or `NotFoundYet`). Config: `secretKey`
  (`Redacted`), `host` (an ingestion host such as `eu.i.posthog.com` maps to
  the app host so the secret key never reaches ingestion), `systemIdentity`,
  optional `from` and `timeout`. It sends `distinct_id` = the message's
  `recipientIdentity`, else `systemIdentity`, because PostHog would
  otherwise use the recipient email; `template_key` = the message's
  category tag. It sends no custom headers, tags, or metadata, so no
  List-Unsubscribe. Each request gets two retries (1 s base) and 5 s an
  attempt in production, 30 s elsewhere. A batch sends 4 at a time under
  `<batchKey>:<index>` and ends 15 s after it starts: unstarted messages
  fail provider-level (`batch_deadline`), in-flight ones end as unknown
  outcomes, and after one provider-level failure the rest fail
  provider-level unsent (`not_attempted`). A lone `send` has no such
  deadline.
  A 2xx whose body is unreadable, times out, or lacks a message ID is an
  unknown outcome (`invalid_response`): no retry, no fallback. It calls the
  API over Effect's `HttpClient`, not `posthog-node`, whose email client
  disables itself without a `phc_` project token and takes no abort signal.

## Streams and chains

A message is `marketing` when its first tag (`message.tags?.[0]`, the
category) is in the app's `marketingCategories`, otherwise `transactional`.

| App | Composition | Transactional | Marketing |
| --- | --- | --- | --- |
| Workspace | `packages/workspace-backend/src/shared/backend/config/email.config.ts` (`workspaceEmailProviders`, `makeWorkspaceEmailLayer`, `WorkspaceEmailLayer`), recipient routed; the app (`apps/deskohub-workspace/shared/backend/config/email.config.ts`) and the API host (`ReportedWorkspaceEmail` in `reported-email.config.ts`) add analytics reporting | Resend | PostHog, then Resend, for categories `email-campaign` and `email-campaign-test`; Resend alone without `POSTHOG_EMAIL_SECRET_KEY` |
| Boardgame Bar | `apps/deskohub-boardgame-bar/shared/backend/config/email.config.ts` (`boardgameProviderChain`) | Resend or Console (`EMAIL_PROVIDER`, `EMAIL_API_KEY`, `EMAIL_TEST_MODE`, stage) | none |

Without a Resend key, Workspace sends everything to Console. The marketing
stream is the category, not the campaign purpose: operational-purpose
campaigns share `email-campaign` and also go to PostHog, and campaign test
sends (`email-campaign-test`) are marketing too, so a test goes the way the
real send will (owner decision, 2026-11-10). Without `POSTHOG_EMAIL_SECRET_KEY`, in any environment including
production before PostHog email is set up, the marketing chain is Resend
alone. PostHog stays off
the transactional stream by decision: it receives recipients and bodies, so adding it
to the transactional chain or another category changes the privacy notice
first (`deskohub-workspace-account` skill, `references/privacy-and-retention.md`).

## Fallback

`continuesEmailChain(error)` decides whether the next provider gets the
message. It continues on `EmailServiceError` with `failureKind: "provider"`
(429, 401/403/404, paused or suspended sending, a message the provider can't
take, such as several `to` addresses at PostHog) and on `NetworkError` with
`failureKind` `"provider"` or absent (timeout, transport, 5xx, after the
provider's own retries). It stops on `EmailServiceError` `"message"`
(validation, suppressed or unreachable recipient, attachments) and on
`NetworkError` `"unknown-outcome"` (a 409 for a key in flight or reused):
the message may have been sent, so any replay reuses the same key. Resend
answers 409 when the content changed under a key it still remembers (24
hours), so render a retried email only from facts fixed before its first
attempt. Resend answers an identical repeat as accepted without mailing it, so
the send still reports `sent`. `EmailServiceTag.send` keys a message without an
`idempotencyKey` that names a `workspaceReservationId` by category and
reservation: give an email a reservation can get more than once its own key per
event. A call
with `replay: true` (`EmailBatchOptions.replay`) keeps each message on its chain's first provider, so a
replay never sends the same message through a second provider (campaign
replay rules: `deskohub-workspace-domain` skill,
`references/email-campaigns.md`). The chain adds no retries.

A batch with `beforeRequest` stays with its first provider unless it also sets
`allowFallbackWithAdmission`. Then each provider asks admission again. If a
fallback provider's admission refuses part of its request with
`deniedPositions` (places in the positions it was given) and admitted nothing
in that call, the denied messages fail and the never-dispatched rest goes out
under its own subset key. The first provider, a replay, and a call with an
admitted request are never repacked.

A batch call fails as a whole only when its first provider failed the whole
batch and nothing fell through. Once anything fell through, the failed
subset goes to the next provider per message, and remaining failures come
back per message as `EmailSendFailure`.

## Observing delivery

`EmailDeliveryObserver` (a context reference; `.none` logs, `.all([...])`
fans out) gets `onSent` and `onFallback`. Workspace uses it to capture the
anonymous `email provider fallback` event and, only with PostHog configured,
to record PostHog-accepted messages for status polling
(`posthog_email_deliveries`). That tracking writes through the database given
to `makeWorkspaceEmailLayer`, which must be the instance its callers'
transactions use (`WorkspaceEmailLayer` passes `WorkspaceDatabase.Default`);
without PostHog the layer never builds it.

## Workspace template look

- Buttons are `EmailButton` (`packages/workspace-email-body/src/features/emails/components/email-button.tsx`) and the header is `WorkspaceEmailLayout`. Both cover campaigns and staff previews.
- Mail clients may darken an email whatever it declares: some invert every colour, some only light fills and dark text. Put text on a clearly dark or clearly light solid fill. A bright fill such as aquamarine keeps its colour while its label flips, and a gradient is never recoloured, so neither goes behind text.
- The layout wraps at words and breaks inside one only when it is wider than its line. Don't add `break-all`.
- `apps/deskohub-workspace/emails/email-readability.browser.test.tsx` measures both in Chromium. Add a new template to it.

## Related

- Campaign delivery, batches, replay, and status: `deskohub-workspace-domain`
  skill, `references/email-campaigns.md`.
- What PostHog receives and the send identity: `deskohub-workspace-account`
  skill, `references/posthog-identity-privacy.md`.
- PostHog sender, DNS, keys, webhook, status cron: `deskohub-workspace-operations`
  skill, `references/posthog-email-delivery.md`.
- Magic-link routing: `deskohub-workspace-account` skill,
  `references/magic-link-delivery-and-e2e.md`. Boardgame Bar addresses:
  `deskohub-boardgame-bar` skill, `references/email.md`.

# Workspace webhooks service

`workspace-webhooks` (`WORKSPACE_SERVICE_ROLE=webhooks`) is the one public Cloud Run service. It receives the Nexi payment and saved-card, mock-payment, Resend, PostHog, Dotypos reservation and Cloudinary webhooks and the analytics warehouse pull. `workspace-api` and both workers stay IAM-private.

## How it is exposed

- The service sets `invokerIamDisabled: true`; nothing grants `allUsers` or `allAuthenticatedUsers` on any service or the project. Every route except `/health` and `/healthz` authenticates its caller itself (provider signature, shared secret or bearer token).
- Only `workspace-webhooks` may have the invoker check off. Readback drift (`src/readback.ts`) and the surface tests fail when another service turns it off, when the webhooks service turns it back on, or when any service gains a public IAM member. Invoker grants are typed to exclude the webhooks service. Don't widen that exception; a new public endpoint belongs on this service.
- It runs the serving release's image like the workers, as `workspace-webhooks@<project>.iam.gserviceaccount.com`, with a 300 s request timeout and `capacity.webhooksMaxInstances`. CPU is allocated only during requests, so handlers finish their work before responding.
- It joins `backendWorkloads` in `scripts/production-stack-config.ts` and gets every backend secret, plus `RESEND_WEBHOOK_SECRET`, `POSTHOG_EMAIL_WEBHOOK_SIGNING_SECRET`, `ANALYTICS_WAREHOUSE_SOURCE_TOKEN` and the optional `DOTYPOS_RESERVATION_WEBHOOK_SECRET`.
- It publishes to the paid-fulfillment, late-payment-recovery and (when cache invalidation is enabled) cache-invalidation queues. The stack grants its runtime account `roles/cloudtasks.enqueuer` on each of those queues and `roles/iam.serviceAccountUser` on the tasks invoker. Without them a publish is rejected and the payment webhook answers Nexi's delivery with a 500. The event stays open, so a repeated delivery queues the message once publishing works. Don't count on that repeat: Nexi doesn't document one. After a publishing outage, look for paid bookings whose fulfillment hasn't started and for pending late-payment recoveries. The 15-minute `workspace-paid-fulfillment` and `workspace-late-payments` jobs pick up both, once publishing works.
- Cloud Run request logs keep the full request URL. Dotypos sends its reservation secret as the `?secret=` query parameter, so the secret lands in Cloud Logging's request logs for the service. The stack manages no log exclusions; treat read access to the project's request logs as access to that secret, and rotate it if the logs are shared.
- Preview has no webhooks service. Preview checkout and E2E replay use `/api/preview-payments/nexi` and `/api/preview-payments/mock-payment`. Production rejects both.
- `POST /webhooks/nexi/cards` settles saved-card enrollments, but new enrollments still name the website's `/api/webhooks/nexi/cards` (`savedCardNotificationPath`). Both settle the same stored enrollment the same way, so a notification may reach either, and two at once save one card. One answer differs on purpose: when the notification's body never fully arrives, this route answers 500 so Nexi may send it again, as `/webhooks/nexi` does, while the website answers 400. The next section covers moving the URL.
- The production deploy checks `https://workspace-webhooks-967395433381.europe-west1.run.app/health` anonymously after promoting Cloud Run and before promoting Vercel.

## Moving the saved-card notification URL

Until the website route is gone, both `saved-card-webhook-disposition.ts` files decide what Nexi is answered: the website's for its route, the backend package's for this one. Change them together.

Nexi keeps the notification URL an enrollment's hosted page was created with, so changing `savedCardNotificationPath` affects new enrollments only. Before removing the website route:

1. Serve `/webhooks/nexi/cards` in production first, then release the URL change. Previews have no webhooks service, so they keep the website route.
2. Count from the moment nothing can start an enrollment with the old URL: the website and the API both start them, and a rollback or an older website deployment still in use does too.
3. Wait at least 24 hours from then. An enrollment settles within 2 hours of its start (`enrollmentResolutionWindow`), but only when something checks it, and a late success still saves the card. Nexi documents neither an expiry for its hosted page nor a retry schedule.
4. Check that the website route received no notification in the last 24 hours and that no pending enrollment predates the change. Then remove it, once previews have another receiver.

The customer's return page and the card list also settle a pending enrollment, so a lost notification delays a card rather than losing it, unless the enrollment was already closed as failed.

## Releases

- The release flow treats the webhooks service as a worker: settlement waits until it runs the promoted image. The foundation apply excludes it and its domain mapping, and the candidate stage leaves it alone, so the first cutover after it is added creates it.
- The baseline accepts a live stack without the webhooks service and records `webhooksPresent`. A restore to a baseline without it removes the service, its domain mapping and its secret grants, then settles on the other three services. A restore whose apply is interrupted and later recovered declares the service again.
- Every image a release can restore to must mount the `webhooks` role. Ship the role and its routes in a release with no webhooks service declared, and let it serve production before merging the release that declares the service.

## Custom domain

Two GitHub variables in the `workspace-gcp-production` environment control the domain, and they are set apart on purpose:

- `WORKSPACE_WEBHOOKS_CUSTOM_DOMAIN` (for example `webhooks.workspace.deskohub.cz`) makes the stack map the domain to the service with the package's `DeskohubWorkspace.CloudRunDomainMapping` resource (Cloud Run Admin API v1 `domainmappings`, certificate mode automatic). Unset, no mapping is declared.
- `WORKSPACE_WEBHOOKS_ORIGIN` (for example `https://webhooks.workspace.deskohub.cz`) gives every backend workload `WORKSPACE_WEBHOOKS_ORIGIN`, which checkout hands Nexi for its notification URLs. The production deployment requires this setting. Google issues the mapped domain's certificate some time after the mapping exists, so set this only once the domain serves valid TLS.

Domain mappings are a Preview feature of Cloud Run (europe-west1 is supported). The API has no update method: changing the domain replaces the mapping.

Unverified: which deployer permission covers domain mappings. Google's create reference names `run.domainmappings.create`, but the Cloud Run IAM pages say domain mappings have no IAM permissions of their own and need project-level Editor. The deployer has `roles/run.admin` and no Editor role, and must not get Editor. Before setting the production variable, check as the deployer (for example `gcloud beta run domain-mappings list --region europe-west1 --project deskohub-workspace-production --impersonate-service-account workspace-deployer@deskohub-workspace-production.iam.gserviceaccount.com`). If the deployer is refused, leave `WORKSPACE_WEBHOOKS_CUSTOM_DOMAIN` unset, create the mapping once as a project owner (`gcloud beta run domain-mappings create --service workspace-webhooks --domain <domain> --region europe-west1 --project deskohub-workspace-production`), and keep it outside the stack. Set `WORKSPACE_WEBHOOKS_ORIGIN` as usual once it serves TLS.

## Owner setup

Before merging the first release that declares the service:

1. Re-run `scripts/bootstrap-production-wif.sh`. It creates `workspace-webhooks` and lets the deployer act as it.
2. Mirror `DOTYPOS_RESERVATION_WEBHOOK_SECRET` from Vercel into the Secret Manager secret `workspace-dotypos-reservation-webhook-secret`. Grant the deployer `projects/deskohub-workspace-production/roles/workspaceSecretIamManager` on that secret, then set `GCP_PRODUCTION_DOTYPOS_RESERVATION_WEBHOOK_SECRET_VERSION` in the `workspace-gcp-production` environment to the pinned version. Pin `GCP_PRODUCTION_RESEND_WEBHOOK_SECRET_VERSION`, `GCP_PRODUCTION_POSTHOG_EMAIL_WEBHOOK_SIGNING_SECRET_VERSION` and `GCP_PRODUCTION_ANALYTICS_WAREHOUSE_SOURCE_TOKEN_VERSION` the same way if they are not pinned yet.

To map the custom domain after the service serves, in this order:

1. In Google Search Console, verify `deskohub.cz` and add `workspace-deployer@deskohub-workspace-production.iam.gserviceaccount.com` under Verified owners. A domain is verified only for the account that verified it, so the deployer must be listed before it can map a subdomain.
2. Keep `WORKSPACE_WEBHOOKS_ORIGIN` on a working service URL while setting `WORKSPACE_WEBHOOKS_CUSTOM_DOMAIN` and deploying the mapping.
3. Create every DNS record the mapping reports under `resourceRecords`. The deploy logs them, the stack output `webhooksDnsRecords` carries them, and `gcloud beta run domain-mappings describe --domain <domain> --region europe-west1 --project deskohub-workspace-production` shows them. Use those values, not a remembered CNAME target.
4. Wait until `https://<domain>/health` answers `ok` over valid TLS.
5. Set `WORKSPACE_WEBHOOKS_ORIGIN=https://<domain>` and let the next production deploy run.
6. Switch the provider dashboards (below).

## Provider URL cutover

Change providers one at a time, in this order for each:

1. Deploy, then check `/health` on the run.app URL and on the custom domain.
2. Point the provider at `https://<domain>/webhooks/<provider>` (or `/analytics-warehouse/dotypos-customers` for the warehouse pull). Nexi's notification URL follows `WORKSPACE_WEBHOOKS_ORIGIN` for new payments; Resend, PostHog, Dotypos, Cloudinary and the warehouse are changed in their dashboards.
3. Monitor the service request logs and provider delivery status for 24 hours. Keep the previous endpoint available throughout the switch.
4. The migrated Vercel webhook and warehouse routes have been retired. A rollback to those paths requires restoring their handlers before switching providers back.

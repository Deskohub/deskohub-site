---
name: deskohub-workspace-operations
description: Workspace production diagnostics, logs, redaction, PostHog, Cloudinary, or Dotypos incidents; shared issue pool, incident dispatcher or worker; PostHog campaign email setup, webhook, status cron, or fallback; migrations, deployments, releases, preview databases; workspace-webhooks Cloud Run service, public invoker, webhooks custom domain, domain mapping, provider webhook URL cutover.
---

# Deskohub Workspace operations

Read the reference for the active operation:

- Production diagnostics, log inspection, redaction, or provider incidents: [references/diagnostics.md](references/diagnostics.md).
- Schema migrations, production database changes, deployments, releases, or preview databases: [references/database-and-releases.md](references/database-and-releases.md).
- The public `workspace-webhooks` Cloud Run service, its custom domain mapping, owner setup, or moving provider webhook URLs off Vercel: [references/webhooks-service.md](references/webhooks-service.md).
- Backend preview pilot, Cloud Run tags, generation binding, live VS#1 proof, and teardown: [references/backend-preview-pilot.md](references/backend-preview-pilot.md).
- PostHog campaign email: sender channel, DNS, secret key, webhook destination, status cron, sending limits, or fallback to Resend: [references/posthog-email-delivery.md](references/posthog-email-delivery.md).
- A scheduled PostHog incident dispatcher pass: [references/posthog-agent-dispatcher.md](references/posthog-agent-dispatcher.md).
- An incident worker assigned to a PostHog GitHub issue: [references/posthog-agent-worker.md](references/posthog-agent-worker.md).
- Shared GitHub issue pool, deterministic collectors, T3 Code pool workflows, approvals, or the systemd-to-workflows cutover: [references/issue-pool.md](references/issue-pool.md).
- Reserved Desk belongings left after paid access ends or a renewal fails: [retrieval requests](references/reserved-desk-retrieval.md).
- Unlimited auto-renewal cancellation requests received at `workspace@deskohub.cz`: [references/unlimited-auto-renewal-email-cancellation.md](references/unlimited-auto-renewal-email-cancellation.md).

Read both diagnostics and releases when an investigation crosses database and runtime-log boundaries.

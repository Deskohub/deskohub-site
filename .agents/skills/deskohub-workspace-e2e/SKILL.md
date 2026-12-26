---
name: deskohub-workspace-e2e
description: Workspace E2E, Playwright, protected preview, exact-SHA run, nightly E2E, nightly cases, automation journey, checkout or account lane, Nexi sandbox, webhook replay, E2E fixtures, MCP OAuth agent booking, CIMD test agent, date shard, E2E failure triage, flaky E2E, agent task evals, browser agent harness, agent eval results.
---

# Deskohub Workspace E2E

The code is the source of truth for automated runs. Start from these files in `apps/deskohub-workspace/`:

- `scripts/workspace-e2e.ts`: the entry point (`test:e2e`). It launches the checkout and instant-navigation Playwright configs concurrently.
- `playwright.e2e.config.ts`: the checkout and account project graph. Cases live in `e2e/playwright-checkout/`, `e2e/account/`, `e2e/access-codes/`, `e2e/email-campaigns/`, `e2e/administrators/`, and `e2e/cases/`.
- `playwright.instant-navigation.config.ts`: navigation tests in `e2e/instant-navigation/`; only the administration navigation seeds data (one synthetic administrator).
- `e2e/e2e-env.ts`: the only `process.env` boundary for the runner.
- `e2e/timeouts.ts`: every E2E timeout, poll interval, and watchdog.
- `.github/workflows/workspace-e2e.yml`: the CI workflow.

If a reference disagrees with the runner, follow the runner and fix the reference in the same change.

## Read the reference for your task

- Running E2E, CI workflow, nightly run, preview target, environment variables, preview database, local checks: [preview workflow](references/preview-workflow.md).
- Playwright projects, case pool, account lane, workers, hosted-payment permit, fail-fast cleanup, date shards, coordination database, webhook replay permit, Dotypos capacity, trace contract: [suite orchestration](references/suite-orchestration.md).
- Discount, Calendar, customer, account, email, admin, access-code, email-campaign, or customer agent OAuth client fixtures and synthetic data: [fixtures](references/fixtures.md).
- Writing browser steps (hydration, forms, tooltips, streamed pages, assertions): [browser driving](references/browser-driving.md).
- Diagnosing a failed run or a known provider failure: [failure triage](references/failure-triage.md).
- Hosted payment page, sandbox restart, currency override: [Nexi sandbox](references/nexi-sandbox.md).
- Referral cases, seeded sessions, referral cookie, account identity journals, share-link account case: [referral cases](references/referral-lane.md).
- Agent task evals (browser agents on a preview, harness contract, running a run set, reading results): [agent evals](references/agent-evals.md).
- Checkout persistence and lifecycle: [checkout lifecycle](../deskohub-workspace-checkout/references/lifecycle.md).

Before you inspect production or provider logs, read [operations diagnostics](../deskohub-workspace-operations/references/diagnostics.md) and apply its redaction rules.

## Always apply

- Run full E2E only against the protected immutable Vercel Git preview of the exact committed and pushed SHA. Uncommitted code has no preview; never report it as tested through an older deployment.
- Never deploy, alias, or reconfigure Vercel from the runner, and keep Deployment Protection on. Use the automation-bypass flow.
- Exercise the same route and workflow a real request uses. Set up state through approved integrations and fixtures; never add query parameters, runtime branches, or other bypasses to the app for E2E.
- Use synthetic data only. Build every email recipient with `testEmailAddress` from `@deskohub/test-email`; never sign in as or copy a real customer into a preview.
- Keep timeouts in `e2e/timeouts.ts`; the runner accepts no environment overrides. Express each case as named semantic steps, each with a focused timeout, inside a case watchdog.
- Never resubmit a state-creating checkout or payment request. Use the same order’s Try payment again flow for classified Nexi sandbox rejections and for recorded Nexi connection failures in fallback mode.
- When the app has a transition for the state a fixture needs, run the app's module instead of copying its SQL: provide it with `WorkspaceDatabase.make` over the E2E client, as `retireRejectedAttempt` and `removeSyntheticAuthUser` do. Such a module's `Default` needs only `WorkspaceDatabase`, and nothing it imports statically may reach `@/env`: the database service loads its environment-bound provider lazily, and the E2E client never builds it.
- Never write an outcome the case exists to prove. A paid case waits for the app to deliver the booking with `waitForAppDelivery`, and fails when it doesn't.
- Provider request timeouts stay tight in production and are longer elsewhere. Calendar uses 5 seconds in production and 15 seconds elsewhere, with one retry ([Calendar time budgets](../deskohub-workspace-checkout/references/pricing.md#calendar-time-budgets)). Nexi uses 5 and 30 seconds ([Nexi timeouts](../deskohub-workspace-checkout/references/lifecycle.md#timeouts)). Dotypos uses `DOTYPOS_API_TIMEOUT`, 30 seconds by default, in every deployment ([Dotypos request timeouts](../deskohub-dotypos/SKILL.md#request-timeouts)). When you change one, check that every page, action, and E2E deadline wrapping it still fits, such as `getCheckoutSubmitDeadline`.
- Never print preview URLs, connection strings, provider or customer identifiers, magic links, or secrets in logs, traces, annotations, or artifacts.
- Before trusting or asserting on message text, run `bun turbo i18n:compile --filter=deskohub-workspace`. Paraglide output can lag `packages/i18n/messages/**/*.json`.
- `e2e:capacity`, the stale-reservation cleanup, the failure-only `e2e:account-state`, and everything under `e2e/integrations/` run in trees where `i18n:compile` hasn't run, so nothing they load, however indirectly, may import an i18n barrel or Paraglide output. `db/schema` is in that graph, so it takes runtime values only from message-free modules, such as `features/reservation/reservation-purpose.ts`, never from validation schemas with localized messages. Take locale facts from `@deskohub/i18n/locale-registry` or `@/features/i18n/phone-region`. A Biome override bans the direct imports, and `scripts/workspace-e2e-precompile-entries.test.ts` checks each entry's runtime import graph; add a new entry of that kind to both.

Update this skill when developer feedback changes the E2E workflow or exposes another durable failure mode.

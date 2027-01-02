# Workspace feature parity

**Every feature must work across the web frontend, the app frontend, MCP and the CLI.** The same authorized user should be able to discover it, perform it, inspect the result and manage it afterwards. Interactions can differ. The outcome, business rules and protections must agree. Check the website and the Expo app separately, including the installed app and its PWA build.

See the [capability port migration plan](workspace-port-migration.md) for implementation order, acceptance and rollback.

## Start with the user’s goal

1. Name the actor and the complete use case. List prerequisites, changes of state, cancellation, failure recovery, notifications and what the user sees next. Find the affected rows below and add any missing ones.
2. Trace the inbound port to its application service and domain rules. Implement the rules once. Connect each frontend, tool and command through its authorized adapter. Preserve account ownership, scopes, admin roles, explicit consent, idempotency, privacy and rollout gates.
3. Exercise each surface with equivalent inputs and compare outcomes, including denied requests and failed or repeated submissions. Check real serialization, UI and copy in both frontends, tool discovery and invocation, CLI help and execution. For a required human step such as provider authentication, test the handoff, return and status recovery. Use synthetic data.
4. Update this inventory and report evidence by surface in the PR. Identify every missing, gated, partial or unverified path. If access rules or platform constraints prevent parity, explain the constraint and keep the gap open. A narrower delivery needs explicit user agreement. Never expand privileges to make a row look complete.

## Inventory

Pre-migration source baseline [ad4c76f683](https://github.com/Deskohub/deskohub-site/commit/ad4c76f683). The rows include the changes in the [migration plan](workspace-port-migration.md). This is a source audit of Deskohub Workspace, including its staff operations. The separate Boardgame Bar and portal products are outside this service. Rows describe implementation, not a live availability guarantee. A flag, audience restriction, client policy or deployed version can narrow availability.

| Use cases | Where to check |
| --- | --- |
| Discover the venue, compare offerings, contact support, read documents, install and update | [Public site and distribution](#public-site-and-distribution) |
| Sign in, manage a profile, identity, account, privacy, referrals, invoices and withdrawal | [Account matrix](workspace-account-parity.md) |
| Choose a space, price, book, pay, invite, enter, manage and recover a reservation | [Booking matrix](workspace-booking-parity.md) |
| Buy, gift, use or renew a pass, change a card and stop renewal | [Passes and subscriptions](workspace-pass-parity.md) |
| Operate the business as staff, including reporting, campaigns, payments and access | [Administration matrix](workspace-admin-parity.md) |
| Look up exact RPC operations and customer HTTP routes | [Contract index](workspace-port-index.md) |
| Follow provider callbacks, delayed work and support infrastructure | [Service boundaries](#service-boundaries) |

Read cells as evidence of what a user can do. **Direct** means a surface implements the stated task. **Handoff** means the user must continue elsewhere. **Partial** means only the named subset exists. **Gated** describes a release condition independent of implementation. **Gap** means no matching path was found. An internal trigger is outside the user interface. An admin operation does not fill a customer gap, even when both act on the same record.

## Where users encounter gaps

| User goal | Where the path breaks | First boundary to inspect |
| --- | --- | --- |
| Manage automatic renewal | App users can check and stop renewal. Enrollment and verified replacement use a website handoff. MCP can check status. CLI hands off all subscription operations. | [Passes and subscriptions](workspace-pass-parity.md) and [implementation plan](workspace-port-migration.md) |
| Find bookings as an invitee | The app lists invitations. On the web, invitees can follow individual links. | [Booking and invitations](workspace-booking-parity.md) and the account reservation list |
| Select a payment method | The website and app offer eligible saved cards through Nexi. MCP and CLI customers choose and verify cards in the signed-in website. QR transfers are available only on the website. | [Booking and payment](workspace-booking-parity.md) and the customer checkout request |
| Manage cards or export invoice history | Linked app customers manage saved cards in Payment methods. Invoice CSV export is completed in website Billing, which the app can open. MCP `open_billing` and CLI `customer billing` provide the signed-in Billing handoff. Staff invoice commands use administration permissions. | [Account matrix](workspace-account-parity.md) and [booking and payment](workspace-booking-parity.md) |
| Use an assistant or terminal as a customer | Both support public discovery. Remote tools have scoped customer reads, purchase flows and Billing handoffs. Google sign-in runs in the browser for MCP authorization and `dhw customer session sign-in`. The CLI has no customer session and provides browser handoffs for Billing, reservation checkout and status, and subscription management. | [Customer tools and staff operations](workspace-port-index.md) and their caller policies |
| Operate passes, settlement and reports as staff | The web administrator has capabilities absent from the shared staff API. The app opens the protected website for administrators, which is an [approved exception](workspace-admin-parity.md#approved-app-exception). | [Administration matrix](workspace-admin-parity.md) and the staff operation declarations |

## Ports and adapters

```text
Website pages and actions ── local calls or Workspace RPC ─────┐
Expo native and PWA ──────── customer HTTP API and Better Auth ┤
Remote MCP and WebMCP ────── tool handlers and caller scopes ──┼→ application ports → use cases → domain rules
dhw CLI and admin MCP ────── public reads or staff API ────────┤                         │
Provider callbacks, jobs ─── authenticated event handlers ─────┘                         ↓
                                                              outbound ports → persistence, payments,
                                                              capacity, access, accounting and delivery
```

This is a map of responsibilities. The implementation includes local calls, RPC and HTTP, and some use cases still live in a single frontend. A transport method is evidence for one boundary only. An application port is the operation the business needs, such as stopping a renewal. A route, command or tool adapts a caller to it. Repositories and provider clients implement the outbound dependencies.

| Boundary | Code to follow |
| --- | --- |
| Domain and application | [Workspace domain](../../../../packages/workspace-domain/src/features) owns shared rules and values. [Workspace backend](../../../../packages/workspace-backend/src/features) composes services, repositories and provider operations. Also check [website features](../../../../apps/deskohub-workspace/features) for local actions and UI-only policy. |
| Web | [Next routes](../../../../apps/deskohub-workspace/app) → page, client state and server action → local service or [Workspace RPC](../../../../packages/workspace-rpc/src/workspace-rpcs.ts) → [API process](../../../../apps/deskohub-workspace-api/src/routes.ts). Check both local and remote behavior. |
| App | [Expo Router](../../../../apps/deskohub-mobile/app) → [screens and requests](../../../../apps/deskohub-mobile/src) → [customer HTTP contract](../../../../packages/workspace-customer-api/src/workspace-customer-api.ts) → [handlers and layers](../../../../packages/workspace-backend/src/features/customer-api). Authentication also uses Better Auth. Opening a website from the app is a handoff. |
| Customer MCP | [Remote route](../../../../apps/deskohub-workspace/app/api/mcp/route.ts) → [client-specific catalog](../../../../packages/workspace-backend/src/features/agent-tools/customer-agent-catalog.ts) → tool handler. Inspect the advertised schema, granted scopes and actual result. The ChatGPT listing restricts checkout and pass funding. |
| Browser tools | [WebMCP registration](../../../../apps/deskohub-workspace/features/agent-tools/webmcp/register-site-tools.ts) filters site tools and conditionally adds [browser pass tools](../../../../packages/workspace-backend/src/features/agent-tools/agent-pass-tools.ts). [Form preparation](../../../../apps/deskohub-workspace/features/agent-tools/webmcp/prepare-reservation-site-tool.ts) depends on the active page. Browser sessions and remote OAuth grants are different callers. |
| Staff | [Administration tools](../../../../packages/workspace-backend/src/features/administration-agent-tools/administration-agent-tools.ts) and [dhw commands](../../../../apps/dhw/src/command.ts) use [administration contracts](../../../../packages/workspace-admin-api/src). Check actual tool and command registration independently. The current CLI is administrative. There is no general customer CLI session. |
| Release | Check the [flag definitions and snapshot](../../../../packages/workspace-domain/src/features/feature-flags/generated) plus the decision at the point of use. Keep a safe management and recovery path for existing obligations when new sales are disabled. |

## Public site and distribution

| Capability and core source | Web | App | Customer MCP and WebMCP | dhw CLI |
| --- | --- | --- | --- | --- |
| Venue name, location and opening hours · [offering data](../../../../packages/workspace-backend/src/features/agent-tools/list-offerings.tool.ts) | [Public pages](../../../../apps/deskohub-workspace/features/public-pages), map and contact | [Establishment](../../../../apps/deskohub-mobile/src/account/reservations/establishment.ts) supplies address and map links | `list_offerings` includes address and hours | Public `customer offerings` |
| Browse services, prices, sales, add-ons and limits · [pricing](../../../../apps/deskohub-workspace/features/pricing) | Pricing and product pages | [Booking selection](../../../../apps/deskohub-mobile/src/booking) and [pass offers](../../../../apps/deskohub-mobile/src/passes/pass-offers.ts) | `list_offerings` and `get_quote` cover bookings. Use `passes.offers` for the pricing page | Public `customer quote` |
| Venue pages, gallery, team, TTRPG room and FAQs · [gallery](../../../../packages/workspace-backend/src/features/gallery), [occupancy](../../../../packages/workspace-backend/src/features/faq/backend/faq-occupancy.ts) | [Site routes](../../../../apps/deskohub-workspace/app/%5Blocale%5D/%28site%29/%28full-header%29) and [FAQ entries](../../../../apps/deskohub-workspace/features/faq/faq-entries.ts) | Gallery and FAQ links are available from the account resources before and after sign-in | `open_account_action` with `resources.gallery` and `resources.faq` | `customer resources gallery` and `customer resources faq` |
| Contact and confirmation · [Contact service](../../../../packages/workspace-backend/src/features/contact/backend/contact.service.ts) | [Form and actions](../../../../apps/deskohub-workspace/features/contact) | [Prefilled website handoff](../../../../apps/deskohub-mobile/src/routing/open-contact-page.ts) | `resources.contact` opens the form | `customer resources contact` |
| Public legal documents, house rules and localized versions · [legal](../../../../apps/deskohub-workspace/features/legal) | HTML, in-app pages and Markdown | Booking disclosures and [in-app documents](../../../../apps/deskohub-workspace/app/%5Blocale%5D/in-app) | `resources.privacy` for documents. Checkout handoff for personal acceptance | `customer resources privacy` and checkout handoff |
| Developer and assistant discovery · [developer pages](../../../../apps/deskohub-workspace/features/developers) | Developer guides, AI assistants, OpenAPI, Markdown and `llms.txt` | Account connection management, see account matrix | Catalog and instructions vary by client and scope | [Command help and local configuration](../../../../apps/dhw/src) for staff |
| Install and update · [mobile release service](../../../../packages/workspace-backend/src/features/mobile) | Android downloads, PWA distribution and update endpoints | [Update checks and recovery](../../../../apps/deskohub-mobile/src/updates) | `resources.android` links to the Android page | `customer resources android` and [CLI updates](../../../../apps/dhw/src/update) |

## Service boundaries

These drive or support user journeys. Compare the observable outcomes on each surface. Internal jobs, credentials and provider callbacks are not customer commands.

| Boundary | Inbound driver and outbound dependencies | User-visible result |
| --- | --- | --- |
| Reservation, checkout and pass settlement | [API workers](../../../../apps/deskohub-workspace-api/src) and [webhooks](../../../../apps/deskohub-workspace-api/src/webhooks) process holds, capture, late recovery, refunds, Fio movements, fulfillment and retries. [Backend workers](../../../../packages/workspace-backend/src/workers) use stored orders, capacity and payment providers. | Order status, access, booking availability, refund state, invoices and receipts |
| Invitations, messages and scheduled work | [Queue handlers](../../../../apps/deskohub-workspace/app/api/queues/workspace), [campaigns](../../../../packages/workspace-backend/src/features/email-campaigns) and [email delivery](../../../../packages/workspace-backend/src/features/emails) handle notices, retention, automation, sends, provider delivery reports and preferences. | Invitations, reminders, unsubscribe, delivery and retry outcomes |
| Identity, trust and machine access | [Account](../../../../packages/workspace-backend/src/features/account), [review accounts](../../../../packages/workspace-backend/src/features/review-accounts), [feature gates](../../../../packages/workspace-backend/src/features/feature-flags) and [agent admission](../../../../packages/workspace-backend/src/features/agent-tools/agent-tool-admission.service.ts) enforce identity, session cleanup, review isolation, permissions, budgets and eligibility. | Available actions, simulated review data, authentication and refusals |
| Data and infrastructure | [Database](../../../../packages/workspace-backend/src/db), [warehouse feed](../../../../packages/workspace-backend/src/features/analytics-warehouse), [cache invalidation](../../../../packages/workspace-backend/src/workers/cache-invalidation.ts), gallery webhooks, release publishing and [edge forwarding](../../../../packages/workspace-rpc/src/edge-gateway.ts) | Fresh reads, media, version compatibility and operational reporting |

For changes spanning boundaries, follow at least one successful interaction and one refusal or recovery through the real adapter. For example, a card replacement needs the pending holding, a serialized eligibility flag, the replacement order ID, the action, provider verification and the updated account view. See the [RPC compatibility test](../../../../packages/workspace-rpc/wire-compatibility.test.ts) and [account controls](../../../../apps/deskohub-workspace/features/account/components/account-unlimited-auto-renewal.tsx).

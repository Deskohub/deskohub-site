# Migrating Workspace to capability ports

[Journey inventory](workspace-feature-parity.md) · [Transport operations](workspace-port-index.md) · [Shared port contracts](../../../../packages/workspace-ports/src/index.ts)

## Target and ownership

Workspace owns the inbound contracts. Group operations that change together into capabilities, then compose capabilities into public, customer and administration audiences. Web, Expo (native and PWA), MCP and dhw must cover each audience. Preserve separate principals. A customer session, an agent grant and a staff session confer different authority. An audience describes the capabilities a surface must provide. Each request still needs its own authorization.

Keep Effect services in the backend. Domain rules, persistence, provider access and settlement stay behind those services. Web actions, customer HTTP handlers, RPC handlers, tools and commands translate the request and its result. Jobs and provider callbacks have machine authority and stay outside the interactive audience contracts. Keep public browser tools distinct from authenticated remote MCP.

## Sequence and acceptance criteria

1. **Inventory and boundaries.** Trace every registered operation to its actor, service, transport and visible control. Record local-only behavior such as calendar export separately. Preserve the existing transport names, supported client versions, role restrictions and rollout switches.
2. **Structural enforcement.** Define the operation names once. Construct each adapter from required mapped keys and concrete handlers. Keep the actual signatures with `satisfies`. Register from these objects or use their members at the actual call sites. A newly required operation must break each incomplete adapter during typechecking. A new capability must break every surface that lacks a binding. Never supply no-op handlers, broad assertions, disabled buttons or optional keys to turn a missing implementation green.
3. **Unlimited.** Route enrollment through eligible checkout with separate consent. Read the owner's renewal state and allow cancellation independently of new sales. Preserve the existing card until the provider confirms a replacement. Keep saved cards separate from the recurring contract. If a browser must finish an action, return the authenticated destination and an explicit pending outcome. A link cannot establish completion. Read authoritative state again after returning.
4. **Public and booking.** Move offering discovery, availability and quotes before checkout and invitation management. Keep public access separate from personalized funding. Cover meeting rooms, coworking, office and Team Table variants. Retain the final availability check, terms evidence, signed payment flow, recovery and idempotency. Include invited bookings, calendar export and post-order invoices.
5. **Account and passes.** Migrate session, profile, passkeys, referrals, assistant grants, privacy, withdrawal, invoices and payment methods. Map pass checkout, gifts, redemption, reservation funding, manual extension and access. Keep customer-only data behind the signed-in boundary. Never route a customer through staff credentials.
6. **Administration.** Use the existing administration API and its mutation variants as the source for staff operations. Keep CLI bootstrap separate. Derive staff tools from annotations and require concrete command coverage. Connect each protected staff screen to the same use cases. Bring web-only pass support, reconciliation and exports into the staff contract before claiming parity. Keep customer surfaces free of staff data until the server verifies the role.
7. **Retire legacy paths by capability.** Follow the inventory from the entry point to the core and back. Replace old registrations and remove unused duplicates in the same migration. Keep deployed RPC, HTTP, mobile and CLI clients working. Record any missing native path or constrained handoff in the journey matrix. A capability with open gaps remains unfinished.
8. **Release.** Typecheck every consuming project. Independently validate successful use, refusal, cancellation, recovery, serialization and human confirmation. Behavioral checks verify outcomes. Compilation enforces completeness. Verify on synthetic data, obtain independent review, then supervise CI, merge and deployment. Keep renewal activation, live billing and publication of revised terms behind separate production approval.

## Switching a website call to the backend

A website call to the backend has one code path. Production sends it to the Workspace API. A preview or development server with no `WORKSPACE_API_ORIGIN` serves the same request itself, through the same RPC handlers, serialization and middleware. The caller never learns which, so a feature can't skip the backend in production while every test passes.

To switch a caller:

1. Confirm the released backend serves the RPC. Otherwise ship its handler first and switch the caller in a later release. The backend deploys before its callers.
2. Write the call as `callWorkspaceBackend(caller, deadline, (client) => …)` from `shared/rpc/workspace-backend-call.server.ts`. Build `caller` with the narrowest `RequestCaller` that works: `customer` forwards only the session cookie. Skip the call when the request carries nothing the answer depends on, such as no session cookie.
3. Delete the local branch in the same change: the local service, its database or provider read, and the `transport === "local"` test. Don't read a `*Backend` transport setting.
4. Choose what a failure means for the visitor and a deadline that fits the page. Backend failures, a missing origin and the deadline all arrive as typed errors. Never answer one from a local read.
5. Apply the cache tags the RPC returns, as its other callers do (`shared/backend/cache-invalidation.ts`). Tags the handler queues instead are applied after the response.
6. Call it where the page already reads the request, never inside `"use cache"` or a prerender. The first call in a fresh preview or development process also starts the backend there, which can take seconds and isn't counted against the deadline.
7. Test the caller with `suppliedWorkspaceRpcClient`, and the handler in `packages/workspace-backend`. Remove the caller's local services from the frontend boundary allowlist.

`isCustomerSignedIn` (`features/account/server/customer-session.server.ts`) is the worked example.

The pieces, all in `shared/rpc`:

- `WorkspaceRpcConnection` chooses the host. It serves in-process only when no origin is configured, every stage the deployment names is `development` or `preview`, and the host isn't a container. Production without an origin is refused.
- `in-process-workspace-backend.server.ts` is the host. It gives `applicationRpcRoutes` the website's queue, flag sources, sign-in and database pool. A new service in `ApplicationRpcHost` must be supplied there and in `WorkspaceBackendLive`; neither compiles without it. Keep handlers free of host choices.
- `next.config.mjs` replaces that module with `excluded-workspace-backend.server.ts` in every build that isn't a preview or development build. `in-process-workspace-backend.build.test.ts` fails if a production build holds the backend again.
- Installed previews and the manual pilot keep their own bound API and its refusals. `callWorkspaceBackend` finds their binding itself.

Calls that still branch on a transport setting keep their local code until their capability's parity is proven. The sign-in, customer API, assistant and `dhw` surfaces behind `EdgeGateway.forward` are wired in-process, but no caller uses them there yet. Prove each one when its caller switches.

## Change and rollback

Add compatible contracts and server support before dependent clients. Old clients must tolerate additional fields. New clients must handle an older server without implying a successful mutation. The RPC client reports a method the backend doesn't have as `BackendUnavailable` with reason `unsupported`; a read the page can do without, such as an alert, uses `orWhenUnsupported` from `administration-transport.server.ts`. Merging to main publishes the native app update before the server release finishes, and the customer API refuses request fields it doesn't know. Ship the server support first and let the app send a new field in a later pull request, once that release is live. The app must still complete the request after a rollback. On rollback retain pending-payment reconciliation and access to cancellation. Revert the affected adapter and its contract change together. Never change grants or enable sales to make a demonstration work.

## Current migration boundary

The second migration starts from [83edfbc](https://github.com/Deskohub/deskohub-site/commit/83edfbcbd7cd57d0edb833b802f0e543439f95bf). Use a browser handoff where the surface cannot perform the operation directly with its existing principal. Each handoff must be visible to the user and distinguish pending action from success. Preserve direct handlers wherever the surface already has them. The type checker verifies adapter keys and registered transport coverage. It cannot verify that a customer completed a journey after switching surfaces.

The [audience contracts](../../../../packages/workspace-ports/src/audiences.ts) compose public discovery and resources, booking, Team Table, reservations, passes, subscriptions, account capabilities and staff workflows. The browser remains responsible for personal confirmation, credentials, legal acceptance and payment. [Web](../../../../apps/deskohub-workspace/features/workspace-ports.typecheck.ts), [Expo](../../../../apps/deskohub-mobile/src/workspace-ports.typecheck.ts), [remote MCP](../../../../packages/workspace-backend/src/features/administration-agent-tools/workspace-ports.typecheck.ts) and [dhw](../../../../apps/dhw/src/workspace-ports.typecheck.ts) compose their production bindings at compile time. This keeps server imports out of mobile and browser bundles. Each project names its composition file in `tsconfig.json` alongside the ordinary source includes. Deleting a composition file, omitting an operation or skipping a capability fails the consuming project’s ordinary typecheck. Compile-time coverage says nothing about whether a human can find or complete the action.

Check the production registration as well as the contract. The [CLI root](../../../../apps/dhw/src/command.ts) constructs its subcommands from the same adapters the compiler checks. The [staff MCP registry](../../../../packages/workspace-backend/src/features/administration-agent-tools/staff-ports.ts) supplies both the authorized tool list and its handler bindings. On the [web status page](../../../../apps/deskohub-workspace/features/checkout/components/checkout-status-page.tsx) and [app order screen](../../../../apps/deskohub-mobile/src/account/reservations/order-status-screen.tsx), the rendered slots require each registered control. Apply eligibility inside the slot. When verifying a migration in a disposable copy, remove a live registration and check that the consuming project fails to compile. A type-only list of components can survive removal of the controls from the UI.

The [transport migration ledger](../../../../packages/workspace-backend/src/features/ports/transport-migration.ts) checks the real RPC tags, customer HTTP and Better Auth client routes, and staff business references. There is no unassigned legacy set. Classify each operation once. The infrastructure exceptions cover machine traffic and mock provider controls. Map each new interactive transport to a shared journey. Keep provider callbacks and internal infrastructure separate. A local action can implement a capability without introducing a route.

The [subscription projection checks](../../../../packages/workspace-backend/src/features/ports/subscription-projections.ts) require even optional renewal fields to survive the account RPC. The app deliberately leaves provider-return verification with the website. Repeat this check for other data projections where losing an optional field would silently disable a control.

Use the [booking](workspace-booking-parity.md), [passes](workspace-pass-parity.md), [account](workspace-account-parity.md) and [staff](workspace-admin-parity.md) matrices to check the remaining paths. A handoff remains visible in the matrix even when the adapter satisfies its structural contract.

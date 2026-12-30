# Nexi sandbox

The mock case driver uses the exact preview's hosted page and exercises approval, decline with checkout retry, and late payment through the same checkout cases. Preview mode `mock` uses that driver directly. Preview mode `fallback` uses it only for a qualifying Nexi retry. [Preview payment modes](preview-workflow.md#run-e2e)

## Environment boundary

- Use the Nexi sandbox origin for local, preview, and automated testing and the live origin only in production. Pair each credential with its environment and terminal type, and keep the API key server-side.
- Get sandbox credentials and test cards from the approved Nexi source or the configured environment. Never commit, print, or copy them into a skill, log, issue, or PR.
- The sandbox merchant may support a different currency from the Workspace catalog. `NEXI_CHECKOUT_CURRENCY_OVERRIDE` changes only the Nexi adapter's session-creation and verification arguments. Quotes and persisted payment facts keep catalog currency, so E2E database assertions expect catalog currency. Reject the override in production or with the live origin.

## Payment contract

- Prefer implicit accounting for hosted checkout. A successful result may report an executed authorization with both authorized and captured amounts; don't require a separate capture. Use explicit accounting only when the app deliberately implements authorize-now, capture-later.
- Create the pay action with a stable local order ID. Result and notification URLs must be public HTTPS endpoints Nexi can reach.
- Treat notifications as triggers. Read the order from Nexi and compare order ID, amount, and currency before you change local payment state. Compare a security token only when Nexi returns one.
- Send the app correlation ID on session creation and order verification so calls can be traced without customer or payment data.
- The hosted UI, 3DS stub, wording, and cancellation controls belong to Nexi. Assert the state before redirect, the verified notification, and the result and status experience after return. Cover a successful payment and an unsuccessful or cancelled return followed by the Workspace retry path.

## Hosted page driver

The sandbox renders each card field in its own iframe and Continue, Pay, 3-D Secure, and Back to the shop in the main document. Drive it through `E2EBrowserSession` using main-document AI snapshots, which include iframe content with frame-scoped refs. Match fields and buttons by role and exact accessible name in the snapshot, then act on the observed ref with native `aria-ref` locators. Fill each field through its owning iframe locator. There is no selected-frame state to restore. Keep each action in its own `session.use` so an interrupted step starts no later action.

The sandbox fails on its own side. Known signs:

- `POST /fe/build/text/` returns 4xx or 5xx (typically 400 with `GW0027`) after Continue. Nexi treats it as a silent save error: the fields stay disabled and Pay never appears.
- The `/hpp/nexi/error` "Payment error" page.
- "OPS! Something went wrong" after a `validateAndPay` HTTP 500.

Fail fast with the `nexi_hosted_<step>_<state>` diagnostic code instead of waiting out the step timeout. Never reload the rejected page or resubmit card data into it.

## Failed and cancelled payments

The hosted page has no cancel control that Nexi records. The card step offers only Continue, and the Pay step's Back stays on Nexi. Browser Back to the cancel URL leaves the order with no operations, so the Workspace payment stays `pending` until hold cleanup. The cancelled cases therefore inject their terminal state after Nexi opens.

A real failure comes from the 3-D Secure stub. Its "Autenticazione fallita" (`challenge_failure`) choice records an `AUTHORIZATION` with result `THREEDS_FAILED` and ends on the `/hpp/nexi/error` "Payment error" page. That page's Back to the shop goes to the result URL. Accept the error page only after the driver has chosen that failure (`challengeOutcome: "failed"`); before that it is still a sandbox rejection. The `payment-authentication-failed` case returns through the real result URL. The status page then reconciles the order with Nexi to `failed` (`nexi_payment_failed`), with no webhook replay, and the case follows Try again.

For failed `/fe/build/` responses, the failure `network.har` keeps only provider error codes (`errors[].code`), workflow enums (`event`, `state`, `workflowState`), and `fieldStatus` events with known field IDs; everything else is redacted. Read those codes before you blame the sandbox. If one case is rejected repeatedly while other paid cases pass, reproduce its order values (amount, currency override, customer info) directly against the sandbox before rerunning.

## Sandbox restart

`completeHostedCheckoutPayment` in `e2e/cases/checkout.ts` restarts a sandbox-rejected payment up to `nexiSandboxMaxRestarts` times (2, so up to 3 Nexi tries per hosted payment, including each of the two payments of `payment-authentication-failed`); `e2e/checkout/nexi-sandbox-retry.ts` decides. Only terminal provider pages qualify: `card_submission_rejected`, `provider_error_page`, or `provider_failure_page`. A step timeout, unknown or server-error state, or app assertion never qualifies. The step decides the rest:

- `card_entry` and `continue` come before any authorization request, so they always restart.
- `pay` restarts only if the driver never activated Pay. Once Pay is activated, Nexi may have authorized even if `validateAndPay` returned 5xx, and retiring the local attempt wouldn't cancel that, so the case fails.
- `challenge` and `return` follow authorization and never restart.

The late-payment cases use the same restarts. They release the hold through `beforeAuthorization`, which runs once Pay is ready and just before it is activated, for the attempt being paid. A rejection before Pay therefore restarts on a held reservation, and the payment is still authorized only after the hold is gone. Once the release starts, the attempt never restarts. These cases set `realProviderOnly`, so in `fallback` mode neither a failed connection to Nexi nor exhausting the Nexi restarts moves them to mock; both fail the case.

Each `restart-sandbox-rejected-payment` step (`restart-sandbox-rejected-payment` for the first restart, `restart-sandbox-rejected-payment-2` for the second):

1. Logs the diagnostic code and the code-only Nexi failure lines.
2. Retires the rejected attempt with `retireRejectedAttempt` (`e2e/checkout/lifecycle-fixtures.ts`), which runs the app's terminal transition, `PaymentTerminalTransitions.markTerminal`, with state `failed` and failure code `workspace_e2e_nexi_sandbox_rejected`. The attempt and reservation payment fail and the attempt's discount-code, voucher, and referral invitation claims are released; the hold stays, so cleanup is unchanged. When the app already cancelled or expired the attempt, the transition refuses with `PaymentLifecycleStateError` and the step accepts the checkout row if it shows the same attempt in an unpaid terminal state on a held reservation. If the 10-minute reservation hold already expired and cleanup cancelled it, the step fails explicitly with `reservation hold expired before the payment could restart` (unclassified as a Nexi failure, so it is never silently skipped); if the hold is still `held` with a minute or less remaining, `Try payment again` releases and re-acquires a fresh hold through `PaymentRetryHoldService`. Any other failure, such as a redeemed claim or a hold dropped before its deadline, fails the case.
3. Closes the hosted popup within `browserAction`, activates the checkout page, and waits `nexiSandboxRetryDelayMs`.
4. Reopens the saved checkout pay page URL, whose `payState` value is registered for redaction.

Normal Pay then creates a new attempt and Nexi order, and each `-retry` / `-retry-2` step asserts both IDs changed from every earlier rejected attempt. In `nexi` mode, a rejection after exhausting `nexiSandboxMaxRestarts` fails the case.

In `fallback` mode, a classified rejection after all `nexiSandboxMaxRestarts` Nexi restarts can qualify for mock fallback only if the
driver recorded `authorizationRequested === false`. The runner checks that the
tracked page and session belong to the newest Nexi attempt and that its
Playwright-owned case context has no second payable tab. It closes that popup
or replaces the hosted document in the checkout tab before retiring the
still-pending attempt with the unpaid outcome `fallback_eligible`. When the
runner cannot establish that control, the checkout fails. After marking the
attempt, the runner proceeds immediately through ordinary Try Again and Pay
to the mock session. A sandbox diagnostic stays distinct from an intentional
decline in the payment test.

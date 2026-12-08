---
name: verify-customer-account-lifecycle
description: Workspace customer account section lock, CustomerAccountSections recheck, withActiveAccount, first sign-in autoLinked, exact-email Dotypos link claim, profile completion, referral signup intent settlement, acceptReferral graph lock, account deletion retry, deletion marker, customer_accounts tombstone, cross-connection lock deadlock, TLA+, TLC, statechart.
---

# Verify customer account sign-in, signup code and deletion

From the repository root, run:

```sh
packages/workspace-backend/formal/customer-account-lifecycle/verify.sh
```

Install the repository dependencies first. A fresh worktree also needs the generated i18n messages (`bun run i18n:compile` in `packages/i18n`) and Igloohome client (`bun run generate` in `packages/igloohome`), or the tests fail to import them. The runner runs the fast account and referral unit tests with the Workspace `test` script. It then runs the bounded TLA+ model with TLC on Java: the rules that hold, one deliberate fault per rule, and the recorded findings. It downloads a pinned, checksum-verified TLC jar when `TLA2TOOLS` is unset. The whole run takes about 10 seconds.

While findings are open, the runner prints each finding's trace, ends with `Open findings on the faithful model: ...`, and exits 1. That ending means the code still matches the sync commit. Any other failure is new: a failing unit test, `A rule outside the recorded findings breaks`, `Expected <fault> to violate <rule>`, or `Finding <rule> no longer reproduces`.

Use /statechart to read each shortest counterexample in plain words and to regenerate the chart from the tracked model, config and view. Keep its output in a scratch directory. The model has more states than the chart budget, so the chart draws only the bug paths.

## Coverage

Code sync commit `b59e05d97d479313d28aba7d9c4e9061ab567f20`.

Paths are under `packages/workspace-backend/src/` unless they start with `apps/`.

- `features/account/backend/customer-account-sections.ts` `withActiveAccount` and its `recheck` (`session`, `active`, `present`), with `db/workspace-locks.ts` (`customerAccount` section and transaction keys, `referralGraph`) and `db/workspace-lock-ledger.ts` `takeTransactionLock` and `holdSections`. A section holds the account key on its own connection. A transaction under it may take a lower-ranked lock only with a bounded wait.
- `features/account/backend/held-customer-account-link.ts` `resolveHeldCustomerAccountLink` (`autoLinked`), run by `current-customer-account.ts` `resolveLink` and by `features/reservation/backend/read-access-authorization.ts`, both under the `session` recheck.
- `features/account/backend/customer-profile.service.ts` `createHeld` and `create`: resolve first, then `createCustomerProfile` and `links.claim` with the signup referral.
- `features/account/backend/customer-account-link.repository.ts` `claim` (link only a live account without a customer; insert the signup intent only when this claim creates the link) and `markDeletionRequested`; `customer-account.repository.ts` `tombstone`; `ensure-customer-account.ts`.
- `features/account/backend/signup-referral.ts` `recordSignupReferral`, `checkSignupReferral` and `settleSignupReferral`; `features/referrals/signup-intent.repository.ts` `settle`; `features/referrals/referral.service.ts` `acceptReferral` and `requireCurrentLink`; `features/referrals/referral-verdict.ts` `judgeExistingReferral`. Callers: `account-state.ts` (`acceptAutoLinkedReferral` from `auto-linked-referral.ts`, then `recordSignupReferral`) and `profile-completion.ts`.
- `features/referrals/referral-invitation-ledger.ts` `lockFirstBooking`: the graph lock's 5-second bounded wait under a signed-in checkout's account section.
- `features/account/backend/customer-account-deletion.ts` `expireLinkedDotyposProfile`, `features/account/auth/auth-server.ts` `beforeDelete`, `features/account/backend/current-account-deletion.ts` `requestAccountDeletion`, and Better Auth's delete-user route (`beforeDelete`, then `internalAdapter.deleteUser`).
- The runner's unit tests under `apps/deskohub-workspace/features/account/backend/` (sections, held link resolution, profile service, signup referral, deletion, current-account deletion) and `apps/deskohub-workspace/features/referrals/referral-verdict.test.ts`.
- `packages/workspace-backend/formal/customer-account-lifecycle/CustomerAccountLifecycle.tla` models one account and two exact-email Dotypos customers: one that may already exist (active or expired) and one that profile completion creates. Five flows run at once: first sign-in with `autoLinked` and its referral acceptance, profile completion with a typed signup code and its settlement, a second tab that settles the same code, deletion with crashes and one retry, and a signed-in checkout whose payment takes the referral graph lock. Each action comment names the code it stands for.

## Rules and counterexamples

| Rule | Promise | Deliberate fault |
| --- | --- | --- |
| `NoLinkWhileDeletionRequested` | No sign-in or completion links a Dotypos customer once the account awaits deletion. | The `session` and `active` rechecks tolerate the deletion marker. A deletion whose Dotypos step fails leaves the marker, and completion then links a customer. |
| `TombstoneHoldsNoCustomer` | A tombstoned account holds no Dotypos customer, so a deleted account never comes back. | `tombstone` keeps `dotypos_customer_id`. |
| `DeletedIdentityLeavesTombstone` | Once Better Auth removed the login, the durable account is a tombstone without a customer, and no signup intent remains. | Better Auth deletes the user although the `beforeDelete` hook failed. |
| `DeletedAccountProfilesExpired` | Once the login is gone, no Dotypos customer this account linked or created is still active. | Deletion skips `expireCustomer`. |
| `AutoLinkedOnlyForOwnClaim` | `autoLinked` is true only when this resolution's own claim created the link, so the remembered referral code and the signup code are never both recorded. | Sign-in resolves without the account section. Completion links and stores its code in between, and sign-in's claim then finds the link and still reports `autoLinked`. |
| `SignupOutcomeMatchesAttribution` | A settled signup code says applied exactly when the referral attribution exists. | Two tabs retry the code; the second `acceptReferral` reads `already_accepted` as a refusal and its settle wins. |
| `CHECK_DEADLOCK` (no cross-connection deadlock) | Every flow can always move or has finished. | The checkout payment waits on the graph lock without a bound. Sign-in's `acceptReferral` holds the graph lock and waits for the account key, which the checkout section holds while its payment waits for the graph lock. In the real code the lock ledger would refuse the unbounded wait as a lock-order defect. |

## Findings at the sync commit

- `DeletedAccountProfilesExpired` breaks. Policy says deletion expires the customer's Dotypos profile (`.agents/skills/deskohub-workspace-account/references/privacy-and-retention.md`), and `createHeld` knows a failed attempt can leave its profile unlinked ("the one an earlier attempt created before its link write failed"). The path: profile completion finds no exact-email customer, and `createCustomerProfile` creates one in Dotypos, but the response is lost or the `links.claim` transaction fails. The completion fails retryably and the account stays unlinked. The customer deletes the account instead of retrying. `expireLinkedDotyposProfile` asks only `findLink`, gets null, skips `expireCustomer`, and tombstones the account. Better Auth removes the login, and the profile the account created, with the customer's name, phone and billing, stays active in Dotypos. Whoever next signs in with that email auto-links it through the exact-email match. The two halves are each covered by a unit test at the sync commit: `customer-profile.service.test.ts` "a retry after the link write failed links the customer the first attempt created" and `customer-account-deletion.test.ts` "skips the provider when no link exists yet". The trace has not been replayed against Postgres or a live Dotypos. Whether deletion should expire an unlinked exact-email profile is the owner's call: such a profile can also be an older customer that the account never linked. Code fixes need the user's go-ahead.

Checked and closed at the sync commit:

- A deletion marker stops linking: every resolution and completion section rechecks it under the lock, and deletion writes it in its own transaction before any provider call.
- Retried deletion: a crash or provider failure after the marker leaves a retry that runs with the marker, expires the same link again (a missing profile is success), and keeps the first tombstone instant.
- `autoLinked` and the signup intent come from one claim each. The section serializes sign-in and completion, so only one of them creates the link.
- Two tabs settling the same code: the second acceptance reads `already_accepted`, and the conditional settle records one outcome.
- A signed-in checkout waiting on the graph lock under the account section times out after 5 seconds instead of deadlocking against `acceptReferral`.

## Assumptions and limits

One account and its login email. The referrer's account, its lock and its deletion are left out, as are the `customer_accounts_dotypos_customer_unique_idx` conflict with another account and the orphan sweep `tombstoneOrphanedAccounts`. Avatar and invitation removal are folded into deletion's retryable provider step. `requireCurrentIdentity` before `acceptReferral`'s locks is folded into the recheck under them. Only the checkout payment's bounded graph-lock branch is modeled; the `claimOf` branch takes the graph lock without a bound and is not checked here. Sign-in has a remembered referral code; completion has a typed one. Completion and deletion are retried at most once, and the process can die only during deletion. A new account signing in with the same email after deletion, which may reactivate the expired profile on purpose, is out of scope.

## Scratch check

Temporarily appending `&& false` to the deletion-marker check in the `recheck` of `customer-account-sections.ts` let `session` and `active` sections run for an account awaiting deletion. Following this skill, `verify.sh` failed in three unit tests (the sections test "does not start the section once the account awaits deletion", the held-link test "rereads the deletion marker inside the lock", and the profile test "stops creating once the account has requested deletion"). The model's matching fault is `recheckIgnoresMarker`. Restoring the line brought the runner back to the one recorded finding.

## Keeping the model synchronized

When a covered file changes, rerun the runner and read every new trace with /statechart. Replay its steps against the code, as a test where possible. If the code allows the trace, report it as a finding, add it to `findings` in `verify.sh`, and add it to this skill. Don't fix product code unless the user asks. If the model allows a step the code rules out, fix the model and keep the rule. When a fix lands, the runner says the finding no longer reproduces. Then remove it from `findings` and from this skill, and confirm its deliberate fault still breaks the rule. For an intended behavior change, update the model, the tests and the coverage record together. Advance the sync commit only after confirming that the model describes the code at the new commit. Use /maintain-formal-verification-skill when aligning the model after code changes.

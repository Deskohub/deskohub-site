---
name: verify-referrals-ledger
description: Workspace referral attribution, acceptReferral, referral cycle, self-referral, invitation claim reserve redeem release, late-payment recovery readmitReleased, first-booking admission, ReferralInvitationLedger, lockFirstBooking, referralGraph, referralFirstBooking, customerAccounts, account section, zero-total internal payment bounded wait, lock rank, deadlock, TLA+, TLC, statechart.
---

# Verify referral attribution, invitation claims and referral locks

From the repository root, run:

```sh
packages/workspace-backend/formal/referrals-ledger/verify.sh
```

Install the repository dependencies first. A fresh worktree also needs the generated i18n messages (`bun run i18n:compile` in `packages/i18n`) and Igloohome client (`bun run generate` in `packages/igloohome`), or the tests fail to import them. The runner first runs the fast referral unit tests with the Workspace `test` script. Then it runs the bounded TLA+ model with TLC on Java: the rules that hold, one deliberate fault per rule, and any recorded findings. When `TLA2TOOLS` is unset, it downloads a pinned TLC jar and verifies its checksum. The whole run takes about 20 seconds, and each TLC run about 3.

With no open findings, the runner ends with TLC's `Model checking completed. No error has been found.` and exits 0. Any other ending is new: a failing unit test, `A rule outside the recorded findings breaks`, `Expected <fault> to violate <rule>`, or `Finding <rule> no longer reproduces`.

Use /statechart to read each shortest counterexample in plain words, with the tracked model, config and view. Keep its output in a scratch directory. The faithful model has more states than the chart budget. So /statechart draws a chart only for a config that breaks a rule, and then only its bug paths.

The unit tests don't touch Postgres. The Postgres suites behind the same code are `features/referrals/referral-invitation-ledger.postgres.test.ts`, `features/referrals/referral.service.postgres.test.ts`, `db/workspace-locks.postgres.test.ts` and `db/workspace-lock-ledger.postgres.test.ts` under `apps/deskohub-workspace`. They need `WORKSPACE_TEST_DATABASE_URL` (see the `deskohub-workspace-referrals` skill). Use them to replay a trace against the real code.

## Coverage

Code sync commit `b59e05d97d479313d28aba7d9c4e9061ab567f20`.

Paths are under `packages/workspace-backend/src/` unless they start with `apps/`.

- `features/referrals/referral.service.ts` `acceptReferral`, `findAcceptanceWindow` and `decideAcceptedReferral`, with `features/referrals/referral-verdict.ts` `evaluateReferral` and `features/referrals/attribution.ts` `evaluateReferralAttribution`. Acceptance takes the graph lock, the invitee's and the code owner's account locks, then the invitee's first-booking lock. It then applies the self-referral, existing-referrer, invitation-window and cycle rules, and inserts the attribution.
- `features/referrals/referral-invitation-ledger.ts` `lockFirstBooking`, `admitFirstBooking`, `admit`, `ensureFirstPaid`, `redeem` (including `readmitReleased` and `requireReleasedInvitationUnconsumed`), `release` and `recordClaimAttribution`.
- `features/checkout/backend/repositories/payment-lifecycle.repository.ts` `admitFirstAttempt`, `admitPublicAttempt`, `markPaid`, `expirePublicPaymentWindow`, `markTerminal` and `completeInternalPayment`, plus `markTerminal` in `payment-terminal-transitions.ts` and `settle` with `lockSettlementRecovery` in `late-payment-recovery.repository.ts`. These are the transactions that admit, pay, release and readmit a claim, and the referral locks each takes first.
- `db/workspace-locks.ts` `WorkspaceLocks` (`referralGraph` 10, `customerAccount` 20, `referralFirstBooking` 30) and `db/workspace-lock-ledger.ts` `takeTransactionLock`. Locks go in rank order, and only a bounded wait may go out of order, and only under a lock section.
- `features/account/backend/customer-account-sections.ts` `withOptionalAccount`, entered by the zero-total `completeInternalPayment` call in `features/checkout/backend/checkout/checkout.service.ts`. It holds the account lock on another connection.
- `db/schema/referrals.ts`: the attribution primary key on the invitee and `referral_invitation_claims_active_customer_unique_idx`.
- The runner's unit tests: `apps/deskohub-workspace/features/referrals/{attribution,referral-verdict,referral-invitation-ledger,eligibility}.test.ts`.
- `packages/workspace-backend/formal/referrals-ledger/ReferralsLedger.tla` models two customers with accounts, Ana and Ben, plus Cyr, who only owns a code. Ana's account accepts Ben's, Cyr's or her own code. Ben's account accepts Ana's code. Ana has a card checkout carrying Ben's code. It pays, or its hold expires and a late payment enters recovery. Ana also has a second card checkout, ordinary or carrying Ben's code. Ben has a signed-in zero-total checkout carrying Ana's code. Every transaction takes its locks one at a time, then reads, then writes and commits. The header names the code each transaction stands for.

## Rules and counterexamples

| Rule | Promise | Deliberate fault |
| --- | --- | --- |
| `NoSelfReferral` | Nobody becomes their own referrer. | Acceptance skips the self-referral and cycle rules. |
| `NoReferralCycle` | Following referrers never leads back to the start. | A paid booking records its referral without the referral graph lock. Ben's acceptance of Ana's code and Ana's card payment with Ben's code each see no cycle, and both insert. |
| `ReferrerNeverChanges` | A recorded referrer never changes. | `recordClaimAttribution` upserts. Ana's hold expires, she accepts Cyr's code, and the late payment for her Ben-code booking replaces Cyr with Ben. |
| `OneActiveClaimPerInvitee` | At most one checkout holds the invitation at a time. | Admission takes no first-booking lock and the active-claim index is missing. Both of Ana's Ben-code checkouts reserve the invitation. Either protection alone keeps the rule. |
| `InvitationOnlyOnFirstPaidBooking` | Only the invitee's first paid booking keeps the invitation discount. | Late-payment recovery `settle` skips `lockFirstBooking`. Recovery reads before Ana's ordinary booking is admitted and paid, then redeems the invitation on a second paid booking. |
| `NoReferralAfterPaidBooking` | No referral is recorded for a customer after an earlier paid booking. | Acceptance skips the first-booking lock. It reads an open window, Ana's ordinary booking is paid, and the acceptance then records Ben. |
| `CHECK_DEADLOCK` | No wait cycle that only a statement timeout could end. Finished states have the explicit `Done` action. | The zero-total graph wait has no five-second bound. Ben's checkout holds his account section and waits for the graph lock. Ben's acceptance of Ana's code holds the graph lock and waits for Ben's account lock. |

## Findings at the sync commit

None. Every rule holds on the faithful model. Checked and closed at the sync commit:

- Signed-in zero-total checkout against acceptance (`completeInternalPayment` inside `withOptionalAccount`). The section holds the account lock on another connection, and Postgres cannot see that wait cycle. The five-second `boundedWait` on the graph lock breaks it: the checkout fails with a lock timeout (`55P03`), its rollback ends the section, and acceptance proceeds.
- Late recovery readmission. `settle` runs `ensureFirstPaid` before `redeem({ readmitReleased: true })`. Removing `requireReleasedInvitationUnconsumed` alone still keeps `InvitationOnlyOnFirstPaidBooking` in the model, because `ensureFirstPaid` refuses an invitation after another paid booking. The ledger unit test catches that removal on its own.
- `markPaid` reads the active attempt before `lockFirstBooking({ claimOf })` and before its row lock. The read only decides whether to take the graph lock. A claim moves (`bindAcceptedClaimsToWinner`) only with the active attempt, and its referral columns are written once at admission. So a stale read sees the same referral, or it ends on a path that redeems nothing.

Policy, not findings. The skill `deskohub-workspace-referrals` and `recordClaimAttribution` document this outcome for a cycle or a different referrer that appears after admission. The model shows the same outcome when it appears between pricing and admission. The owner decides whether that window is acceptable:

- Checkout runs the cycle and other-referrer checks only when pricing (`resolveInvitationCandidate`). Admission (`admit`) rechecks only a different referrer, and commitment validation does not reprice. Example: Ben's zero-total checkout is priced with Ana's code, and Ana then accepts Ben's code. Ben's booking is admitted and paid with the 15% invitation discount, and `recordClaimAttribution` keeps the graph and logs `cycle`. Ben keeps the discount and has no referrer. The same happens when Ana accepts Cyr's code after her Ben-code hold expired, and the late payment's recovery redeems that claim.

## Assumptions and limits

Two customers with accounts and one more code owner. Each process runs once. There are no retries, no "Try payment again" attempt switches, and no QR or shared-window binding (`bindAcceptedClaimsToWinner`). The model leaves out entry-pack and pass purchases, customer withdrawal (`release` with `reversesRedemption`) and operator cancellation (`lockReferralClaimRelease`). Release paths are represented by hold expiry. Pricing is out of scope: a checkout's referral is fixed when it starts, and the hold is current at admission. A late payment's recovery start, which takes `lockFirstBooking("nothing")`, is merged into `settle`. Row locks (`for update`) are left out, because every row they guard is written only under the same first-booking lock. Postgres's own deadlock detector and the 10-second client statement timeout are out. So `CHECK_DEADLOCK` reports any wait that only a timeout would end, where both operations then fail. Guest zero-total checkouts take the same bounded wait without a section and are not modeled. Dotypos history is modeled as local paid bookings only.

## Scratch check

Temporarily changing `if (previousPayment || otherActiveClaim)` in `requireReleasedInvitationUnconsumed` (`referral-invitation-ledger.ts`) to never refuse let late recovery redeem an invitation that another paid booking had consumed. Following this skill, `verify.sh` failed in `ReferralInvitationLedger.redeem > refuses to re-redeem a released invitation another booking consumed`. Restoring the line brought the runner back to exit 0 with no product diff. The model shows `ensureFirstPaid` in `settle` still guards that path. Its fault for the same rule, `recoverySkipsFirstBookingLock`, removes the lock that serializes recovery with the invitee's other bookings.

## Keeping the model synchronized

When a covered file changes, rerun the runner and read every new trace with /statechart. Replay its steps against the code, with a Postgres test where possible. If the code allows the trace, report it as a finding, add it to `findings` in `verify.sh`, and add it to this skill. Don't fix product code unless the user asks. If the model allows a step the code rules out, fix the model and keep the rule. When a fix lands, the runner says the finding no longer reproduces. Then remove it from `findings` and from this skill, and confirm its deliberate fault still breaks the rule. For an intended behavior change, update the model, the tests and this coverage record together. Advance the sync commit only after confirming that the model describes the code at the new commit. Use /maintain-formal-verification-skill when aligning the model after code changes.

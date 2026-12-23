---- MODULE CheckoutPaymentLifecycle ----
\* One public CZK reservation order paid by Nexi card. "A" is the card attempt
\* exposed by the 30-minute public payment window; "B" is the one in-place
\* retry ("Try payment again"). Paths are under
\* packages/workspace-backend/src/features/checkout/backend/ unless noted.
CONSTANT Fault
VARIABLES booking, cause, operatorCancelled, payState, active, att, nexi, seen,
          shared, due, windowOpen, recovery, task
vars == <<booking, cause, operatorCancelled, payState, active, att, nexi, seen,
          shared, due, windowOpen, recovery, task>>

Attempts == {"A", "B"}
Ended == {"failed", "expired", "unfinished", "cancelled"}

\* booking: the Dotypos hold as workspace_reservations.reservation_state records it,
\* "releaseFailed" being cancellation_failed after Dotypos kept a released hold.
\* cause: the cancellation_cause an operator's claim records, "forced" being the
\* forced pending-payment cancellation; "none" covers a release's own causes.
\* operatorCancelled: an operator cancelled the order, whatever the claim recorded.
\* payState, active: workspace_reservations.payment_state and active_payment_attempt_id.
\* att: payment_attempts.state, "unfinished" being expired with the failure code
\* payment_unfinished_at_bank_step. nexi: what Nexi holds for the attempt's page.
\* seen: the outcome Workspace accepted for a captured payment.
\* shared: the hold deadline equals reservation_payment_windows.expires_at.
\* recovery: late_payment_recoveries.state, "refund" being refund_required.
\* task: its Cloud Task by name.
Init ==
  /\ booking = "held"
  /\ cause = "none"
  /\ operatorCancelled = FALSE
  /\ payState = "pending"
  /\ active = "A"
  /\ att = [a \in Attempts |-> IF a = "A" THEN "pending" ELSE "none"]
  /\ nexi = [a \in Attempts |-> "none"]
  /\ seen = [a \in Attempts |-> "none"]
  /\ shared = TRUE
  /\ due = FALSE
  /\ windowOpen = TRUE
  /\ recovery = [a \in Attempts |-> "none"]
  /\ task = [a \in Attempts |-> "none"]

\* late-payment-recovery-queue.service.ts enqueue: the task name is a hash of
\* late-payment-recovery:<attempt>, so Cloud Tasks drops it as a duplicate
\* while a task of that name is queued or its name is still reserved.
Enqueue(a) == task' = [task EXCEPT ![a] = IF @ = "none" THEN "queued" ELSE @]

\* reservation-order-payment-handler.ts startRecovery: recoveries.start commits
\* the pending row, then enqueues. The process can die in between.
StartRecovery(a, crash) ==
  /\ recovery' = [recovery EXCEPT ![a] = IF @ = "none" THEN "pending" ELSE @]
  /\ IF crash THEN UNCHANGED task ELSE Enqueue(a)
  /\ seen' = [seen EXCEPT ![a] = IF crash THEN "none" ELSE "recovery"]

\* Cleanup gave the attempt's spot up while the bank had neither confirmed nor
\* refused the payment: a capture that still arrives is only refunded.
\* Fault recoverUnfinishedBankStep books it again instead.
GivenUp(a) == att[a] = "unfinished" /\ Fault # "recoverUnfinishedBankStep"

\* repositories/payment-lifecycle.repository.ts canRecoverPublicReservation.
CanRecoverPublic ==
  /\ booking # "confirmed"
  /\ active = "A"
  /\ payState # "paid"
  /\ cause = "none"

\* markPaid for the window card: the window branch, then the aggregate update.
\* A late card is admitted to recovery by admitLatePublicSettlement, which keeps
\* a given-up attempt's failure code, or refunded by requireCardSettlementRefund.
SettleWindowCard(crash) ==
  IF payState = "paid" /\ active = "A" THEN
    /\ seen' = [seen EXCEPT !["A"] = "kept"]
    /\ UNCHANGED <<booking, payState, active, att, recovery, task>>
  ELSE IF payState = "paid" THEN
    /\ seen' = [seen EXCEPT !["A"] =
                  IF Fault = "skipEarlierPageRefund" THEN "kept" ELSE "refund"]
    /\ UNCHANGED <<booking, payState, active, att, recovery, task>>
  ELSE IF booking # "held" \/ payState # "pending" \/ active # "A"
          \/ ~windowOpen \/ recovery["A"] # "none" THEN
    IF CanRecoverPublic THEN
      /\ att' = [att EXCEPT !["A"] = IF GivenUp("A") THEN @ ELSE "expired"]
      /\ payState' = "expired"
      /\ StartRecovery("A", crash)
      /\ UNCHANGED <<booking, active>>
    ELSE
      /\ seen' = [seen EXCEPT !["A"] = "refund"]
      /\ UNCHANGED <<booking, payState, active, att, recovery, task>>
  ELSE
    /\ att' = [att EXCEPT !["A"] = "paid"]
    /\ payState' = "paid"
    /\ booking' = "confirmed"
    /\ seen' = [seen EXCEPT !["A"] = "kept"]
    /\ UNCHANGED <<active, recovery, task>>

\* markPaid for an attempt outside the window: the aggregate UPDATE needs a
\* held reservation, payment_state pending and this attempt active. Otherwise
\* the consistency check refuses, and the processor turns the refusal into
\* transition_failed, which every redelivery repeats.
SettleOtherCard(a) ==
  IF booking = "held" /\ payState = "pending" /\ active = a THEN
    /\ att' = [att EXCEPT ![a] = "paid"]
    /\ payState' = "paid"
    /\ booking' = "confirmed"
    /\ seen' = [seen EXCEPT ![a] = "kept"]
    /\ UNCHANGED <<active, recovery, task>>
  ELSE IF payState = "paid" /\ active = a THEN
    /\ seen' = [seen EXCEPT ![a] = "kept"]
    /\ UNCHANGED <<booking, payState, active, att, recovery, task>>
  ELSE
    /\ seen' = [seen EXCEPT ![a] = "refused"]
    /\ UNCHANGED <<booking, payState, active, att, recovery, task>>

\* payment/payment-webhook-processor.ts applyVerifiedOutcome. A captured
\* attempt that already ended locally starts recovery unless it is the window
\* card; everything else goes to markPaid. Nexi redelivers until accepted.
ProviderConfirms(a) ==
  /\ nexi[a] = "captured"
  /\ seen[a] \in {"none", "refused"}
  /\ \E crash \in BOOLEAN:
       IF a = "A" THEN SettleWindowCard(crash)
       ELSE IF att[a] \in Ended THEN
         /\ StartRecovery(a, crash)
         /\ UNCHANGED <<booking, payState, active, att>>
       ELSE
         /\ ~crash
         /\ SettleOtherCard(a)
  /\ UNCHANGED <<cause, operatorCancelled, nexi, shared, due, windowOpen>>

\* A customer submits a card on the attempt's hosted page. Nexi cannot close an
\* unpaid page, so this can happen after Workspace ended the attempt.
CustomerAuthorizes(a) ==
  /\ att[a] # "none"
  /\ nexi[a] = "none"
  /\ nexi' = [nexi EXCEPT ![a] = "authorized"]
  /\ UNCHANGED <<booking, cause, operatorCancelled, payState, active, att, seen,
                 shared, due, windowOpen, recovery, task>>

NexiCaptures(a) ==
  /\ nexi[a] = "authorized"
  /\ nexi' = [nexi EXCEPT ![a] = "captured"]
  /\ UNCHANGED <<booking, cause, operatorCancelled, payState, active, att, seen,
                 shared, due, windowOpen, recovery, task>>

\* A failure webhook reaches markTerminal. For the window card it ends only the
\* attempt and leaves the reservation pending for the rest of the window
\* (payment-lifecycle.repository.ts markTerminal). Other attempts go through
\* repositories/payment-terminal-transitions.ts, which also ends payment_state.
NexiFails(a) ==
  /\ att[a] = "pending"
  /\ nexi[a] = "none"
  /\ att' = [att EXCEPT ![a] = "failed"]
  /\ payState' =
       IF a = "A" /\ Fault # "cardFailureEndsWindow" THEN payState
       ELSE IF booking = "held" /\ payState = "pending" /\ active = a
         THEN "failed" ELSE payState
  /\ UNCHANGED <<booking, cause, operatorCancelled, active, nexi, seen,
                 shared, due, windowOpen, recovery, task>>

\* checkout/checkout-payment-retry.service.ts prepare, holds.secure in
\* holds/payment-retry-hold.service.ts, then createPendingProviderAttempt with
\* retriedAttempt, which skips the window and calls admitFirstAttempt.
\* keepLiveHold keeps a hold with over a minute left, deadline unchanged.
\* Otherwise releaseOwnHold and bookAgain take a fresh hold and deadline.
CustomerRetries ==
  /\ att["B"] = "none"
  /\ payState \in Ended
  /\ att["A"] \in Ended
  /\ recovery["A"] = "none"
  /\ nexi["A"] = "none"
  /\ cause = "none"
  /\ booking \in {"held", "released", "releaseFailed"}
  /\ att' = [att EXCEPT !["B"] = "pending"]
  /\ active' = "B"
  /\ payState' = "pending"
  /\ IF booking = "held" /\ ~due
       THEN UNCHANGED <<booking, shared, due>>
       ELSE /\ booking' = "held"
            /\ shared' = FALSE
            /\ due' = FALSE
  /\ UNCHANGED <<cause, operatorCancelled, nexi, seen, windowOpen, recovery,
                 task>>

WindowCloses ==
  /\ windowOpen
  /\ windowOpen' = FALSE
  /\ due' = (due \/ shared)
  /\ UNCHANGED <<booking, cause, operatorCancelled, payState, active, att,
                 nexi, seen, shared, recovery, task>>

HoldDeadlinePasses ==
  /\ booking = "held"
  /\ ~shared
  /\ ~due
  /\ due' = TRUE
  /\ UNCHANGED <<booking, cause, operatorCancelled, payState, active, att,
                 nexi, seen, shared, windowOpen, recovery, task>>

\* holds/dotypos-hold-release.service.ts release: a hold it leaves in Dotypos
\* (a failed status read, a refused status, or a failed cancellation) moves to
\* cancellation_failed. releaseExpiredHold acknowledges that and leaves it for
\* an operator. A customer's retry releases it again before booking anew.
Release ==
  /\ booking' \in {"released", "releaseFailed"}
  /\ UNCHANGED <<cause, operatorCancelled, active, nexi, seen, shared, due,
                 windowOpen, task>>

\* A payment the customer started and the bank left open keeps the hold, until
\* 24 hours after the attempt began. Then, unless Nexi reports money, cleanup
\* ends the attempt and releases the hold. The model does not count hours.
KeepOrGiveUp(a) ==
  \/ UNCHANGED vars
  \/ /\ payState = "pending"
     /\ att' = [att EXCEPT ![a] = "unfinished"]
     /\ payState' = "expired"
     /\ Release
     /\ UNCHANGED recovery

\* holds/reservation-hold-cleanup.service.ts, shared branch: look up only the
\* window card, then expirePublicPaymentWindow and releaseExpiredHold.
SharedCleanup ==
  LET cardCheck == (payState = "expired" /\ active = "A")
                   \/ (payState = "pending" /\ att["A"] = "pending")
  IN
  IF cardCheck /\ nexi["A"] = "captured" THEN
    \* provider-payment-finalization.service.ts: markPaid or resumeRecovery,
    \* which enqueues a pending recovery and leaves a processing one alone.
    IF recovery["A"] = "pending" THEN
      /\ Enqueue("A")
      /\ UNCHANGED <<booking, cause, operatorCancelled, payState, active, att,
                     nexi, seen, shared, due, windowOpen, recovery>>
    ELSE IF recovery["A"] = "processing" THEN
      UNCHANGED vars
    ELSE
      /\ \E crash \in BOOLEAN: SettleWindowCard(crash)
      /\ UNCHANGED <<cause, operatorCancelled, nexi, shared, due, windowOpen>>
  ELSE IF cardCheck /\ nexi["A"] = "authorized" THEN
    KeepOrGiveUp("A")
  ELSE IF recovery[active] # "none" THEN
    UNCHANGED vars
  ELSE IF payState # "pending" THEN
    /\ Release
    /\ UNCHANGED <<payState, att, recovery>>
  ELSE
    /\ att' = [a \in Attempts |->
                IF a = "A" /\ att[a] = "pending" THEN "expired" ELSE att[a]]
    /\ payState' = "expired"
    /\ Release
    /\ UNCHANGED recovery

\* Non-shared branch: pendingProviderPayment, then settlePendingProviderPayment
\* looks up the active attempt and expires an abandoned one before release.
OwnCleanup ==
  IF payState = "pending" /\ Fault # "releaseWithoutLookup" THEN
    IF nexi[active] = "captured" THEN
      /\ SettleOtherCard(active)
      /\ UNCHANGED <<cause, operatorCancelled, nexi, shared, due, windowOpen>>
    ELSE IF nexi[active] = "authorized" THEN
      KeepOrGiveUp(active)
    ELSE
      /\ att' = [att EXCEPT ![active] = "expired"]
      /\ payState' = "expired"
      /\ Release
      /\ UNCHANGED recovery
  ELSE
    /\ Release
    /\ UNCHANGED <<payState, att, recovery>>

\* The hold-cleanup task at the deadline and the daily reservation-holds cron.
HoldCleanup ==
  /\ booking = "held"
  /\ due
  /\ payState # "paid"
  /\ IF shared THEN SharedCleanup ELSE OwnCleanup

\* administration/reservation-administration.service.ts cancel. A pending
\* payment needs force, which cancels the attempt with the forced failure code.
\* canCancelReservation (reservation/reservation-cancellation-policy.ts)
\* otherwise allows a held order or one whose release Dotypos refused.
\* claimRequestedCancellation
\* (reservation/backend/workspace-reservation.repository.ts) records the
\* operator as the cause, also over the release's own. It first locks the
\* order's open late_payment_recoveries rows (lockRecoveriesForCancellation in
\* repositories/late-payment-recovery.repository.ts). A processing row makes
\* cancel refuse with late_payment_recovery_in_progress, force or not. Otherwise
\* refundRecoveriesForCancellation settles every pending row as
\* refund_required in the same transaction. A task still queued for that row
\* only replays its outcome, which the model leaves out.
\* Fault cancelKeepsPendingRecovery restores the cancel that read no recovery.
\* Fault reclaimKeepsReleaseCause restores the claim that kept a failed
\* release's cause.
OperatorCancels ==
  /\ booking \in {"held", "releaseFailed"}
  /\ \/ Fault = "cancelKeepsPendingRecovery"
     \/ \A a \in Attempts: recovery[a] # "processing"
  /\ booking' = "cancelled"
  /\ IF payState = "pending" THEN
       /\ cause' = "forced"
       /\ payState' = "cancelled"
       /\ att' = [att EXCEPT ![active] =
                    IF @ \in {"pending"} THEN "cancelled" ELSE @]
     ELSE
       /\ cause' =
            IF booking = "releaseFailed" /\ Fault = "reclaimKeepsReleaseCause"
              THEN cause ELSE "operator"
       /\ UNCHANGED <<payState, att>>
  /\ operatorCancelled' = TRUE
  /\ recovery' =
       IF Fault = "cancelKeepsPendingRecovery" THEN recovery
       ELSE [a \in Attempts |->
               IF recovery[a] = "pending" THEN "refund" ELSE recovery[a]]
  /\ UNCHANGED <<active, nexi, seen, shared, due, windowOpen, task>>

\* payment/late-payment-recovery.service.ts recoverClaimed: recoveries.claim
\* moves a pending row, or a stale processing one, to processing.
ClaimRecovery(a) ==
  /\ recovery[a] = "pending"
  /\ task[a] = "queued"
  /\ recovery' = [recovery EXCEPT ![a] = "processing"]
  /\ UNCHANGED <<booking, cause, operatorCancelled, payState, active, att,
                 nexi, seen, shared, due, windowOpen, task>>

\* Right after the claim, unrecoverablePaymentFailureCode refunds a superseded
\* attempt or any operator cancellation, forced or not. An attempt cleanup gave
\* up on is refunded too, after its hold is released. Otherwise
\* recoverClaimedReservation reuses or releases the hold and
\* recreateReservation books the accepted reservation again, or refunds when
\* the spot is gone. LatePaymentRecoveryRepository.settle also refuses
\* recovered for an operator-cancelled reservation; settleWithReplacement then
\* cancels the replacement and refunds. Cancel refuses while the row is
\* processing, so the model checks and settles in one step.
\* Fault recoverForcedCancellation ignores the forced cancellation.
\* Fault recoverOperatorCancellation restores the runner that checked only the
\* forced failure code.
FinishRecovery(a) ==
  /\ recovery[a] = "processing"
  /\ task[a] = "queued"
  /\ task' = [task EXCEPT ![a] = "acked"]
  /\ IF \/ active # a
        \/ cause = "forced" /\ Fault # "recoverForcedCancellation"
        \/ cause = "operator" /\ Fault # "recoverOperatorCancellation" THEN
       /\ recovery' = [recovery EXCEPT ![a] = "refund"]
       /\ UNCHANGED <<booking, payState, att>>
     ELSE IF GivenUp(a) THEN
       /\ recovery' = [recovery EXCEPT ![a] = "refund"]
       /\ booking' = IF booking = "held" THEN "released" ELSE booking
       /\ UNCHANGED <<payState, att>>
     ELSE
       \E spotFree \in BOOLEAN:
         IF spotFree THEN
           /\ recovery' = [recovery EXCEPT ![a] = "recovered"]
           /\ booking' = "confirmed"
           /\ payState' = "paid"
           /\ att' = [att EXCEPT ![a] = "paid"]
         ELSE
           /\ recovery' = [recovery EXCEPT ![a] = "refund"]
           /\ booking' = IF booking = "held" THEN "released" ELSE booking
           /\ UNCHANGED <<payState, att>>
  /\ UNCHANGED <<cause, operatorCancelled, active, nexi, seen, shared, due,
                 windowOpen>>

\* A run that fails returns 500, so Cloud Tasks retries the same task
\* (shared/backend/queue/queue-consumer.ts), and the retry claims the row
\* again once its processing claim is stale. Acknowledging it is a fault.
RecoveryRunFails(a) ==
  /\ Fault = "ackFailedRecoveryTask"
  /\ recovery[a] \in {"pending", "processing"}
  /\ task[a] = "queued"
  /\ task' = [task EXCEPT ![a] = "acked"]
  /\ UNCHANGED <<booking, cause, operatorCancelled, payState, active, att,
                 nexi, seen, shared, due, windowOpen, recovery>>

\* The deduplication name is reserved for a while after its task finished.
TaskNameLapses(a) ==
  /\ task[a] = "acked"
  /\ task' = [task EXCEPT ![a] = "none"]
  /\ UNCHANGED <<booking, cause, operatorCancelled, payState, active, att,
                 nexi, seen, shared, due, windowOpen, recovery>>

Done ==
  /\ booking \in {"confirmed", "released", "releaseFailed", "cancelled"}
  /\ Fault # "deadlock"
  /\ UNCHANGED vars

Next ==
  \/ \E a \in Attempts:
       \/ CustomerAuthorizes(a) \/ NexiCaptures(a) \/ NexiFails(a)
       \/ ProviderConfirms(a) \/ ClaimRecovery(a) \/ FinishRecovery(a)
       \/ RecoveryRunFails(a) \/ TaskNameLapses(a)
  \/ CustomerRetries \/ WindowCloses \/ HoldDeadlinePasses \/ HoldCleanup
  \/ OperatorCancels \/ Done

\* Nexi redelivers a notification until Workspace accepts it, Cloud Tasks
\* retries a queued task, cleanup and its cron run, and time passes. Customers,
\* Nexi captures, operators and crashes are not assumed to act.
Fairness ==
  /\ \A a \in Attempts:
       /\ WF_vars(ProviderConfirms(a))
       /\ WF_vars(ClaimRecovery(a))
       /\ WF_vars(FinishRecovery(a))
       /\ WF_vars(TaskNameLapses(a))
  /\ WF_vars(HoldCleanup)
  /\ WF_vars(WindowCloses)
  /\ WF_vars(HoldDeadlinePasses)

Spec == Init /\ [][Next]_vars /\ Fairness

\* A payment Nexi captured is never refused by Workspace with no way forward.
NoStrandedCapture == \A a \in Attempts: seen[a] # "refused"

\* A hold is released only after a lookup ended every attempt that could pay.
HoldReleasedOnlyAfterLookup ==
  booking \in {"released", "releaseFailed"} =>
    \A a \in Attempts: att[a] # "pending"

\* An order keeps one payment: its active attempt's. Others are refunded.
OnePaymentKept ==
  /\ payState = "paid" =>
       /\ booking = "confirmed"
       /\ att[active] = "paid"
       /\ nexi[active] = "captured"
  /\ \A a \in Attempts:
       /\ seen[a] = "kept" => (payState = "paid" /\ active = a)
       /\ recovery[a] = "recovered" => active = a

\* An operator's cancellation stands: nothing books or settles it again.
OperatorCancellationStands ==
  operatorCancelled => booking = "cancelled" /\ payState # "paid"

\* A forced pending-payment cancellation stands.
ForcedCancellationStands ==
  cause = "forced" => booking = "cancelled" /\ payState # "paid"

\* An attempt cleanup gave up on is never settled or recovered afterwards.
UnfinishedBankStepStaysEnded ==
  \A a \in Attempts:
    [](att[a] = "unfinished" => [](att[a] = "unfinished"))

\* A pending late-payment recovery always ends, recovered or refunded.
PendingRecoveryResolves ==
  \A a \in Attempts:
    recovery[a] \in {"pending", "processing"}
      ~> recovery[a] \in {"recovered", "refund"}
====

---- MODULE PassAndQrSettlement ----
\* One order, chosen at the start:
\*   "qr":   a public CZK reservation whose 30-minute payment window exposes a
\*           QR bank transfer (Fio) and a card. "m1" and "m2" are two credits
\*           the customer sends to the order's transfer reference.
\*   "pack": an entry pack paid by Nexi card. "A" is the first card attempt,
\*           "B" the one "Try payment again" attempt.
\* Fio QR is wired only to reservations, and pass orders pay only by card, so
\* the two kinds never meet. Paths are under packages/workspace-backend/src/features/.
EXTENDS Naturals, FiniteSets
CONSTANT Fault

VARIABLES kind,
          \* QR reservation
          qPay, qWindow, qKept, qBank, qRow, qDecided, qRetry, qLater,
          qFulfil, qRec, qTask,
          \* Entry pack
          pOrder, pActive, pAtt, pRefund, pNexi, pSnap, pEvent, pDue,
          pSweep, pPass, pIssued, pFulfil, pRunSent, pEmails

qVars == <<qPay, qWindow, qKept, qBank, qRow, qDecided, qRetry, qLater,
           qFulfil, qRec, qTask>>
pVars == <<pOrder, pActive, pAtt, pRefund, pNexi, pSnap, pEvent, pDue,
           pSweep, pPass, pIssued, pFulfil, pRunSent, pEmails>>
vars == <<kind, qVars, pVars>>

Credits == {"m1", "m2"}
Payers == Credits \cup {"card"}
Attempts == {"A", "B"}
Deliveries == {1, 2}
Min(a, b) == IF a < b THEN a ELSE b

\* ---------------------------------------------------------------------------
\* QR reservation.
\* qPay: workspace_reservations.payment_state. qWindow: the window's
\* expires_at is still in the future. qKept: payments the order keeps ("card"
\* or a credit). qBank: what the customer sent. qRow: for a credit, its
\* fio_payment_settlements disposition ("recovery" is recovery_pending,
\* "refund" refund_required, "review" review_required while the reservation
\* stands, "endedReview" review_required once it is cancelled); for the card,
\* the same outcome of its capture.
\* qDecided: how often a credit reached recordVerifiedQrPayment.
\* qRetry: a failed poll delivery Cloud Tasks retries. qLater: another QR
\* checkout on the account started polling again. qFulfil: paid fulfillment
\* is queued. qRec, qTask: late_payment_recoveries.state and its Cloud Task.
QInit ==
  /\ qPay = "pending"
  /\ qWindow = TRUE
  /\ qKept = {}
  /\ qBank = [m \in Credits |-> "none"]
  /\ qRow = [p \in Payers |-> "none"]
  /\ qDecided = [m \in Credits |-> 0]
  /\ qRetry = FALSE
  /\ qLater = FALSE
  /\ qFulfil = FALSE
  /\ qRec = [p \in Payers |-> "none"]
  /\ qTask = [p \in Payers |-> FALSE]

\* ---------------------------------------------------------------------------
\* Entry pack.
\* pOrder: orders.payment_state ("ended" is failed or expired). pActive:
\* orders.active_payment_attempt_id. pAtt, pRefund: payment_attempts.state and
\* refund_state. pNexi: what Nexi holds for the attempt's page. pSnap: up to
\* two concurrent deliveries of the attempt's Nexi notification, each with the
\* attempt state the processor read for it. pEvent: the latest
\* notification event: "new" until Workspace records it, "held" while it is
\* recorded but not settled, for example because Nexi didn't answer the lookup,
\* "accepted" once it is settled. Nexi may never redeliver a held event.
\* pDue: the 30-minute provider cutoff passed for the active attempt. pSweep:
\* the reconciliation sweep saw no Nexi activity and will expire the attempt.
\* pPass: pass_purchases.status. pIssued: times the pass was activated.
\* pFulfil: orders.fulfillment_state. pRunSent: a fulfillment run sent the
\* confirmation and has not recorded awaiting_delivery yet. pEmails:
\* confirmations the buyer received.
PInit ==
  /\ pOrder = "pending"
  /\ pActive = "A"
  /\ pAtt = [a \in Attempts |-> IF a = "A" THEN "pending" ELSE "none"]
  /\ pRefund = [a \in Attempts |-> "no"]
  /\ pNexi = [a \in Attempts |-> "none"]
  /\ pSnap = [a \in Attempts |-> [d \in Deliveries |-> "none"]]
  /\ pEvent = [a \in Attempts |-> "new"]
  /\ pDue = FALSE
  /\ pSweep = FALSE
  /\ pPass = "pending_payment"
  /\ pIssued = 0
  /\ pFulfil = "not_started"
  /\ pRunSent = FALSE
  /\ pEmails = 0

Init == kind \in {"qr", "pack"} /\ QInit /\ PInit

\* ===========================================================================
\* QR actions.

\* The customer sends a credit with the order's reference, with the exact
\* quoted amount or another amount. The second credit follows the first.
CustomerTransfers(m) ==
  /\ kind = "qr"
  /\ UNCHANGED <<kind, pVars>>
  /\ qBank[m] = "none"
  /\ m = "m2" => qBank["m1"] # "none"
  /\ \E amount \in {"exact", "wrong"} : qBank' = [qBank EXCEPT ![m] = amount]
  /\ UNCHANGED <<qPay, qWindow, qKept, qRow, qDecided, qRetry, qLater,
                 qFulfil, qRec, qTask>>

\* The customer also pays the window's card, and the Nexi notification
\* settles it through markPaid (payment-lifecycle.repository.ts, the window
\* branch). Inside the open window it wins. After another payment won, it
\* goes to requireCardSettlementRefund. After the deadline on an unpaid
\* reservation, admitLatePublicSettlement admits it to recovery unless another
\* attempt already holds one. Nexi redelivers until Workspace accepts, so
\* this is one step, and the admitted recovery is queued
\* (startLatePaymentRecovery). The card's own retry and hold races are the
\* checkout-payment-lifecycle model's.
CardCaptured ==
  /\ kind = "qr"
  /\ UNCHANGED <<kind, pVars>>
  /\ qRow["card"] = "none"
  /\ LET row == IF qWindow /\ qPay = "pending" THEN "winner"
                ELSE IF qPay = "paid" THEN "refund"
                ELSE IF \A n \in Payers : qRec[n] = "none" THEN "recovery"
                ELSE "refund"
     IN /\ qRow' = [qRow EXCEPT !["card"] = row]
        /\ qPay' = IF row = "winner" THEN "paid" ELSE qPay
        /\ qKept' = IF row = "winner" THEN qKept \cup {"card"} ELSE qKept
        /\ qRec' = IF row = "recovery" THEN [qRec EXCEPT !["card"] = "pending"] ELSE qRec
        /\ qTask' = IF row = "recovery" THEN [qTask EXCEPT !["card"] = TRUE] ELSE qTask
  /\ UNCHANGED <<qWindow, qBank, qDecided, qRetry, qLater, qFulfil>>

\* The window's deadline passes, and expirePublicPaymentWindow ends a pending
\* payment. A credit observed after the deadline takes the late path whether
\* or not cleanup ran (payment-lifecycle.repository.ts markPaid compares
\* expiresAt with paidAt, the observation time).
WindowCloses ==
  /\ kind = "qr"
  /\ UNCHANGED <<kind, pVars>>
  /\ qWindow
  /\ qWindow' = FALSE
  /\ qPay' = IF qPay = "pending" THEN "expired" ELSE qPay
  /\ UNCHANGED <<qKept, qBank, qRow, qDecided, qRetry, qLater, qFulfil,
                 qRec, qTask>>

\* Another customer starts a QR checkout on the same account, which wakes
\* polling (fio-poll-wake.service.ts). Not fair: nothing guarantees it.
LaterQrActivity ==
  /\ kind = "qr"
  /\ UNCHANGED <<kind, pVars>>
  /\ ~qLater
  /\ qLater' = TRUE
  /\ UNCHANGED <<qPay, qWindow, qKept, qBank, qRow, qDecided, qRetry,
                 qFulfil, qRec, qTask>>

\* checkout/backend/fio/fio-account-poller.service.ts: a poll reads the
\* statement while an attempt on the account is payable, or after later QR
\* activity woke it. A redelivered failed poll replays dispatch
\* (PollRedelivers); new credits it could read are reached through
\* LaterQrActivity as well.
CanRead == (qWindow /\ qPay = "pending") \/ qLater

\* fio-payment-settlement.service.ts dispatchSettlement.
Dispatch(m, row) ==
  /\ qFulfil' = (qFulfil \/ row = "winner")
  /\ qTask' = IF row = "recovery" THEN [qTask EXCEPT ![m] = TRUE] ELSE qTask

\* recordVerifiedQrPayment (payment-lifecycle.repository.ts): the window's QR
\* attempt settles through markPaid. A transition for this movement wins;
\* a transition for another movement means the attempt was already paid, so
\* the credit is refunded. A lifecycle error (window closed, or the card won)
\* goes to admitLatePublicSettlement, which admits one recovery per order
\* while the reservation is unpaid; replaying the same admission returns it
\* again.
ExactDecision(m) ==
  IF qWindow /\ qPay = "pending" THEN "winner"
  ELSE IF qPay = "paid" THEN
    IF m \in qKept THEN "winner"
    ELSE IF qKept \cap Credits # {} THEN
      IF Fault = "keepEverySettledCredit" THEN "winner"
      ELSE IF Fault = "secondCreditLeftUnsettled" THEN "discrepancy"
      ELSE "refund"
    ELSE "refund"
  ELSE IF (\A n \in Payers : qRec[n] = "none") \/ qRec[m] = "pending" THEN "recovery"
  ELSE "refund"

\* recordMovement: one transaction claims the movement (unique on account and
\* movement id), compares the amount, decides and settles the row. A wrong
\* amount stays a discrepancy linked to the order. Dispatch runs after the
\* commit. When it fails or the process dies, the poll delivery fails, coverage
\* stays, and Cloud Tasks redelivers it.
PollIngests(m, crash) ==
  /\ kind = "qr"
  /\ UNCHANGED <<kind, pVars>>
  /\ CanRead
  /\ qBank[m] # "none"
  /\ \/ qRow[m] = "none"
     \/ Fault = "claimWithoutUniqueKey" /\ qDecided[m] < 2
  /\ LET row == IF qBank[m] = "wrong" THEN "discrepancy" ELSE ExactDecision(m)
     IN /\ qRow' = [qRow EXCEPT ![m] = row]
        /\ qDecided' = [qDecided EXCEPT ![m] =
                          IF qBank[m] = "exact" THEN @ + 1 ELSE @]
        /\ IF row = "winner" THEN
             /\ qPay' = "paid"
             /\ qKept' = qKept \cup {m}
           ELSE IF row = "recovery" THEN
             /\ qPay' = "expired"
             /\ UNCHANGED qKept
           ELSE UNCHANGED <<qPay, qKept>>
        /\ qRec' = IF row = "recovery" THEN [qRec EXCEPT ![m] = "pending"]
                   ELSE qRec
        /\ IF crash THEN
             /\ qRetry' = (qRetry \/ Fault \notin {"ackFailedPoll", "dropFulfilmentRetries"})
             /\ UNCHANGED <<qFulfil, qTask>>
           ELSE
             /\ Dispatch(m, row)
             /\ UNCHANGED qRetry
  /\ UNCHANGED <<qWindow, qBank, qLater>>

\* The redelivered poll reads the statement again. claimMovement finds each
\* stored row and returns it without a new decision, and dispatchSettlement
\* runs for it again (retryPendingDispatch covers the same rows when no
\* attempt is payable). Queue names deduplicate the repeats.
PollRedelivers ==
  /\ kind = "qr"
  /\ UNCHANGED <<kind, pVars>>
  /\ qRetry
  /\ qRetry' = FALSE
  /\ qFulfil' = (qFulfil \/ \E m \in Credits : qRow[m] = "winner")
  /\ qTask' = [p \in Payers |-> qTask[p] \/ (p \in Credits /\ qRow[p] = "recovery")]
  /\ UNCHANGED <<qPay, qWindow, qKept, qBank, qRow, qDecided, qLater, qRec>>

\* checkout/backend/fulfillment/paid-fulfillment-reconciliation.ts: the daily
\* backstop queues fulfillment for a paid order that stalled.
DailyBackstop ==
  /\ kind = "qr"
  /\ UNCHANGED <<kind, pVars>>
  /\ Fault # "dropFulfilmentRetries"
  /\ qPay = "paid" /\ ~qFulfil
  /\ qFulfil' = TRUE
  /\ UNCHANGED <<qPay, qWindow, qKept, qBank, qRow, qDecided, qRetry, qLater,
                 qRec, qTask>>

\* checkout/backend/payment/late-payment-recovery.service.ts: the queued
\* recovery books the reservation again and keeps the payment (a Fio row
\* becomes winner, fulfillment runs inline), marks it refund_required, or
\* stops for a staff review. It may have cancelled the reservation by then.
\* The claim and the settling transaction collapse into one step. Cloud Tasks
\* retries a failed run, and a retried run eventually ends.
RecoveryRuns(p) ==
  /\ kind = "qr"
  /\ UNCHANGED <<kind, pVars>>
  /\ qTask[p] /\ qRec[p] = "pending"
  /\ \/ /\ qRec' = [qRec EXCEPT ![p] = "recovered"]
        /\ qRow' = [qRow EXCEPT ![p] = "winner"]
        /\ qPay' = "paid"
        /\ qKept' = qKept \cup {p}
        /\ qFulfil' = TRUE
     \/ /\ qRec' = [qRec EXCEPT ![p] = "refunded"]
        /\ qRow' = [qRow EXCEPT ![p] = "refund"]
        /\ UNCHANGED <<qPay, qKept, qFulfil>>
     \/ /\ qRec' = [qRec EXCEPT ![p] = "review"]
        /\ \E row \in {"review", "endedReview"} : qRow' = [qRow EXCEPT ![p] = row]
        /\ UNCHANGED <<qPay, qKept, qFulfil>>
  /\ UNCHANGED <<qWindow, qBank, qDecided, qRetry, qLater, qTask>>

\* Staff cancel a reservation whose late payment needs a review.
\* completeRequestedCancellation marks the payment for refund, and
\* updateWinningFioRefundDisposition (workspace-reservation.repository.ts)
\* moves its Fio row along. Not fair: staff may leave the review open.
StaffCancels(p) ==
  /\ kind = "qr"
  /\ UNCHANGED <<kind, pVars>>
  /\ qRow[p] = "review"
  /\ qRow' = [qRow EXCEPT ![p] =
                IF Fault = "leaveReviewOnCancel" THEN "endedReview" ELSE "refund"]
  /\ UNCHANGED <<qPay, qWindow, qKept, qBank, qDecided, qRetry, qLater,
                 qFulfil, qRec, qTask>>

\* ===========================================================================
\* Entry-pack actions.

\* The customer pays on a card page Nexi issued, at any time, also after
\* Workspace ended its attempt and after Nexi refused an earlier card on the
\* same page. The capture is a new notification event, whatever happened to the
\* refusal's event.
CustomerPays(a) ==
  /\ kind = "pack"
  /\ UNCHANGED <<kind, qVars>>
  /\ pAtt[a] \in {"pending", "ended"} /\ pNexi[a] \in {"none", "failed"}
  /\ pNexi' = [pNexi EXCEPT ![a] = "captured"]
  /\ pEvent' = [pEvent EXCEPT ![a] = "new"]
  /\ UNCHANGED <<pOrder, pActive, pAtt, pRefund, pSnap, pDue,
                 pSweep, pPass, pIssued, pFulfil, pRunSent, pEmails>>

NexiRefuses(a) ==
  /\ kind = "pack"
  /\ UNCHANGED <<kind, qVars>>
  /\ pAtt[a] = "pending" /\ pNexi[a] = "none"
  /\ pNexi' = [pNexi EXCEPT ![a] = "failed"]
  /\ UNCHANGED <<pOrder, pActive, pAtt, pRefund, pSnap, pEvent, pDue,
                 pSweep, pPass, pIssued, pFulfil, pRunSent, pEmails>>

\* 30 minutes pass after the provider order was created
\* (provider-order-abandonment.ts).
CutoffPasses ==
  /\ kind = "pack"
  /\ UNCHANGED <<kind, qVars>>
  /\ pAtt[pActive] = "pending" /\ ~pDue
  /\ pDue' = TRUE
  /\ UNCHANGED <<pOrder, pActive, pAtt, pRefund, pNexi, pSnap, pEvent,
                 pSweep, pPass, pIssued, pFulfil, pRunSent, pEmails>>

\* entry-pack-order-payment-handler.ts markTerminal: no-op for an ended or
\* paid attempt; otherwise ends the attempt, and when it is the order's
\* pending active attempt, ends the order and voids the pass
\* (entry-pack-settlement.ts settlePassPurchase).
MarkTerminal(a) ==
  IF pAtt[a] # "pending" THEN
    UNCHANGED <<pOrder, pAtt, pPass>>
  ELSE
    /\ pAtt' = [pAtt EXCEPT ![a] = "ended"]
    /\ IF pOrder = "pending" /\ pActive = a THEN
         /\ pOrder' = "ended"
         /\ pPass' = "void"
       ELSE UNCHANGED <<pOrder, pPass>>

\* settlePassPurchase activates only from pending_payment or void.
Activate ==
  /\ pPass' = "active"
  /\ pIssued' = IF pPass \in {"pending_payment", "void"}
                   \/ Fault = "markPaidRepeatsSettlement"
                THEN Min(pIssued + 1, 2) ELSE pIssued

\* passes/backend/pass-purchase-reconciliation.ts: the sweep claims a pending
\* order past the cutoff and asks Nexi. With no activity it ends the attempt
\* as payment_abandoned_after_provider_cutoff. It holds no lock across the
\* Nexi call, so the expiry is a second step. SweepChecksHeld is its other
\* question to Nexi. A capture it sees past the cutoff without a held event
\* settles the same way, which this model leaves to the notification.
SweepSeesNoActivity ==
  /\ kind = "pack"
  /\ UNCHANGED <<kind, qVars>>
  /\ pOrder = "pending" /\ pAtt[pActive] = "pending" /\ pDue
  /\ pNexi[pActive] = "none" /\ ~pSweep
  /\ pSweep' = TRUE
  /\ UNCHANGED <<pOrder, pActive, pAtt, pRefund, pNexi, pSnap, pEvent, pDue,
                 pPass, pIssued, pFulfil, pRunSent, pEmails>>

SweepExpires ==
  /\ kind = "pack"
  /\ UNCHANGED <<kind, qVars>>
  /\ pSweep
  /\ pSweep' = FALSE
  /\ MarkTerminal(pActive)
  /\ UNCHANGED <<pActive, pRefund, pNexi, pSnap, pEvent, pDue, pIssued,
                 pFulfil, pRunSent, pEmails>>

\* "Try payment again" (entry-pack-purchase.ts readEntryPackPaymentRetry and
\* payForEntryPack, then the handler's admit): the active attempt ended unpaid
\* with no refund due, and the provider proves it closed without payment
\* (late-payment-verification.service.ts confirmed_unpaid). The retry becomes
\* the active attempt and the void pass returns to pending_payment.
\* With Nexi, only an attempt that ended without a page is proven so, by an
\* order lookup that finds nothing. The production adapter never sets
\* closedWithoutPayment for an attempt whose page opened; only a synthetic
\* provider does. The model keeps that case, with the earlier page still able
\* to capture, to check the admit guard and the superseded-capture refund.
\* The provider lookup and admit collapse into one step.
CustomerRetries ==
  /\ kind = "pack"
  /\ UNCHANGED <<kind, qVars>>
  /\ pActive = "A" /\ pOrder = "ended"
  /\ pAtt["A"] = "ended" /\ pRefund["A"] = "no" /\ pNexi["A"] # "captured"
  /\ pActive' = "B"
  /\ pAtt' = [pAtt EXCEPT !["B"] = "pending"]
  /\ pOrder' = "pending"
  /\ pPass' = IF pPass = "void" THEN "pending_payment" ELSE pPass
  /\ pDue' = FALSE
  /\ pSweep' = FALSE
  /\ UNCHANGED <<pRefund, pNexi, pSnap, pEvent, pIssued, pFulfil, pRunSent,
                 pEmails>>

\* checkout/backend/payment/payment-webhook-processor.ts processNotification:
\* the processor reads the attempt before it verifies with Nexi and applies
\* the outcome, with no lock between. A processed event is answered as a
\* duplicate, but two deliveries of an unprocessed event both pass claimRetry
\* and run concurrently.
NotificationArrives(a, d) ==
  /\ kind = "pack"
  /\ UNCHANGED <<kind, qVars>>
  /\ pNexi[a] # "none" /\ pEvent[a] # "accepted" /\ pSnap[a][d] = "none"
  /\ d = 2 => pSnap[a][1] # "none"
  /\ pSnap' = [pSnap EXCEPT ![a][d] =
                  IF pNexi[a] = "failed" THEN "failed"
                  ELSE IF pAtt[a] = "ended" THEN "ended" ELSE "live"]
  /\ UNCHANGED <<pOrder, pActive, pAtt, pRefund, pNexi, pEvent, pDue,
                 pSweep, pPass, pIssued, pFulfil, pRunSent, pEmails>>

Ack(a) == pEvent' = [pEvent EXCEPT ![a] = "accepted"]
Hold(a) == pEvent' = [pEvent EXCEPT ![a] = "held"]

\* A failure notification: markPaymentTerminal accepts the event even when
\* markTerminal refuses, for example a stale refusal applied after a later
\* capture paid the attempt. Accepting it does not accept that capture.
ApplyFailure(a) ==
  /\ MarkTerminal(a)
  /\ IF pNexi[a] = "failed" THEN Ack(a) ELSE UNCHANGED pEvent
  /\ UNCHANGED <<pActive, pRefund, pIssued>>

\* markPaidAndFulfill -> handler markPaid: an attempt already paid is a
\* no-op; otherwise the order must be pending with this attempt active. A
\* refusal is uncaught, becomes transition_failed (HTTP 500), and the event is
\* held; a redelivery or the sweep reads the ended attempt and takes recovery.
\* The model accepts the event in the markPaid step. In the code, markPaid
\* commits, fulfillment runs inline, and only then markProcessed accepts the
\* event; a crash in between makes Nexi redeliver, and the redelivery finds
\* the attempt paid and changes nothing, so the merge loses no outcome.
ApplyMarkPaid(a) ==
  IF pAtt[a] = "paid" THEN
    /\ Ack(a)
    /\ IF Fault = "markPaidRepeatsSettlement" THEN Activate
       ELSE UNCHANGED <<pPass, pIssued>>
    /\ UNCHANGED <<pOrder, pAtt, pRefund>>
  ELSE IF pOrder = "pending" /\ pActive = a THEN
    /\ pAtt' = [pAtt EXCEPT ![a] = "paid"]
    /\ pOrder' = "paid"
    /\ Activate
    /\ Ack(a)
    /\ UNCHANGED pRefund
  ELSE
    /\ IF Fault = "acceptMarkPaidRefusal" THEN Ack(a) ELSE Hold(a)
    /\ UNCHANGED <<pOrder, pAtt, pRefund, pPass, pIssued>>

\* startLatePaymentRecovery -> handler startRecovery -> recoverEntryPack.
\* A paid attempt returns. The order's active attempt on an ended order is
\* recovered when its discount claims can be redeemed again; otherwise the
\* capture is recorded paid with refund_state required.
ApplyRecovery(a) ==
  /\ Ack(a)
  /\ IF pAtt[a] = "paid" THEN
       IF Fault = "recoverWithoutPaidCheck" THEN
         /\ pRefund' = [pRefund EXCEPT ![a] = "required"]
         /\ UNCHANGED <<pOrder, pAtt, pPass, pIssued>>
       ELSE UNCHANGED <<pOrder, pAtt, pRefund, pPass, pIssued>>
     ELSE IF pAtt[a] # "ended" THEN
       UNCHANGED <<pOrder, pAtt, pRefund, pPass, pIssued>>
     ELSE IF pActive = a /\ pOrder = "ended" THEN
       \/ /\ pAtt' = [pAtt EXCEPT ![a] = "paid"]
          /\ pOrder' = "paid"
          /\ Activate
          /\ UNCHANGED pRefund
       \/ /\ pAtt' = [pAtt EXCEPT ![a] = "paid"]
          /\ pRefund' = [pRefund EXCEPT ![a] = "required"]
          /\ UNCHANGED <<pOrder, pPass, pIssued>>
     ELSE
       /\ pAtt' = [pAtt EXCEPT ![a] = "paid"]
       /\ pRefund' = [pRefund EXCEPT ![a] =
                        IF Fault = "skipSupersededRefund" THEN "no" ELSE "required"]
       /\ UNCHANGED <<pOrder, pPass, pIssued>>

NotificationApplied(a, d) ==
  /\ kind = "pack"
  /\ UNCHANGED <<kind, qVars>>
  /\ pSnap[a][d] # "none"
  /\ IF pSnap[a][d] = "failed" THEN ApplyFailure(a)
     ELSE IF pSnap[a][d] = "live" THEN ApplyMarkPaid(a)
     ELSE ApplyRecovery(a)
  /\ pSnap' = [pSnap EXCEPT ![a][d] = "none"]
  /\ UNCHANGED <<pActive, pNexi, pDue, pSweep, pFulfil, pRunSent, pEmails>>

\* Nexi doesn't answer the processor's lookup: the event is held. A delivery of
\* the refusal still in flight when the customer paid again leaves the capture's
\* event as it is.
NotificationUnanswered(a, d) ==
  /\ kind = "pack"
  /\ UNCHANGED <<kind, qVars>>
  /\ pSnap[a][d] # "none"
  /\ pSnap' = [pSnap EXCEPT ![a][d] = "none"]
  /\ IF pEvent[a] = "accepted" \/ (pSnap[a][d] = "failed" /\ pNexi[a] = "captured")
     THEN UNCHANGED pEvent ELSE Hold(a)
  /\ UNCHANGED <<pOrder, pActive, pAtt, pRefund, pNexi, pDue, pSweep, pPass,
                 pIssued, pFulfil, pRunSent, pEmails>>

\* pass-purchase-reconciliation.ts and pass-payment-check.ts: the sweep asks
\* Nexi about each payment with a held event, until Nexi answers. An open one is
\* finalized as its notification would; one that ended unpaid, active or
\* superseded, takes recovery when Nexi captured it. An answer without a capture
\* closes the question (refund_checked_at) until a newer event.
SweepChecksHeld(a) ==
  /\ kind = "pack"
  /\ UNCHANGED <<kind, qVars>>
  /\ pEvent[a] = "held" /\ pAtt[a] \in {"pending", "ended"}
  /\ Fault = "sweepSkipsEndedPayment" => pAtt[a] = "pending"
  /\ IF pNexi[a] = "failed" THEN ApplyFailure(a)
     ELSE IF pAtt[a] = "pending" THEN ApplyMarkPaid(a) /\ UNCHANGED pActive
     ELSE ApplyRecovery(a) /\ UNCHANGED pActive
  /\ UNCHANGED <<pNexi, pSnap, pDue, pSweep, pFulfil, pRunSent, pEmails>>

\* pass-purchase-fulfillment.ts fulfillBuyer, under the passPurchaseFulfillment
\* section lock, run inline after payment or by the sweep for paid orders in
\* not_started or awaiting_delivery. A run that starts in not_started sends the
\* confirmation (idempotency key entry-pack-purchase:<order>), then records
\* awaiting_delivery. A crash between the two makes the next run send again.
FulfilSends ==
  /\ kind = "pack"
  /\ UNCHANGED <<kind, qVars>>
  /\ pOrder = "paid" /\ pFulfil = "not_started" /\ ~pRunSent
  /\ pRunSent' = TRUE
  /\ pEmails' = IF Fault = "emailWithoutIdempotencyKey"
                THEN Min(pEmails + 1, 2) ELSE 1
  /\ UNCHANGED <<pOrder, pActive, pAtt, pRefund, pNexi, pSnap, pEvent, pDue,
                 pSweep, pPass, pIssued, pFulfil>>

FulfilCrashes ==
  /\ kind = "pack"
  /\ UNCHANGED <<kind, qVars>>
  /\ pRunSent
  /\ pRunSent' = FALSE
  /\ UNCHANGED <<pOrder, pActive, pAtt, pRefund, pNexi, pSnap, pEvent, pDue,
                 pSweep, pPass, pIssued, pFulfil, pEmails>>

FulfilRecordsSent ==
  /\ kind = "pack"
  /\ UNCHANGED <<kind, qVars>>
  /\ pRunSent
  /\ pRunSent' = FALSE
  /\ pFulfil' = "awaiting"
  /\ UNCHANGED <<pOrder, pActive, pAtt, pRefund, pNexi, pSnap, pEvent, pDue,
                 pSweep, pPass, pIssued, pEmails>>

\* The invoice is issued and its delivery reaches the customer and the
\* internal ledger, so the order is fulfilled. The inline run can finish it;
\* when invoice delivery is not confirmed yet the run returns quietly and only
\* the sweep's awaiting_delivery selection comes back to it.
Invoiced ==
  /\ pFulfil' = "fulfilled"
  /\ UNCHANGED <<pOrder, pActive, pAtt, pRefund, pNexi, pSnap, pEvent, pDue,
                 pSweep, pPass, pIssued, pRunSent, pEmails>>

InlineRunInvoices ==
  /\ kind = "pack"
  /\ UNCHANGED <<kind, qVars>>
  /\ pOrder = "paid" /\ pFulfil = "awaiting"
  /\ Invoiced

SweepInvoices ==
  /\ kind = "pack"
  /\ UNCHANGED <<kind, qVars>>
  /\ Fault # "sweepSkipsAwaitingDelivery"
  /\ pOrder = "paid" /\ pFulfil = "awaiting"
  /\ Invoiced

\* ===========================================================================

QFinished ==
  /\ \A p \in Payers : qRec[p] # "pending"
  /\ ~qRetry

PFinished ==
  /\ \A a \in Attempts : pNexi[a] # "none" => pEvent[a] = "accepted" \/ pAtt[a] = "paid"
  /\ \A a \in Attempts, d \in Deliveries : pSnap[a][d] = "none"
  /\ ~pSweep /\ ~pRunSent
  /\ pOrder = "paid" => pFulfil = "fulfilled"

Done ==
  /\ Fault # "deadlock"
  /\ IF kind = "qr" THEN QFinished ELSE PFinished
  /\ UNCHANGED vars

QNext ==
  \/ \E m \in Credits : CustomerTransfers(m)
  \/ CardCaptured
  \/ WindowCloses
  \/ LaterQrActivity
  \/ \E m \in Credits, crash \in BOOLEAN : PollIngests(m, crash)
  \/ PollRedelivers
  \/ DailyBackstop
  \/ \E p \in Payers : RecoveryRuns(p)
  \/ \E p \in Payers : StaffCancels(p)

PNext ==
  \/ \E a \in Attempts : CustomerPays(a)
  \/ \E a \in Attempts : NexiRefuses(a)
  \/ CutoffPasses
  \/ SweepSeesNoActivity
  \/ SweepExpires
  \/ CustomerRetries
  \/ \E a \in Attempts, d \in Deliveries : NotificationArrives(a, d)
  \/ \E a \in Attempts, d \in Deliveries : NotificationApplied(a, d)
  \/ \E a \in Attempts, d \in Deliveries : NotificationUnanswered(a, d)
  \/ \E a \in Attempts : SweepChecksHeld(a)
  \/ FulfilSends
  \/ FulfilCrashes
  \/ FulfilRecordsSent
  \/ InlineRunInvoices
  \/ SweepInvoices

Next == QNext \/ PNext \/ Done

\* Fair: Cloud Tasks redelivery, the recovery worker, the daily backstop,
\* the first delivery of each Nexi event, and the pass sweep, which Nexi
\* eventually answers. Nexi's redelivery of an event Workspace held is not fair:
\* Nexi doesn't document it. Customers, the bank,
\* the clock and later QR checkouts are not fair. A fulfillment run that
\* sent the confirmation eventually records it (strong fairness): crashes
\* do not repeat forever.
Fairness ==
  /\ WF_vars(PollRedelivers)
  /\ WF_vars(DailyBackstop)
  /\ \A p \in Payers : WF_vars(RecoveryRuns(p))
  /\ \A a \in Attempts : WF_vars(pEvent[a] = "new" /\ NotificationArrives(a, 1))
  /\ \A a \in Attempts : WF_vars(SweepChecksHeld(a))
  /\ \A a \in Attempts, d \in Deliveries :
       WF_vars(NotificationApplied(a, d))
  /\ WF_vars(SweepExpires)
  /\ WF_vars(FulfilSends)
  /\ SF_vars(FulfilRecordsSent)
  /\ WF_vars(SweepInvoices)

Spec == Init /\ [][Next]_vars /\ Fairness

\* ===========================================================================
\* Rules.

\* QR: the order keeps at most one payment.
QrOneCreditKept == Cardinality(qKept) <= 1

\* QR: each credit reaches one payment decision, however often it is polled.
QrCreditDecidedOnce == \A m \in Credits : qDecided[m] <= 1

\* QR: every exact credit to the order's reference is kept, in late-payment
\* recovery, or listed for refund.
QrExactCreditHasExit ==
  \A m \in Credits : qBank[m] = "exact" => qRow[m] # "discrepancy"

\* QR: every credit to the order's reference, whatever its amount, is kept,
\* in late-payment recovery, or listed for refund.
\* listForStaff and markManualRefunded share the refund predicate. Credits
\* are positive and order-linked. "wrong" includes amount and currency errors.
ManualRefundAvailable(m) ==
  \/ qRow[m] = "refund"
  \/ qRow[m] = "endedReview" /\ Fault # "leaveReviewOnCancel"
  \/ /\ qRow[m] = "discrepancy"
     /\ qBank[m] = "wrong"
     /\ Fault # "hideMismatchedCredit"

QrCreditHasExit ==
  \A m \in Credits :
    qRow[m] # "none" =>
      IF qBank[m] = "wrong" THEN ManualRefundAvailable(m)
      ELSE qRow[m] \in {"winner", "recovery", "review", "endedReview"}
             \/ ManualRefundAvailable(m)

\* QR: once the reservation of a credit under review is cancelled, staff can
\* record the credit's refund. Before that, StaffCancels leads there.
QrReviewedCreditReturnable ==
  \A m \in Credits : qRow[m] = "endedReview" => ManualRefundAvailable(m)

\* QR: a kept credit gets paid fulfillment queued.
QrKeptCreditFulfilled ==
  \A m \in Credits : (m \in qKept) ~> qFulfil

\* QR: a late credit's recovery ends: recovered, refunded or left to staff.
QrLateCreditResolves ==
  \A m \in Credits : (qRec[m] = "pending") ~> (qRec[m] \in {"recovered", "refunded", "review"})

\* Pack: at most one card payment is kept. Every other captured payment is
\* marked for refund.
PackOnePaymentKept ==
  Cardinality({a \in Attempts : pAtt[a] = "paid" /\ pRefund[a] = "no"}) <= 1

\* Pack: an active pass always rests on the order's kept payment.
PackActivePassKept ==
  pPass = "active" =>
    /\ pOrder = "paid"
    /\ pAtt[pActive] = "paid"
    /\ pRefund[pActive] = "no"

\* Pack: the pass is activated once.
PackActivatedOnce == pIssued <= 1

\* Pack: the buyer gets one purchase confirmation.
PackConfirmedOnce == pEmails <= 1

\* Pack: a paid pack is eventually fulfilled.
PackPaidDelivered == (pOrder = "paid") ~> (pFulfil = "fulfilled")

\* Pack: every captured card payment ends kept or marked for refund.
PackCaptureResolves ==
  \A a \in Attempts : (pNexi[a] = "captured") ~> (pAtt[a] = "paid")
====

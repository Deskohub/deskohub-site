---- MODULE ReferralsLedger ----
\* Referral attribution and the first-booking invitation claim, with the
\* advisory locks that serialize them. Ana and Ben are customers with linked
\* accounts; Cyr only owns a referral code. Paths are under
\* packages/workspace-backend/src/ unless noted.
\*
\* Processes, each running once:
\* - acceptAna: Ana's account accepts a referral code (profile completion, the
\*   auto-linked sign-in or a stored signup intent): Ben's, Cyr's or her own.
\*   features/referrals/referral.service.ts acceptReferral.
\* - acceptBen: Ben's account accepts Ana's or Cyr's code.
\* - cardAna: Ana's signed-in card checkout carrying Ben's code. Its optional
\*   account section spans admission; admission reserves the invitation claim.
\*   Nexi then pays it, or the hold expires and the claim is released, after
\*   which a late payment can enter late-payment recovery.
\* - otherAna: a second public card checkout for Ana, ordinary or also
\*   carrying Ben's code; it pays or expires.
\* - freeBen: Ben's signed-in zero-total checkout carrying Ana's code. The
\*   optional account section holds Ben's account lock on its own connection
\*   while the internal payment admits and redeems in one transaction.
\*
\* Transactions (features/checkout/backend/repositories/ unless noted), each
\* through features/referrals/referral-invitation-ledger.ts:
\* - accept: acceptReferral, graph, accounts, first booking, then
\*   evaluateReferral (referral-verdict.ts) and the attribution insert.
\* - admit: payment-lifecycle.repository.ts admitFirstAttempt and
\*   admitPublicAttempt: signed-in checkout enters withOptionalAccount, while
\*   a public attempt does not. Both use lockFirstBooking({admittedInvitation}),
\*   admitFirstBookingPayment (admitFirstBooking), and reserveCommittedClaims
\*   (admit).
\* - pay: markPaid: lockFirstBooking({claimOf}), ensureFirstPaid, redeem.
\* - expire: expirePublicPaymentWindow and markTerminal (also
\*   payment-terminal-transitions.ts): lockFirstBooking("nothing"), release.
\* - recover: late-payment-recovery.repository.ts settle:
\*   lockSettlementRecovery ({claimOf}), ensureFirstPaid,
\*   redeem({readmitReleased: true}).
\* - free: completeInternalPayment, called from checkout/checkout.service.ts
\*   inside withOptionalAccount (features/account/backend/
\*   customer-account-sections.ts): lockFirstBooking({admittedInvitation}),
\*   admitFirstBookingPayment, reserveCommittedClaims,
\*   redeemInternalPaymentClaims (redeem).
\*
\* Each transaction takes its advisory locks one step at a time, in code
\* order, then reads (Check) and writes and commits (Commit) as two steps.
\* Locks: db/workspace-locks.ts WorkspaceLocks; "graph" is referralGraph
\* (rank 10), "acct:X" customerAccount (rank 20, also the account section's
\* key), "fb:X" referralFirstBooking (rank 30). Row locks are left out: the
\* claims, attributions and payment states modeled here are written only
\* under the invitee's first-booking lock.
EXTENDS FiniteSets, Naturals, Sequences
CONSTANT Fault
VARIABLES referrer, claim, pay, kind, code, holder, pc, got, verdict,
          firstPaid, changed, late, stale
vars == <<referrer, claim, pay, kind, code, holder, pc, got, verdict,
          firstPaid, changed, late, stale>>

Customers == {"Ana", "Ben", "Cyr"}
Linked == {"Ana", "Ben"}
Orders == {"cardAna", "otherAna", "freeBen"}
Acceptances == {"acceptAna", "acceptBen"}
Procs == Acceptances \cup Orders
Locks == {"graph", "acct:Ana", "acct:Ben", "acct:Cyr", "fb:Ana", "fb:Ben"}
AccountSection(p) == "section:" \o p
Active == {"reserved", "redeemed"}
None == "none"

Booker(o) == IF o = "freeBen" THEN "Ben" ELSE "Ana"
Invitee(p) == IF p = "acceptAna" THEN "Ana" ELSE "Ben"
OrdersOf(c) == {o \in Orders : Booker(o) = c}
\* The referrer a checkout referral claim stores (referrer_dotypos_customer_id).
ClaimReferrer(o) == IF o = "freeBen" THEN "Ana" ELSE "Ben"
CarriesReferral(o) == o # "otherAna" \/ kind = "referral"
Acct(c) == "acct:" \o c
FB(c) == "fb:" \o c

\* referrer: referral_attributions, keyed by the invitee (its primary key).
\* claim: referral_invitation_claims.state of the order's payment attempt.
\* pay: orders.payment_state. kind: whether otherAna carries Ben's code.
\* code: whose code each acceptance submits. holder: who holds each advisory lock,
\* a transaction or the account section. got: locks taken by the process's
\* current transaction. verdict: what its Check read decided.
\* firstPaid, changed, late, stale: history kept only for the rules.
Init ==
  /\ referrer = [c \in Customers |-> None]
  /\ claim = [o \in Orders |-> None]
  /\ pay = [o \in Orders |-> None]
  /\ kind = None
  /\ code = [p \in Acceptances |-> None]
  /\ holder = [l \in Locks |-> None]
  /\ pc = [p \in Procs |->
            CASE p = "acceptAna" -> "choose"
              [] p = "acceptBen" -> "choose"
              [] p = "cardAna" -> "section"
              [] p = "otherAna" -> "choose"
              [] p = "freeBen" -> "section"]
  /\ got = [p \in Procs |-> 0]
  /\ verdict = [p \in Procs |-> None]
  /\ firstPaid = [c \in Linked |-> None]
  /\ changed = FALSE
  /\ late = FALSE
  /\ stale = FALSE

\* ---------------------------------------------------------------------------
\* Reads, as the code makes them inside its transaction.

PaidOthers(c, o) == {x \in OrdersOf(c) \ {o} : pay[x] = "paid"}
PendingOthers(c, o) == {x \in OrdersOf(c) \ {o} : pay[x] = "pending"}
ActiveOthers(c, o) == {x \in OrdersOf(c) \ {o} : claim[x] \in Active}

\* features/referrals/attribution.ts evaluateReferralAttribution's walk: the
\* referrer's chain of referrers reaches the invitee.
RECURSIVE Reaches(_, _, _)
Reaches(x, c, n) ==
  \/ x = c
  \/ n > 0 /\ referrer[x] # None /\ Reaches(referrer[x], c, n - 1)
Cycle(owner, c) == Reaches(owner, c, Cardinality(Customers))

\* features/referrals/referral-verdict.ts evaluateReferral, with acceptReferral's
\* reads: the attribution, the window (findAcceptanceWindow: a paid booking
\* closes it, a pending order holds it), then the graph.
GraphRules == Fault # "acceptanceIgnoresGraphRules"
AcceptVerdict(c, owner) ==
  IF owner = c /\ GraphRules THEN "rejected"
  ELSE IF referrer[c] # None THEN "rejected"
  ELSE IF PaidOthers(c, None) # {} THEN "rejected"
  ELSE IF PendingOthers(c, None) # {} THEN "rejected"
  ELSE IF Cycle(owner, c) /\ GraphRules THEN "rejected"
  ELSE "accepted"

\* referral-invitation-ledger.ts admitFirstBooking.
FirstBookingAdmits(c, o, admitsInvitation) ==
  LET attributed == referrer[c] # None
      activeClaim == ActiveOthers(c, o) # {}
  IN  IF ~attributed /\ ~activeClaim /\ ~admitsInvitation THEN TRUE
      ELSE IF PaidOthers(c, o) # {} THEN ~admitsInvitation
      ELSE IF activeClaim THEN FALSE
      ELSE PendingOthers(c, o) = {} \/ Fault = "admitSkipsPendingCheck"

\* referral-invitation-ledger.ts admit: rechecks both a different attribution
\* and whether the current referrer chain would close a cycle. The graph lock
\* is held, and the reservation hold is current at admission here.
ClaimAdmits(c, o) ==
  /\ referrer[c] \in {None, ClaimReferrer(o)}
  /\ (Fault = "admitSkipsCycleCheck" \/ ~Cycle(ClaimReferrer(o), c))

\* referral-invitation-ledger.ts ensureFirstPaid.
FirstPaidHolds(c, o) ==
  LET attributed == referrer[c] # None
      otherActive == ActiveOthers(c, o) # {}
  IN  IF claim[o] = "redeemed" THEN TRUE
      ELSE IF ~attributed /\ claim[o] = None /\ ~otherActive THEN TRUE
      ELSE IF PaidOthers(c, o) # {} THEN claim[o] = None
      ELSE ~otherActive /\ PendingOthers(c, o) = {}

\* referral-invitation-ledger.ts redeem: a released claim only with
\* readmitReleased, and then requireReleasedInvitationUnconsumed.
RedeemHolds(c, o, readmit) ==
  CASE claim[o] \in {None, "redeemed", "reserved"} -> TRUE
    [] claim[o] = "released" /\ ~readmit -> FALSE
    [] OTHER -> PaidOthers(c, o) = {} /\ ActiveOthers(c, o) = {}

\* referral-invitation-ledger.ts recordClaimAttribution: only an accepted
\* verdict inserts; a different referrer or a cycle keeps the graph.
ClaimAttributes(c, o) ==
  /\ CarriesReferral(o)
  /\ ClaimReferrer(o) # c
  /\ \/ referrer[c] = None
     \/ Fault = "claimAttributionUpserts" /\ referrer[c] # ClaimReferrer(o)
  /\ ~Cycle(ClaimReferrer(o), c)

\* ---------------------------------------------------------------------------
\* Lock order of each transaction.

\* customerAccounts sorts account IDs ascending; the model orders them so.
AccountOrder == [c \in Customers |-> CASE c = "Ana" -> 1 [] c = "Ben" -> 2 [] OTHER -> 3]
AcctLocks(c, owner) ==
  IF owner = c \/ owner = None THEN <<Acct(c)>>
  ELSE IF AccountOrder[c] < AccountOrder[owner]
       THEN <<Acct(c), Acct(owner)>> ELSE <<Acct(owner), Acct(c)>>

\* acceptReferral: referralGraph, customerAccounts (invitee and the code
\* owner's account, ascending), referralFirstBooking(invitee).
AcceptLocks(c, owner) ==
  <<"graph">> \o AcctLocks(c, owner)
  \o (IF Fault = "acceptanceSkipsFirstBookingLock" THEN <<>> ELSE <<FB(c)>>)

\* ReferralInvitationLedger.lockFirstBooking: referralGraph first when the
\* paid transition records the claim's referral, then referralFirstBooking.
PaymentLocks(c, recordsReferral) ==
  (IF recordsReferral /\ Fault # "paidSkipsGraphLock" THEN <<"graph">> ELSE <<>>)
  \o <<FB(c)>>

AdmitLocks(p) ==
  IF Fault = "admitWithoutLockOrIndex" THEN <<>>
  ELSE (IF CarriesReferral(p) THEN <<"graph">> ELSE <<>>)
       \o <<FB(Booker(p))>>

\* late-payment-recovery.repository.ts settle locks through
\* lockSettlementRecovery: lockFirstBooking with the attempt's claim.
RecoveryLocks(c) ==
  IF Fault = "recoverySkipsFirstBookingLock" THEN <<>> ELSE PaymentLocks(c, TRUE)

TxLocks(p) ==
  CASE p \in Acceptances -> AcceptLocks(Invitee(p), code[p])
    [] pc[p] = "admit" -> AdmitLocks(p)
    [] pc[p] = "expire" -> PaymentLocks(Booker(p), FALSE)
    [] pc[p] = "recover" -> RecoveryLocks(Booker(p))
    [] OTHER -> PaymentLocks(Booker(p), CarriesReferral(p))

InTx(p) ==
  \/ p \in Acceptances /\ pc[p] = "accept"
  \/ pc[p] \in {"admit", "pay", "expire", "recover", "free"}

Release(p) ==
  [l \in Locks |-> IF holder[l] = p THEN None ELSE holder[l]]

ReleaseSection(p) ==
  IF holder[Acct(Booker(p))] = AccountSection(p)
  THEN [Release(p) EXCEPT ![Acct(Booker(p))] = None]
  ELSE Release(p)

\* ---------------------------------------------------------------------------
\* Actions.

\* An acceptance reads the code's owner before its transaction.
ChooseCode(p) ==
  /\ p \in Acceptances
  /\ pc[p] = "choose"
  /\ \E owner \in (IF p = "acceptAna" THEN Customers ELSE {"Ana", "Cyr"}) :
       /\ code' = [code EXCEPT ![p] = owner]
       /\ pc' = [pc EXCEPT ![p] = "accept"]
  /\ UNCHANGED <<referrer, claim, pay, kind, holder, got, verdict,
                 firstPaid, changed, late, stale>>

\* otherAna's priced checkout either carries Ben's code or not.
ChooseCheckout ==
  /\ pc["otherAna"] = "choose"
  /\ \E k \in {"ordinary", "referral"} :
       /\ kind' = k
       /\ pc' = [pc EXCEPT !["otherAna"] = "admit"]
  /\ UNCHANGED <<referrer, claim, pay, code, holder, got, verdict,
                 firstPaid, changed, late, stale>>

\* Signed-in card and zero-total checkouts hold their account section on its
\* own connection before the payment transaction.
EnterSection(p) ==
  /\ p \in {"cardAna", "freeBen"}
  /\ pc[p] = "section"
  /\ holder[Acct(Booker(p))] = None
  /\ holder' = [holder EXCEPT ![Acct(Booker(p))] = AccountSection(p)]
  /\ pc' = [pc EXCEPT ![p] = IF p = "freeBen" THEN "free" ELSE "admit"]
  /\ UNCHANGED <<referrer, claim, pay, kind, code, got, verdict,
                 firstPaid, changed, late, stale>>

TakeLock(p) ==
  /\ InTx(p)
  /\ got[p] < Len(TxLocks(p))
  /\ LET l == TxLocks(p)[got[p] + 1] IN
       /\ holder[l] = None
       /\ holder' = [holder EXCEPT ![l] = p]
  /\ got' = [got EXCEPT ![p] = @ + 1]
  /\ UNCHANGED <<referrer, claim, pay, kind, code, pc, verdict,
                 firstPaid, changed, late, stale>>

\* Invitation admission waits at most five seconds for the graph lock
\* (lockFirstBooking's boundedWait). A timeout rolls back the transaction.
\* Signed-in checkout also leaves its account section; a public attempt has
\* no section to release.
GraphWaitTimesOut ==
  /\ \E p \in {"cardAna", "otherAna", "freeBen"} :
       /\ Fault # "graphWaitWithoutBound"
       /\ pc[p] \in {"admit", "free"}
       /\ got[p] < Len(TxLocks(p))
       /\ TxLocks(p)[got[p] + 1] = "graph"
       /\ holder["graph"] \notin {None, p}
       /\ holder' = IF p = "otherAna"
                    THEN Release(p)
                    ELSE [Release(p) EXCEPT ![Acct(Booker(p))] = None]
       /\ pc' = [pc EXCEPT ![p] = "timedOut"]
  /\ UNCHANGED <<referrer, claim, pay, kind, code, got, verdict,
                 firstPaid, changed, late, stale>>

Decide(p) ==
  CASE pc[p] = "accept" ->
         AcceptVerdict(Invitee(p), code[p])
    [] pc[p] = "admit" ->
         IF /\ FirstBookingAdmits(Booker(p), p, CarriesReferral(p))
            /\ (~CarriesReferral(p) \/ ClaimAdmits(Booker(p), p))
         THEN "admitted" ELSE "rejected"
    [] pc[p] = "pay" ->
         IF FirstPaidHolds(Booker(p), p) /\ RedeemHolds(Booker(p), p, FALSE)
         THEN (IF ClaimAttributes(Booker(p), p) THEN "paidAttributes" ELSE "paid")
         ELSE "refused"
    [] pc[p] = "recover" ->
         IF FirstPaidHolds(Booker(p), p) /\ RedeemHolds(Booker(p), p, TRUE)
         THEN (IF ClaimAttributes(Booker(p), p) THEN "paidAttributes" ELSE "paid")
         ELSE "refused"
    [] pc[p] = "free" ->
         IF /\ FirstBookingAdmits("Ben", p, TRUE)
            /\ ClaimAdmits("Ben", p)
         THEN (IF ClaimAttributes("Ben", p) THEN "paidAttributes" ELSE "paid")
         ELSE "refused"

\* The transaction's reads, after its last lock.
Check(p) ==
  /\ InTx(p)
  /\ pc[p] # "expire"
  /\ got[p] = Len(TxLocks(p))
  /\ verdict[p] = None
  /\ verdict' = [verdict EXCEPT ![p] = Decide(p)]
  /\ UNCHANGED <<referrer, claim, pay, kind, code, holder, pc, got,
                 firstPaid, changed, late, stale>>

\* An insert into referral_attributions fails, and rolls the transaction
\* back, on its primary key when the invitee already has a referrer, or on
\* its check that the invitee is not the referrer (db/schema/referrals.ts).
AttributionInsertFails(c, r) ==
  \/ referrer[c] # None /\ Fault # "claimAttributionUpserts"
  \/ r = c /\ GraphRules

\* referral_invitation_claims_active_customer_unique_idx: one reserved or
\* redeemed claim per invited customer.
ActiveClaimIndexFails(o) ==
  /\ Fault # "admitWithoutLockOrIndex"
  /\ ActiveOthers(Booker(o), o) # {}

Attribute(c, r) ==
  /\ referrer' = [referrer EXCEPT ![c] = r]
  /\ changed' = (changed \/ referrer[c] # None)

\* A payment commits: the order is paid, its claim redeemed, and an accepted
\* referral recorded.
PaidCommit(p, attributes, rolledBack, next) ==
  LET c == Booker(p) IN
  IF rolledBack THEN
    /\ pc' = [pc EXCEPT ![p] = next]
    /\ UNCHANGED <<referrer, claim, pay, firstPaid, changed, late>>
  ELSE
    /\ pay' = [pay EXCEPT ![p] = "paid"]
    /\ claim' = [claim EXCEPT ![p] = IF CarriesReferral(p) THEN "redeemed" ELSE @]
    /\ firstPaid' = [firstPaid EXCEPT ![c] = IF @ = None THEN p ELSE @]
    /\ IF attributes
       THEN /\ Attribute(c, ClaimReferrer(p))
            /\ late' = (late \/ PaidOthers(c, p) # {})
       ELSE UNCHANGED <<referrer, changed, late>>
    /\ pc' = [pc EXCEPT ![p] = "done"]

Commit(p) ==
  /\ InTx(p)
  /\ \/ verdict[p] # None
     \/ pc[p] = "expire" /\ got[p] = Len(TxLocks(p))
  /\ LET c == Booker(p)
         v == verdict[p]
     IN
     CASE pc[p] = "accept" ->
            LET invitee == Invitee(p)
                owner == code[p]
            IN /\ IF v = "accepted" /\ ~AttributionInsertFails(invitee, owner)
                  THEN /\ Attribute(invitee, owner)
                       /\ late' = (late \/ PaidOthers(invitee, None) # {})
                  ELSE UNCHANGED <<referrer, changed, late>>
               /\ pc' = [pc EXCEPT ![p] = "done"]
               /\ UNCHANGED <<claim, pay, firstPaid>>
       [] pc[p] = "admit" ->
            IF v = "admitted" /\ ~(CarriesReferral(p) /\ ActiveClaimIndexFails(p))
            THEN /\ pay' = [pay EXCEPT ![p] = "pending"]
                 /\ claim' = [claim EXCEPT ![p] =
                                IF CarriesReferral(p) THEN "reserved" ELSE @]
                 /\ pc' = [pc EXCEPT ![p] = "held"]
                 /\ UNCHANGED <<referrer, firstPaid, changed, late>>
            ELSE /\ pc' = [pc EXCEPT ![p] = "done"]
                 /\ UNCHANGED <<referrer, claim, pay, firstPaid, changed, late>>
       [] pc[p] = "expire" ->
            /\ pay' = [pay EXCEPT ![p] = "expired"]
            /\ claim' = [claim EXCEPT ![p] = IF @ = "reserved" THEN "released" ELSE @]
            /\ pc' = [pc EXCEPT ![p] = "expired"]
            /\ UNCHANGED <<referrer, firstPaid, changed, late>>
       [] pc[p] = "pay" ->
            PaidCommit(p, v = "paidAttributes",
                       \/ v = "refused"
                       \/ v = "paidAttributes" /\ AttributionInsertFails(c, ClaimReferrer(p)),
                       "refused")
       [] pc[p] = "recover" ->
            PaidCommit(p, v = "paidAttributes",
                       \/ v = "refused"
                       \/ v = "paidAttributes" /\ AttributionInsertFails(c, ClaimReferrer(p))
                       \/ ActiveClaimIndexFails(p),
                       "refunded")
       [] pc[p] = "free" ->
            PaidCommit(p, v = "paidAttributes",
                       \/ v = "refused"
                       \/ v = "paidAttributes" /\ AttributionInsertFails(c, ClaimReferrer(p))
                       \/ ActiveClaimIndexFails(p),
                       "rejected")
  /\ holder' = IF p \in {"cardAna", "freeBen"}
               THEN ReleaseSection(p)
               ELSE Release(p)
  /\ got' = [got EXCEPT ![p] = 0]
  /\ verdict' = [verdict EXCEPT ![p] = None]
  \* The deliberate admission fault omits the cycle recheck under the graph
  \* lock, allowing a referral that became cyclic after checkout pricing.
  /\ stale' = \/ stale
              \/ /\ pc[p] \in {"admit", "free"}
                 /\ claim[p] = None /\ claim'[p] \in Active
                 /\ Cycle(ClaimReferrer(p), Booker(p))
  /\ UNCHANGED <<kind, code>>

\* A held order is paid by Nexi, or its hold expires and cleanup releases it.
Settle(p) ==
  /\ p \in {"cardAna", "otherAna"}
  /\ pc[p] \in {"held", "refused"}
  /\ \E next \in (IF pc[p] = "held" THEN {"pay", "expire"} ELSE {"expire"}) :
       pc' = [pc EXCEPT ![p] = next]
  /\ UNCHANGED <<referrer, claim, pay, kind, code, holder, got, verdict,
                 firstPaid, changed, late, stale>>

\* Nexi captures the card after cleanup released cardAna's hold, and
\* late-payment recovery tries to book it again under its claim.
LatePayment ==
  /\ pc["cardAna"] = "expired"
  /\ pc' = [pc EXCEPT !["cardAna"] = "recover"]
  /\ UNCHANGED <<referrer, claim, pay, kind, code, holder, got, verdict,
                 firstPaid, changed, late, stale>>

Final == {"done", "expired", "refunded", "timedOut", "rejected"}
Done ==
  /\ \A p \in Procs : pc[p] \in Final
  /\ UNCHANGED vars

Next ==
  \/ ChooseCheckout \/ \E p \in Procs : EnterSection(p)
  \/ \E p \in Procs : ChooseCode(p) \/ TakeLock(p) \/ Check(p) \/ Commit(p) \/ Settle(p)
  \/ GraphWaitTimesOut
  \/ LatePayment
  \/ Done

Spec == Init /\ [][Next]_vars

\* ---------------------------------------------------------------------------
\* Rules.

\* Nobody is their own referrer.
NoSelfReferral == \A c \in Customers : referrer[c] # c

\* Following referrers never comes back to where it started.
NoReferralCycle ==
  \A c \in Customers :
    referrer[c] # None => ~Reaches(referrer[c], c, Cardinality(Customers))

\* A customer's referrer, once recorded, never changes.
ReferrerNeverChanges == ~changed

\* At most one reserved or redeemed invitation claim per invited customer.
OneActiveClaimPerInvitee ==
  \A c \in Linked : Cardinality({o \in OrdersOf(c) : claim[o] \in Active}) <= 1

\* The invitation discount is only kept by the invitee's first paid booking.
InvitationOnlyOnFirstPaidBooking ==
  \A o \in Orders : claim[o] = "redeemed" => firstPaid[Booker(o)] = o

\* An invited customer (attributed, or holding a claim) with no paid booking
\* has at most one payment in progress.
OneAdmittedFirstBookingPerInvitee ==
  \A c \in Linked :
    /\ referrer[c] # None \/ \E o \in OrdersOf(c) : claim[o] \in Active
    /\ PaidOthers(c, None) = {}
    => Cardinality({o \in OrdersOf(c) : pay[o] = "pending"}) <= 1

\* docs/referrals.md: a change in referral eligibility after the customer
\* reviews a price requires an updated price before payment begins. No
\* checkout reserves an invitation whose referral would close a cycle.
NoInvitationAdmittedAcrossCycle == ~stale

\* No referral is recorded for a customer after an earlier paid booking.
NoReferralAfterPaidBooking == ~late

====

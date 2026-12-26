---- MODULE CustomerAccountLifecycle ----
\* One Workspace customer account, its durable customer_accounts row, and the
\* Dotypos customers that its login email matches exactly. "C1" is a customer
\* that may already exist before the first sign-in (active or past its expiry).
\* "C2" is the customer that profile completion creates. Five flows run against
\* the account at once:
\*   signIn    the account page's first resolution, then acceptAutoLinkedReferral
\*   complete  profile completion with a typed referral code, then its settlement
\*   tab       a second account page load that settles the same signup code
\*   delete    Better Auth delete-user with the provider-first beforeDelete hook
\*   checkout  a signed-in checkout whose payment takes the referral graph lock
\* Paths are under packages/workspace-backend/src/ unless noted.
EXTENDS Naturals, FiniteSets
CONSTANT Fault

Procs == {"signIn", "complete", "tab", "delete", "checkout"}
Customers == {"C1", "C2"}
Nobody == "none"

\* user: auth.user. "marked" has deletion_requested_at; "gone" is removed by
\*   Better Auth, with its sessions and referral_signup_intents (FK cascade).
\* link, tomb: customer_accounts.dotypos_customer_id and deleted_at.
\* dotypos: each exact-email Dotypos customer, "absent", "active" or "expired".
\* linkedEver: every customer this account was ever linked to.
\* intent: referral_signup_intents for the account: "none", "open" (unsettled),
\*   or its settled outcome "applied" / "notApplied".
\* attributed: the referral attribution of the account's customer.
\* lockA: who holds the account key ["customer-account", id]: a
\*   CustomerAccountSections section, or acceptReferral's transaction lock.
\* graph: who holds the ["referral-attribution", "graph"] transaction lock.
\* target: the customer a flow resolved or claimed.
\* outcome: the acceptance result a settling flow carries to its settle.
\* autoLinked, signInCreated: the sign-in resolution's autoLinked flag, and
\*   whether its own claim created the link.
\* linkedWhileMarked: a link was recorded while the deletion marker was set.
\* tries: retries the customer makes of a failed completion or deletion.
\* codeLive: the referral code still resolves to an invitation.
\* revived: expired customers this account's resolution reactivated.
VARIABLES user, link, tomb, dotypos, linkedEver, intent, attributed,
          lockA, graph, pc, target, outcome, autoLinked, signInCreated,
          linkedWhileMarked, tries, codeLive, revived
vars == <<user, link, tomb, dotypos, linkedEver, intent, attributed,
          lockA, graph, pc, target, outcome, autoLinked, signInCreated,
          linkedWhileMarked, tries, codeLive, revived>>

Init ==
  /\ user = "live"
  /\ link = Nobody
  /\ tomb = FALSE
  /\ dotypos \in {[c \in Customers |-> IF c = "C1" THEN s ELSE "absent"] :
                    s \in {"absent", "active", "expired"}}
  /\ linkedEver = {}
  /\ intent = "none"
  /\ attributed = FALSE
  /\ lockA = Nobody
  /\ graph = Nobody
  /\ pc = [p \in Procs |-> "idle"]
  /\ target = [p \in Procs |-> Nobody]
  /\ outcome = [p \in Procs |-> "none"]
  /\ autoLinked = FALSE
  /\ signInCreated = FALSE
  /\ linkedWhileMarked = FALSE
  /\ tries = [p \in {"complete", "delete"} |-> 0]
  /\ codeLive = TRUE
  /\ revived = {}

Goto(p, s) == pc' = [pc EXCEPT ![p] = s]
Release(p) == lockA' = IF lockA = p THEN Nobody ELSE lockA

\* features/account/backend/customer-account-sections.ts recheck, run under
\* the lock: `session` and `active` refuse a missing account and a deletion
\* marker; `present` (deletion only) tolerates the marker.
Recheck(kind) ==
  IF kind = "present" \/ Fault = "recheckIgnoresMarker"
  THEN user # "gone"
  ELSE user = "live"

\* customer-dotypos-adapter.service.ts classifyExactEmailCustomers: the one
\* active customer matches, or without one an expired customer; none is
\* not-found; two active ones are ambiguous.
ActiveMatches == {c \in Customers : dotypos[c] = "active"}
Matches == IF ActiveMatches # {} THEN ActiveMatches
           ELSE {c \in Customers : dotypos[c] # "absent"}
Created == {c \in {"C2"} : dotypos[c] # "absent"}

\* reactivateCustomer before the claim; revived records what it woke up.
Reactivate(c) ==
  /\ dotypos' = [dotypos EXCEPT ![c] = "active"]
  /\ revived' = IF dotypos[c] = "expired" THEN revived \cup {c} ELSE revived

\* features/account/backend/customer-account-link.repository.ts claim: one
\* transaction that links only a live account without a customer, and inserts
\* the signup intent only when this claim creates the link.
CanClaim == link = Nobody /\ ~tomb
Claim(c, withIntent) ==
  IF CanClaim
  THEN /\ link' = c
       /\ linkedEver' = linkedEver \cup {c}
       /\ linkedWhileMarked' = (linkedWhileMarked \/ user = "marked")
       /\ intent' = IF withIntent THEN "open" ELSE intent
  ELSE UNCHANGED <<link, linkedEver, linkedWhileMarked, intent, codeLive, revived>>

----
\* Sign-in: current-customer-account.ts resolveLink runs
\* resolveHeldCustomerAccountLink (held-customer-account-link.ts) inside
\* withActiveAccount with the `session` recheck.
SignInEnters ==
  /\ pc["signIn"] = "idle"
  /\ IF Fault = "unlockedResolve"
     THEN UNCHANGED lockA
     ELSE /\ lockA = Nobody
          /\ lockA' = IF Recheck("session") THEN "signIn" ELSE Nobody
  /\ Goto("signIn", IF Recheck("session") THEN "findLink" ELSE "done")
  /\ UNCHANGED <<user, link, tomb, dotypos, linkedEver, intent, attributed,
                 graph, target, outcome, autoLinked, signInCreated,
                 linkedWhileMarked, tries, codeLive, revived>>

\* An existing link wins and reports autoLinked false.
SignInFindsLink ==
  /\ pc["signIn"] = "findLink"
  /\ IF link # Nobody
     THEN Goto("signIn", "done") /\ Release("signIn")
     ELSE Goto("signIn", "classify") /\ UNCHANGED lockA
  /\ UNCHANGED <<user, link, tomb, dotypos, linkedEver, intent, attributed,
                 graph, target, outcome, autoLinked, signInCreated,
                 linkedWhileMarked, tries, codeLive, revived>>

\* classify, then reactivate an expired match before the claim.
SignInClassifies ==
  /\ pc["signIn"] = "classify"
  /\ IF Cardinality(Matches) = 1
     THEN \E c \in Matches :
            /\ Reactivate(c)
            /\ target' = [target EXCEPT !["signIn"] = c]
            /\ Goto("signIn", "claim")
            /\ UNCHANGED lockA
     ELSE /\ Goto("signIn", "done")
          /\ Release("signIn")
          /\ UNCHANGED <<dotypos, target, codeLive, revived>>
  /\ UNCHANGED <<user, link, tomb, linkedEver, intent, attributed, graph,
                 outcome, autoLinked, signInCreated, linkedWhileMarked, tries,
                 codeLive>>

\* claimLink with no signup referral. A claim that finds the account already
\* linked returns that customer with created false; the resolution still
\* reports autoLinked true. A tombstoned account is `claimed`.
SignInClaims ==
  /\ pc["signIn"] = "claim"
  /\ Claim(target["signIn"], FALSE)
  /\ Release("signIn")
  /\ CASE CanClaim ->
            /\ autoLinked' = TRUE
            /\ signInCreated' = TRUE
            /\ Goto("signIn", "accept")
            /\ UNCHANGED target
       [] link # Nobody ->
            /\ autoLinked' = TRUE
            /\ target' = [target EXCEPT !["signIn"] = link]
            /\ Goto("signIn", "accept")
            /\ UNCHANGED signInCreated
       [] OTHER ->
            /\ Goto("signIn", "done")
            /\ UNCHANGED <<autoLinked, signInCreated, target, codeLive, revived>>
  /\ UNCHANGED <<user, tomb, dotypos, attributed, graph, outcome, tries, codeLive, revived>>

\* The claim's transaction fails (a database error) after the reactivation.
\* The resolution fails with account-link.claim, and the account stays unlinked.
SignInClaimFails ==
  /\ pc["signIn"] = "claim"
  /\ Goto("signIn", "done")
  /\ Release("signIn")
  /\ UNCHANGED <<user, link, tomb, dotypos, linkedEver, intent, attributed,
                 graph, target, outcome, autoLinked, signInCreated,
                 linkedWhileMarked, tries, codeLive, revived>>

\* The referral code stops resolving to an invitation: it is disabled, its
\* validity window ends, or its owner's account is no longer active and linked.
CodeLapses ==
  /\ codeLive
  /\ codeLive' = FALSE
  /\ UNCHANGED <<user, link, tomb, dotypos, linkedEver, intent, attributed,
                 lockA, graph, pc, target, outcome, autoLinked, signInCreated,
                 linkedWhileMarked, tries, revived>>

----
\* Profile completion: customer-profile.service.ts create runs createHeld in
\* withActiveAccount with the `active` recheck, given the typed signup code.
\* signup-referral.ts prepareSignupReferral first refuses a typed code that
\* is not usable now, before the section.
CompleteEnters ==
  /\ pc["complete"] = "idle"
  /\ lockA = Nobody
  /\ lockA' = IF codeLive /\ Recheck("active") THEN "complete" ELSE Nobody
  /\ Goto("complete", IF codeLive /\ Recheck("active") THEN "resolve" ELSE "done")
  /\ UNCHANGED <<user, link, tomb, dotypos, linkedEver, intent, attributed,
                 graph, target, outcome, autoLinked, signInCreated,
                 linkedWhileMarked, tries, codeLive, revived>>

\* createHeld resolves before creating: an existing link reports created
\* false and records no intent; one exact-email match is reactivated and
\* claimed with the intent; none goes on to create; two are the support state.
CompleteResolves ==
  /\ pc["complete"] = "resolve"
  /\ CASE link # Nobody ->
            Goto("complete", "done") /\ Release("complete")
            /\ UNCHANGED <<dotypos, target, codeLive, revived>>
       [] Cardinality(Matches) = 1 ->
            \E c \in Matches :
              /\ Reactivate(c)
              /\ target' = [target EXCEPT !["complete"] = c]
              /\ Goto("complete", "claim")
              /\ UNCHANGED lockA
       [] Matches = {} ->
            Goto("complete", "create") /\ UNCHANGED <<lockA, dotypos, target, codeLive, revived>>
       [] OTHER ->
            Goto("complete", "done") /\ Release("complete")
            /\ UNCHANGED <<dotypos, target, codeLive, revived>>
  /\ UNCHANGED <<user, link, tomb, linkedEver, intent, attributed, graph,
                 outcome, autoLinked, signInCreated, linkedWhileMarked, tries,
                 codeLive>>

\* createCustomerProfile. Dotypos can create the customer and the response
\* still fail (a timeout), which fails the completion before any claim.
CompleteCreates ==
  /\ pc["complete"] = "create"
  /\ dotypos' = [dotypos EXCEPT !["C2"] = "active"]
  /\ \/ /\ target' = [target EXCEPT !["complete"] = "C2"]
        /\ Goto("complete", "claim")
        /\ UNCHANGED lockA
     \/ /\ Goto("complete", "failed")
        /\ Release("complete")
        /\ UNCHANGED target
  /\ UNCHANGED <<user, link, tomb, linkedEver, intent, attributed, graph,
                 outcome, autoLinked, signInCreated, linkedWhileMarked, tries, codeLive, revived>>

\* links.claim with the signup referral, in its own transaction.
CompleteClaims ==
  /\ pc["complete"] = "claim"
  /\ Claim(target["complete"], TRUE)
  /\ Release("complete")
  /\ Goto("complete", IF CanClaim THEN "settleLoad" ELSE "done")
  /\ UNCHANGED <<user, tomb, dotypos, attributed, graph, target, outcome,
                 autoLinked, signInCreated, tries, codeLive, revived>>

\* The claim's transaction fails (a database error) after Dotypos created
\* the customer. createHeld fails retryably.
CompleteClaimFails ==
  /\ pc["complete"] = "claim"
  /\ Goto("complete", "failed")
  /\ Release("complete")
  /\ UNCHANGED <<user, link, tomb, dotypos, linkedEver, intent, attributed,
                 graph, target, outcome, autoLinked, signInCreated,
                 linkedWhileMarked, tries, codeLive, revived>>

\* The customer submits the completion again.
CompleteRetries ==
  /\ pc["complete"] = "failed"
  /\ tries["complete"] = 0
  /\ user # "gone"
  /\ tries' = [tries EXCEPT !["complete"] = 1]
  /\ Goto("complete", "idle")
  /\ UNCHANGED <<user, link, tomb, dotypos, linkedEver, intent, attributed,
                 lockA, graph, target, outcome, autoLinked, signInCreated,
                 linkedWhileMarked, codeLive, revived>>

----
\* signup-referral.ts recordSignupReferral, outside every lock: an open
\* intent is retried through acceptReferral, then settled once. profile-
\* completion.ts runs it after a completion that created the link;
\* account-state.ts runs it on every linked account page load.
SettleLoads(p) ==
  /\ \/ p = "complete" /\ pc[p] = "settleLoad"
     \/ p = "tab" /\ pc[p] = "idle"
  /\ user = "live"
  /\ link # Nobody
  /\ intent = "open"
  /\ target' = [target EXCEPT ![p] = link]
  /\ Goto(p, "accept")
  /\ UNCHANGED <<user, link, tomb, dotypos, linkedEver, intent, attributed,
                 lockA, graph, outcome, autoLinked, signInCreated,
                 linkedWhileMarked, tries, codeLive, revived>>

\* A completion whose page finds no open intent reports what is stored.
CompleteSkipsSettle ==
  /\ pc["complete"] = "settleLoad"
  /\ ~(user = "live" /\ link # Nobody /\ intent = "open")
  /\ Goto("complete", "done")
  /\ UNCHANGED <<user, link, tomb, dotypos, linkedEver, intent, attributed,
                 lockA, graph, target, outcome, autoLinked, signInCreated,
                 linkedWhileMarked, tries, codeLive, revived>>

\* features/referrals/referral.service.ts acceptReferral: one transaction that
\* takes the graph lock, then the account keys (WorkspaceLocks.customerAccounts),
\* then rechecks the account is active and still linked to the same customer.
AcceptTakesGraph(p) ==
  /\ pc[p] = "accept"
  /\ graph = Nobody
  /\ graph' = p
  /\ Goto(p, "acceptAccount")
  /\ UNCHANGED <<user, link, tomb, dotypos, linkedEver, intent, attributed,
                 lockA, target, outcome, autoLinked, signInCreated,
                 linkedWhileMarked, tries, codeLive, revived>>

\* requireCurrentLink first: a gone or deleting account is
\* account_unavailable, which keeps the intent pending. Then referral-verdict.ts
\* evaluateReferral: a code that no longer resolves to an invitation is
\* `unavailable` before any attribution is read. signup-referral.ts
\* checkSignupReferral then checks the permanent attribution before settling an
\* unavailable code as code-unusable, so an already-recorded attribution settles
\* as applied even after the code lapses. An existing attribution from the same
\* referrer while the code is still live is already_accepted, which it also
\* reads as applied.
AcceptDecides(p) ==
  /\ pc[p] = "acceptAccount"
  /\ lockA = Nobody
  /\ graph' = Nobody
  /\ LET ok == user = "live" /\ link = target[p]
         records == ok /\ codeLive
         result == IF ~ok
                   THEN IF Fault = "unavailableReadAsApplied" THEN "applied"
                        ELSE "pending"
                   ELSE IF attributed
                   THEN IF Fault = "alreadyAcceptedRejected" THEN "notApplied"
                        ELSE "applied"
                   ELSE IF ~codeLive THEN "notApplied"
                   ELSE "applied"
     IN /\ attributed' = (attributed \/ records)
        /\ outcome' = IF p = "signIn" THEN outcome
                      ELSE [outcome EXCEPT ![p] = result]
  /\ Goto(p, IF p = "signIn" THEN "done" ELSE "settle")
  /\ UNCHANGED <<user, link, tomb, dotypos, linkedEver, intent, lockA, target,
                 autoLinked, signInCreated, linkedWhileMarked, tries, codeLive, revived>>

\* ReferralSignupIntentRepository.settle: one conditional update of a still
\* unsettled intent. A pending result settles nothing.
Settles(p) ==
  /\ pc[p] = "settle"
  /\ intent' = IF outcome[p] # "pending" /\ intent = "open"
               THEN outcome[p] ELSE intent
  /\ Goto(p, "done")
  /\ UNCHANGED <<user, link, tomb, dotypos, linkedEver, attributed, lockA,
                 graph, target, outcome, autoLinked, signInCreated,
                 linkedWhileMarked, tries, codeLive, revived>>

----
\* Deletion: Better Auth deleteUser (better-auth dist/api/routes/update-user.mjs)
\* awaits beforeDelete (features/account/auth/auth-server.ts), which runs
\* customer-account-deletion.ts expireLinkedDotyposProfile in withActiveAccount
\* with the `present` recheck, then removes the user. current-account-deletion.ts
\* requires only a verified session, so a marked account can retry.
DeleteEnters ==
  /\ pc["delete"] = "idle"
  /\ user # "gone"
  /\ lockA = Nobody
  /\ lockA' = "delete"
  /\ Goto("delete", "mark")
  /\ UNCHANGED <<user, link, tomb, dotypos, linkedEver, intent, attributed,
                 graph, target, outcome, autoLinked, signInCreated,
                 linkedWhileMarked, tries, codeLive, revived>>

\* markDeletionRequested commits in its own transaction.
DeleteMarks ==
  /\ pc["delete"] = "mark"
  /\ user' = "marked"
  /\ Goto("delete", "expire")
  /\ UNCHANGED <<link, tomb, dotypos, linkedEver, intent, attributed, lockA,
                 graph, target, outcome, autoLinked, signInCreated,
                 linkedWhileMarked, tries, codeLive, revived>>

\* Reconcile the account's opaque provisioning marker, then expire the linked
\* profile and every proven profile created or reactivated by this account.
\* A missing customer is idempotent success. The avatar and invitation
\* removal after it are folded into the same retryable step.
DeleteExpires ==
  /\ pc["delete"] = "expire"
  /\ dotypos' = [c \in Customers |->
       IF (c = link \/ c \in Created \/ c \in revived)
          /\ dotypos[c] # "absent" /\ Fault # "skipExpire"
       THEN "expired" ELSE dotypos[c]]
  /\ Goto("delete", "tombstone")
  /\ UNCHANGED <<user, link, tomb, linkedEver, intent, attributed, lockA,
                 graph, target, outcome, autoLinked, signInCreated,
                 linkedWhileMarked, tries, codeLive, revived>>

\* A provider step fails retryably: the hook fails, so Better Auth keeps the
\* user, and the marker stays for the retry.
DeleteProviderFails ==
  /\ pc["delete"] = "expire"
  /\ Release("delete")
  /\ IF Fault = "hookFailureIgnored"
     THEN /\ user' = "gone"
          /\ intent' = "none"
          /\ Goto("delete", "done")
     ELSE /\ Goto("delete", "failed")
          /\ UNCHANGED <<user, intent, codeLive, revived>>
  /\ UNCHANGED <<link, tomb, dotypos, linkedEver, attributed, graph, target,
                 outcome, autoLinked, signInCreated, linkedWhileMarked, tries, codeLive, revived>>

\* customer-account.repository.ts tombstone: upsert deleted_at (the first
\* instant wins) and give up the Dotypos customer. Then the section ends.
DeleteTombstones ==
  /\ pc["delete"] = "tombstone"
  /\ tomb' = TRUE
  /\ link' = IF Fault = "tombstoneKeepsLink" THEN link ELSE Nobody
  /\ Release("delete")
  /\ Goto("delete", "removeIdentity")
  /\ UNCHANGED <<user, dotypos, linkedEver, intent, attributed, graph, target,
                 outcome, autoLinked, signInCreated, linkedWhileMarked, tries, codeLive, revived>>

\* internalAdapter.deleteUser; the signup intent goes by FK cascade.
DeleteRemovesIdentity ==
  /\ pc["delete"] = "removeIdentity"
  /\ user' = "gone"
  /\ intent' = "none"
  /\ Goto("delete", "done")
  /\ UNCHANGED <<link, tomb, dotypos, linkedEver, attributed, lockA, graph,
                 target, outcome, autoLinked, signInCreated, linkedWhileMarked,
                 tries, codeLive, revived>>

\* The process dies after the marker commits. Its lock connection closes.
DeleteCrashes ==
  /\ pc["delete"] \in {"expire", "tombstone", "removeIdentity"}
  /\ Release("delete")
  /\ Goto("delete", "failed")
  /\ UNCHANGED <<user, link, tomb, dotypos, linkedEver, intent, attributed,
                 graph, target, outcome, autoLinked, signInCreated,
                 linkedWhileMarked, tries, codeLive, revived>>

DeleteRetries ==
  /\ pc["delete"] = "failed"
  /\ tries["delete"] = 0
  /\ user # "gone"
  /\ tries' = [tries EXCEPT !["delete"] = 1]
  /\ Goto("delete", "idle")
  /\ UNCHANGED <<user, link, tomb, dotypos, linkedEver, intent, attributed,
                 lockA, graph, target, outcome, autoLinked, signInCreated,
                 linkedWhileMarked, codeLive, revived>>

----
\* A signed-in checkout completes its payment inside the account section
\* (`active` recheck). features/referrals/referral-invitation-ledger.ts
\* lockFirstBooking takes the graph lock with a 5-second bounded wait, the
\* only way db/workspace-lock-ledger.ts lets a transaction take a lock ranked
\* below a section it runs under.
CheckoutEnters ==
  /\ pc["checkout"] = "idle"
  /\ lockA = Nobody
  /\ Recheck("active")
  /\ lockA' = "checkout"
  /\ Goto("checkout", "graph")
  /\ UNCHANGED <<user, link, tomb, dotypos, linkedEver, intent, attributed,
                 graph, target, outcome, autoLinked, signInCreated,
                 linkedWhileMarked, tries, codeLive, revived>>

\* The payment transaction takes the graph lock and commits; the section ends.
CheckoutPays ==
  /\ pc["checkout"] = "graph"
  /\ graph = Nobody
  /\ Release("checkout")
  /\ Goto("checkout", "done")
  /\ UNCHANGED <<user, link, tomb, dotypos, linkedEver, intent, attributed,
                 graph, target, outcome, autoLinked, signInCreated,
                 linkedWhileMarked, tries, codeLive, revived>>

\* The bounded wait expires: the payment fails retryably and the section ends.
CheckoutLockTimesOut ==
  /\ pc["checkout"] = "graph"
  /\ graph # Nobody
  /\ Fault # "unboundedGraphWait"
  /\ Release("checkout")
  /\ Goto("checkout", "done")
  /\ UNCHANGED <<user, link, tomb, dotypos, linkedEver, intent, attributed,
                 graph, target, outcome, autoLinked, signInCreated,
                 linkedWhileMarked, tries, codeLive, revived>>

----
\* Flows that never start, gave up, or finished.
Finished ==
  /\ pc["signIn"] \in {"idle", "done"}
  /\ pc["complete"] \in {"idle", "done", "failed"}
  /\ pc["tab"] \in {"idle", "done"}
  /\ pc["delete"] \in {"idle", "done", "failed"}
  /\ pc["checkout"] \in {"idle", "done"}
Done == Finished /\ UNCHANGED vars

Next ==
  \/ SignInEnters \/ SignInFindsLink \/ SignInClassifies \/ SignInClaims
  \/ SignInClaimFails \/ CodeLapses
  \/ CompleteEnters \/ CompleteResolves \/ CompleteCreates
  \/ CompleteClaims \/ CompleteClaimFails \/ CompleteRetries
  \/ CompleteSkipsSettle
  \/ \E p \in {"complete", "tab"} : SettleLoads(p) \/ Settles(p)
  \/ \E p \in {"signIn", "complete", "tab"} :
       AcceptTakesGraph(p) \/ AcceptDecides(p)
  \/ DeleteEnters \/ DeleteMarks \/ DeleteExpires \/ DeleteProviderFails
  \/ DeleteTombstones \/ DeleteRemovesIdentity \/ DeleteCrashes
  \/ DeleteRetries
  \/ CheckoutEnters \/ CheckoutPays \/ CheckoutLockTimesOut
  \/ Done

Spec == Init /\ [][Next]_vars

----
\* No link is recorded once the account awaits deletion.
NoLinkWhileDeletionRequested == ~linkedWhileMarked

\* A tombstoned account holds no Dotypos customer, so it never comes back.
TombstoneHoldsNoCustomer == tomb => link = Nobody

\* Once Better Auth removed the identity, the durable account is a tombstone
\* without a customer, and no signup intent remains.
DeletedIdentityLeavesTombstone ==
  user = "gone" => tomb /\ link = Nobody /\ intent = "none"

\* Once the identity is gone, no Dotypos customer this account linked is
\* still active.
DeletedLinkedProfileExpired ==
  user = "gone" => \A c \in linkedEver : dotypos[c] # "active"

\* Once the identity is gone, no Dotypos customer that this account's
\* completion created, or that its sign-in or completion reactivated, is still
\* active, linked or not.
DeletedProvisionedProfileExpired ==
  user = "gone" => \A c \in Created \cup revived : dotypos[c] # "active"

\* autoLinked is true only when this resolution's own claim created the link.
AutoLinkedOnlyForOwnClaim == autoLinked => signInCreated

\* A signup code settles as applied only once the referral is attributed.
AppliedSignupCodeIsAttributed == intent = "applied" => attributed

\* A signup code settles as refused only while no referral is attributed.
RefusedSignupCodeIsNotAttributed == intent = "notApplied" => ~attributed
====

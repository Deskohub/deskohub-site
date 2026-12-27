---- MODULE ProvisionedProfileDeletion ----
\* Council-selected rules for profiles created or reactivated by Workspace.
\* One account, one pre-existing exact-email profile (H), one profile it
\* may create (P), and one that someone else's booking for the same email may
\* create once H expired (B). The marker is opaque and binds the provider record to the
\* durable Workspace intent. Provider write responses may be lost.
EXTENDS Naturals, FiniteSets
CONSTANT Fault, InitialH

Customers == {"H", "P", "B"}
Nobody == "none"

VARIABLES user, dotypos, link, linkedEver, intent, target, write,
          marker, proof, reservation, deleting
vars == <<user, dotypos, link, linkedEver, intent, target, write,
          marker, proof, reservation, deleting>>

Init ==
  /\ user = "live"
  /\ InitialH \in {"active", "expired", "absent"}
  /\ dotypos = [c \in Customers |-> IF c = "H" THEN InitialH ELSE "absent"]
  /\ link = Nobody
  /\ linkedEver = {}
  /\ intent = "none"
  /\ target = Nobody
  /\ write = "idle"
  /\ marker = {}
  /\ proof = {}
  /\ reservation = [c \in Customers |-> {}]
  /\ deleting = FALSE

\* Persist the opaque intent before calling Dotypos.
StartCreate ==
  /\ user = "live" /\ ~deleting
  /\ link = Nobody /\ intent = "none" /\ write \in {"idle", "absent"}
  /\ intent' = "create"
  /\ target' = Nobody
  /\ write' = "pending"
  /\ UNCHANGED <<user, dotypos, link, linkedEver, marker, proof,
                 reservation, deleting>>

\* Known IDs are reserved before a reactivation. A conflicting reservation
\* prevents the write.
StartReactivate ==
  /\ user = "live" /\ ~deleting
  /\ link = Nobody /\ intent = "none" /\ write \in {"idle", "absent"}
  /\ dotypos["H"] = "expired"
  /\ reservation["H"] = {}
  /\ intent' = "reactivate"
  /\ target' = "H"
  /\ write' = "pending"
  /\ reservation' = [reservation EXCEPT !["H"] = {"workspacePending"}]
  /\ UNCHANGED <<user, dotypos, link, linkedEver, marker, proof, deleting>>

\* A create with a returned ID records marker evidence and reserves that ID
\* before a link can become visible.
CreateReturns ==
  /\ intent = "create" /\ write = "pending"
  /\ dotypos' = [dotypos EXCEPT !["P"] = "active"]
  /\ marker' = marker \cup {"P"}
  /\ proof' = proof \cup {"P"}
  /\ target' = "P"
  /\ reservation' = [reservation EXCEPT !["P"] = {"workspacePending"}]
  /\ write' = "settled"
  /\ UNCHANGED <<user, link, linkedEver, intent, deleting>>

\* Dotypos committed the create but the response was lost. The provider
\* marker is recoverable, while the caller has not yet learned the ID.
CreateResponseLost ==
  /\ intent = "create" /\ write = "pending"
  /\ dotypos' = [dotypos EXCEPT !["P"] = "active"]
  /\ marker' = IF Fault \in {"writeWithoutMarker", "emptySearchResolvesActiveWrite"}
               THEN marker ELSE marker \cup {"P"}
  /\ target' = Nobody
  /\ write' = "uncertain"
  /\ UNCHANGED <<user, link, linkedEver, intent, proof, reservation, deleting>>

ReactivateReturns ==
  /\ intent = "reactivate" /\ write = "pending" /\ target = "H"
  /\ reservation["H"] = {"workspacePending"}
  /\ dotypos' = [dotypos EXCEPT !["H"] = "active"]
  /\ marker' = marker \cup {"H"}
  /\ proof' = proof \cup {"H"}
  /\ write' = "settled"
  /\ UNCHANGED <<user, link, linkedEver, intent, target, reservation, deleting>>

ReactivateResponseLost ==
  /\ intent = "reactivate" /\ write = "pending" /\ target = "H"
  /\ reservation["H"] = {"workspacePending"}
  /\ dotypos' = [dotypos EXCEPT !["H"] = "active"]
  /\ marker' = IF Fault \in {"writeWithoutMarker", "emptySearchResolvesActiveWrite"}
               THEN marker ELSE marker \cup {"H"}
  /\ write' = "uncertain"
  /\ UNCHANGED <<user, link, linkedEver, intent, target, proof, reservation, deleting>>

\* A definitive no-write response allows a retry of the same durable intent.
ProviderConfirmsNoWrite ==
  /\ write = "pending"
  /\ write' = "absent"
  /\ UNCHANGED <<user, dotypos, link, linkedEver, intent, target, marker,
                 proof, reservation, deleting>>

\* A failed reactivation can leave the known customer expired. A lost
\* create without marker evidence stays unresolved on an empty search.
ReactivateDidNotLand ==
  /\ intent = "reactivate" /\ write = "pending"
  /\ write' = "uncertain"
  /\ UNCHANGED <<user, dotypos, link, linkedEver, intent, target, marker,
                 proof, reservation, deleting>>

\* findOrCreateCustomer: a booking for the email finds only an expired profile
\* and creates a current one. The customer-email lock keeps it out while a
\* provider write is in flight.
BookingCreates ==
  /\ user = "live" /\ write # "pending"
  /\ dotypos = [c \in Customers |-> IF c = "H" THEN "expired" ELSE "absent"]
  /\ dotypos' = [dotypos EXCEPT !["B"] = "active"]
  /\ UNCHANGED <<user, link, linkedEver, intent, target, write, marker,
                 proof, reservation, deleting>>

\* A version read can still show the old expiry even after activation.
\* sawExpired is an observation, while dotypos is the actual provider state.
ObserveExpired ==
  /\ intent = "reactivate" /\ write = "uncertain"
  /\ user = "marked" \/ (user = "live" /\ dotypos["B"] = "active")
  /\ write' = "sawExpired"
  /\ UNCHANGED <<user, dotypos, link, linkedEver, intent, target, marker,
                 proof, reservation, deleting>>

\* If-Match can only confirm the unchanged expired version. Its same-value
\* PATCH advances the version, removing the late commit transition.
ConfirmExpired ==
  /\ write = "sawExpired"
  /\ IF dotypos["H"] = "expired"
     THEN write' = IF Fault = "omitVersionAdvance" THEN "unfenced" ELSE "absent"
     ELSE write' = IF Fault = "trustStaleObservation" THEN "absent" ELSE "uncertain"
  /\ UNCHANGED <<user, dotypos, link, linkedEver, intent, target, marker,
                 proof, reservation, deleting>>

\* held-customer-account-link.ts releaseReservation: the booking's profile
\* replaces the reserved one, but only once a late activation can't land.
\* The link to B then needs no intent of its own.
SupersedeReservation ==
  /\ user = "live" /\ ~deleting /\ link = Nobody
  /\ intent = "reactivate" /\ dotypos["B"] = "active"
  /\ write \in {"absent", "unfenced"}
     \/ (Fault = "supersedeUnconfirmed" /\ write = "uncertain")
  /\ intent' = "superseded"
  /\ write' = IF write = "absent" THEN "absent" ELSE "unfenced"
  /\ target' = Nobody
  /\ link' = "B"
  /\ linkedEver' = linkedEver \cup {"B"}
  /\ reservation' = [reservation EXCEPT !["H"] = {}, !["B"] = {"workspaceLive"}]
  /\ UNCHANGED <<user, dotypos, marker, proof, deleting>>

LateCommit ==
  /\ intent \in {"reactivate", "superseded"} /\ dotypos["H"] = "expired"
  /\ write \in {"uncertain", "sawExpired", "unfenced"}
  /\ dotypos' = [dotypos EXCEPT !["H"] = "active"]
  /\ marker' = marker \cup {"H"}
  /\ UNCHANGED <<user, link, linkedEver, intent, target, write, proof,
                 reservation, deleting>>

ReconcileFound ==
  /\ write = "uncertain" /\ marker # {}
  /\ \E c \in marker :
       /\ target' = c
       /\ proof' = proof \cup {c}
       /\ reservation' = IF reservation[c] = {}
                         THEN [reservation EXCEPT ![c] = {"workspacePending"}]
                         ELSE reservation
  /\ write' = "settled"
  /\ UNCHANGED <<user, dotypos, link, linkedEver, intent, marker, deleting>>

ReconcileAbsent ==
  /\ write = "uncertain" /\ marker = {}
  /\ ((intent = "reactivate" /\ user = "live" /\ dotypos["H"] = "expired")
      \/ Fault = "emptySearchResolvesActiveWrite")
  /\ write' = "absent"
  /\ UNCHANGED <<user, dotypos, link, linkedEver, intent, target, marker,
                 proof, reservation, deleting>>

\* Retry is possible only after a definitive no-write result. In particular,
\* uncertainty cannot trigger a second create or reactivation.
RetryAfterReconcile ==
  /\ write = "absent" /\ intent \in {"create", "reactivate"}
  /\ intent = "reactivate" => dotypos["B"] # "active"
  /\ user = "live" /\ ~deleting
  /\ write' = "pending"
  /\ target' = IF Fault = "retryDropsKnownTarget" THEN Nobody ELSE target
  /\ UNCHANGED <<user, dotypos, link, linkedEver, intent, marker,
                 proof, reservation, deleting>>

\* A legacy active exact-email profile may be linked after an exclusive
\* reservation, but without proof of a Workspace write it is not owned by the
\* provisioning flow. This action models the account-link claim transaction.
Claim ==
  /\ user = "live" /\ ~deleting /\ link = Nobody
  /\ write = "settled" /\ target \in Customers
  /\ (reservation[target] \in {{}, {"workspacePending"}} \/ Fault = "claimWithoutReservation")
  /\ link' = target
  /\ linkedEver' = linkedEver \cup {target}
  /\ reservation' = [reservation EXCEPT ![target] =
       IF reservation[target] = {"other"} THEN reservation[target] ELSE {"workspaceLive"}]
  /\ UNCHANGED <<user, dotypos, intent, target, write, marker, proof, deleting>>

ClaimHistorical ==
  /\ user = "live" /\ ~deleting /\ link = Nobody
  /\ write \in {"idle", "absent"} /\ dotypos["H"] = "active"
  /\ (reservation["H"] \in {{}, {"workspacePending"}} \/ Fault = "claimWithoutReservation")
  /\ link' = "H"
  /\ linkedEver' = linkedEver \cup {"H"}
  /\ reservation' = [reservation EXCEPT !["H"] =
       IF reservation["H"] = {"other"} THEN reservation["H"] ELSE {"workspaceLive"}]
  /\ UNCHANGED <<user, dotypos, intent, target, write, marker, proof, deleting>>

\* An outside claim can reserve an active historical profile first. Claims of
\* a marker-bearing pending profile see its reservation token and wait.
OtherClaimsHistorical ==
  /\ dotypos["H"] = "active" /\ "H" \notin marker
  /\ reservation["H"] = {}
  /\ reservation' = [reservation EXCEPT !["H"] = {"other"}]
  /\ UNCHANGED <<user, dotypos, link, linkedEver, intent, target, write,
                 marker, proof, deleting>>

InjectDoubleReservation ==
  /\ Fault = "doubleReserve"
  /\ \E c \in Customers : reservation[c] = {"workspacePending"}
  /\ reservation' = [c \in Customers |->
       IF reservation[c] = {"workspacePending"}
       THEN {"workspacePending", "other"} ELSE reservation[c]]
  /\ UNCHANGED <<user, dotypos, link, linkedEver, intent, target, write,
                 marker, proof, deleting>>

\* The account's linked read must ignore pending claims. This fault returns
\* the customer from an in-flight reservation as if the account were linked.
PendingClaimLeaksIntoRead ==
  /\ Fault = "pendingClaimsVisible"
  /\ link = Nobody
  /\ \E c \in Customers : reservation[c] = {"workspacePending"}
  /\ link' = CHOOSE c \in Customers : reservation[c] = {"workspacePending"}
  /\ UNCHANGED <<user, dotypos, linkedEver, intent, target, write, marker,
                 proof, reservation, deleting>>

RequestDeletion ==
  /\ user = "live" /\ ~deleting
  /\ write # "pending"
  /\ user' = "marked"
  /\ deleting' = TRUE
  /\ UNCHANGED <<dotypos, link, linkedEver, intent, target, write, marker,
                 proof, reservation>>

DeletionExpires ==
  /\ user = "marked" /\ write \in {"idle", "settled", "absent"}
  /\ dotypos' = [c \in Customers |->
       IF c \in linkedEver \cup proof \/ (Fault = "expireByEmail" /\ c = "H")
       THEN IF dotypos[c] = "active" THEN "expired" ELSE dotypos[c]
       ELSE dotypos[c]]
  /\ UNCHANGED <<user, link, linkedEver, intent, target, write, marker,
                 proof, reservation, deleting>>

DeletionCompletes ==
  /\ user = "marked" /\ deleting
  /\ \/ /\ write \in {"idle", "settled", "absent", "unfenced"}
        /\ \A c \in linkedEver \cup proof : dotypos[c] # "active"
        /\ user' = "gone"
        /\ link' = Nobody
        /\ reservation' = [c \in Customers |-> IF "workspacePending" \in reservation[c] \/ "workspaceLive" \in reservation[c] THEN {} ELSE reservation[c]]
        /\ UNCHANGED <<dotypos, linkedEver, intent, target, write, marker, proof, deleting>>
     \/ /\ Fault = "deleteWhileUncertain" /\ write = "uncertain"
        /\ user' = "gone"
        /\ link' = Nobody
        /\ UNCHANGED <<dotypos, linkedEver, intent, target, write, marker, proof, reservation, deleting>>
     \/ /\ Fault = "tombstoneBeforeExpire" /\ write \in {"idle", "settled", "absent"}
        /\ user' = "gone"
        /\ link' = Nobody
        /\ UNCHANGED <<dotypos, linkedEver, intent, target, write, marker, proof, reservation, deleting>>

Done == user = "gone" /\ UNCHANGED vars

LinkedReadHasLiveReservation == link = Nobody \/ reservation[link] = {"workspaceLive"}
ReservationExclusive == \A c \in Customers : Cardinality(reservation[c]) <= 1
NoUnresolvedDeletion == user # "gone" \/ write \notin {"pending", "uncertain", "sawExpired"}
NoActivationAfterDeletion ==
  user = "gone" /\ intent = "reactivate" => dotypos["H"] # "active"
\* Two current profiles for one email make every later booking ambiguous.
SupersededStaysExpired ==
  intent = "superseded" => dotypos["H"] # "active"
DeletedKnownProfileExpired ==
  user = "gone" => \A c \in linkedEver \cup proof : dotypos[c] # "active"
DeletedAccountUnlinked == user = "gone" => link = Nobody
HistoricalUnlinkedUntouched ==
  InitialH = "active" /\ "H" \notin linkedEver /\ "H" \notin proof
    => dotypos["H"] = "active"
WriteHasDurableIntent ==
  write \in {"pending", "uncertain", "settled"} => intent # "none"
KnownReactivationRetainsTarget ==
  intent = "reactivate" /\ write = "pending"
    => target = "H" /\ reservation["H"] = {"workspacePending"}
AbsentWriteHasNoActiveTarget ==
  write = "absent"
    => (intent = "create" => dotypos["P"] # "active")
       /\ (intent = "reactivate" => dotypos["H"] # "active")

Next ==
  \/ StartCreate
  \/ StartReactivate
  \/ CreateReturns
  \/ CreateResponseLost
  \/ ReactivateReturns
  \/ ReactivateResponseLost
  \/ ReactivateDidNotLand
  \/ BookingCreates
  \/ SupersedeReservation
  \/ ObserveExpired
  \/ ConfirmExpired
  \/ LateCommit
  \/ ProviderConfirmsNoWrite
  \/ ReconcileFound
  \/ ReconcileAbsent
  \/ RetryAfterReconcile
  \/ Claim
  \/ ClaimHistorical
  \/ OtherClaimsHistorical
  \/ InjectDoubleReservation
  \/ PendingClaimLeaksIntoRead
  \/ RequestDeletion
  \/ DeletionExpires
  \/ DeletionCompletes
  \/ Done

Spec == Init /\ [][Next]_vars
====

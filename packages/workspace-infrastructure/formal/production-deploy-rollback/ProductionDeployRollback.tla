---- MODULE ProductionDeployRollback ----
CONSTANT Fault
VARIABLES phase, mode, migrated, staged, attempted, live, healthy, checked, restoreFailed
vars == <<phase, mode, migrated, staged, attempted, live, healthy, checked, restoreFailed>>
VC == "Vercel"
GCP == "GCP"
Baseline(side) == IF side = GCP /\ mode = "first" THEN "absent" ELSE "previous"
Sides == IF mode = "disabled" THEN {VC} ELSE {VC, GCP}

Init ==
  /\ phase = "prepare"
  /\ mode \in {"disabled", "existing", "first"}
  /\ migrated = FALSE
  /\ staged = FALSE
  /\ attempted = {}
  /\ live = [side \in {VC, GCP} |-> Baseline(side)]
  /\ healthy = FALSE
  /\ checked = FALSE
  /\ restoreFailed = {}

\* Typecheck, capture baselines, build Vercel staging and the immutable GCP image.
\* With existing GCP, stage at zero traffic and check candidate health.
\* A first GCP deployment leaves the service absent until PromoteGCP.
\* The foundation applied here also creates the Cloud Scheduler jobs. They call
\* the scheduler worker's service URL, so before PromoteGCP they reach the
\* baseline worker, or nothing on a first deployment. Restore leaves them as applied.
Prepare ==
  /\ phase = "prepare"
  /\ phase' = "migrate"
  /\ live' = IF Fault = "earlyTraffic" /\ mode # "disabled"
             THEN [live EXCEPT ![GCP] = "candidate"] ELSE live
  /\ UNCHANGED <<mode, migrated, staged, attempted, healthy, checked, restoreFailed>>

Migrate ==
  /\ phase = "migrate"
  /\ phase' = "stageVercel"
  /\ migrated' = TRUE
  /\ UNCHANGED <<mode, staged, attempted, live, healthy, checked, restoreFailed>>

\* After migration, probe the staged deployment's auth and RPC readiness.
ProbeStagedVercel ==
  /\ phase = "stageVercel"
  /\ phase' = IF mode = "disabled" THEN "promoteVercel" ELSE "promoteGCP"
  /\ staged' = TRUE
  /\ UNCHANGED <<mode, migrated, attempted, live, healthy, checked, restoreFailed>>

PromoteGCP ==
  /\ phase = "promoteGCP"
  /\ phase' = "checkGCP"
  /\ attempted' = attempted \cup {GCP}
  /\ live' = [live EXCEPT ![GCP] = "candidate"]
  /\ UNCHANGED <<mode, migrated, staged, healthy, checked, restoreFailed>>

CheckGCP ==
  /\ phase = "checkGCP"
  /\ phase' = "promoteVercel"
  /\ healthy' = TRUE
  /\ UNCHANGED <<mode, migrated, staged, attempted, live, checked, restoreFailed>>

PromoteVercel ==
  /\ phase = "promoteVercel"
  /\ phase' = "smoke"
  /\ attempted' = attempted \cup {VC}
  /\ live' = [live EXCEPT ![VC] = "candidate"]
  /\ UNCHANGED <<mode, migrated, staged, healthy, checked, restoreFailed>>

Smoke ==
  /\ phase = "smoke"
  /\ phase' = "released"
  /\ checked' = (Fault # "skipSmoke")
  /\ UNCHANGED <<mode, migrated, staged, attempted, live, healthy, restoreFailed>>

\* An interrupted mutation may apply before the caller knows its result.
\* Cloud Run applies its API and workers separately, so a failed apply can
\* also leave only some workloads on the candidate.
Fail ==
  /\ phase \in {"prepare", "migrate", "stageVercel", "promoteGCP", "checkGCP", "promoteVercel", "smoke"}
  /\ phase' = "recover"
  /\ LET side == IF phase = "promoteGCP" THEN GCP ELSE VC IN
       IF phase \in {"promoteGCP", "promoteVercel"}
       THEN /\ attempted' = attempted \cup {side}
            /\ live' \in
                 IF side = GCP
                 THEN {live, [live EXCEPT ![GCP] = "candidate"],
                             [live EXCEPT ![GCP] = "partial"]}
                 ELSE {live, [live EXCEPT ![VC] = "candidate"]}
       ELSE /\ attempted' = IF Fault = "silentFailure" /\ phase = "smoke"
                            THEN attempted \ {GCP} ELSE attempted
            /\ UNCHANGED live
  /\ UNCHANGED <<mode, migrated, staged, healthy, checked, restoreFailed>>

\* Each pending side gets its own restore outcome, even after another fails.
\* A restore that cannot be verified may still have applied.
Restore ==
  /\ phase = "recover"
  /\ \E side \in attempted:
       /\ attempted' = attempted \ {side}
       /\ \/ /\ live' = [live EXCEPT ![side] =
                          IF Fault = "wrongBaseline" THEN "wrongRevision" ELSE Baseline(side)]
             /\ UNCHANGED restoreFailed
          \/ /\ live' \in {live, [live EXCEPT ![side] = Baseline(side)]}
             /\ restoreFailed' = restoreFailed \cup {side}
  /\ UNCHANGED <<phase, mode, migrated, staged, healthy, checked>>

ReportRecovery ==
  /\ phase = "recover"
  /\ attempted = {}
  /\ phase' = IF restoreFailed = {} THEN "restored" ELSE "recoveryNeeded"
  /\ UNCHANGED <<mode, migrated, staged, attempted, live, healthy, checked, restoreFailed>>

Done ==
  /\ phase \in {"released", "restored", "recoveryNeeded"}
  /\ Fault # "deadlock"
  /\ UNCHANGED vars

Next == Prepare \/ Migrate \/ ProbeStagedVercel \/ PromoteGCP \/ CheckGCP
        \/ PromoteVercel \/ Smoke \/ Fail \/ Restore \/ ReportRecovery \/ Done

NoPreMigrationLiveTraffic ==
  ~migrated => \A side \in Sides: live[side] = Baseline(side)

NoSilentBrokenOrSplitTerminalState ==
  /\ phase = "released" => \A side \in Sides: live[side] = "candidate"
  /\ phase = "restored" =>
       /\ restoreFailed = {}
       /\ attempted = {}
       /\ \A side \in Sides: live[side] \notin {"candidate", "partial"}
  /\ phase = "recoveryNeeded" => attempted = {} /\ restoreFailed # {}

NoPromotedUntestedRelease ==
  /\ (live[VC] = "candidate" /\ phase \notin {"recover", "recoveryNeeded"}) =>
       staged /\ (mode = "disabled" \/ healthy)
  /\ phase = "released" => checked

RollbackTargetsRecordedBaseline ==
  \A side \in Sides:
    /\ live[side] \in
         (IF side = GCP THEN {Baseline(side), "candidate", "partial"}
          ELSE {Baseline(side), "candidate"})
    /\ (phase = "restored") => live[side] = Baseline(side)
====

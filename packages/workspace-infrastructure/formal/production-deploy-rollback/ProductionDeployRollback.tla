---- MODULE ProductionDeployRollback ----
CONSTANT Fault
VARIABLES phase, mode, migrated, staged, attempted, live, healthy, checked, restoreFailed,
          lock, doubt, pending, recorded, refused, stolen, unreached
\* The Cloud Run release record and its writer lock:
\* - lock: "free", "inDoubt" (its holder recorded that it ended without a
\*   known outcome) or "held" (its holder may still run, or was killed).
\* - doubt: a deploy started whose outcome nobody has proven since, or a
\*   rollback found a confirmed release to undo and could not record that.
\* - pending: the record names a traffic change that is not finished. A
\*   promotion stays pending while its release serves unverified.
\* - recorded: the record's active release, the one a next release returns to.
\* - refused, stolen: a rollback was refused, or took a held lock over.
\* - unreached: a rollback failed before it could take the lock.
release == <<lock, doubt, pending, recorded, refused, stolen, unreached>>
vars == <<phase, mode, migrated, staged, attempted, live, healthy, checked, restoreFailed, release>>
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
  /\ lock = "free"
  /\ doubt = FALSE
  /\ pending = FALSE
  /\ recorded = Baseline(GCP)
  /\ refused = FALSE
  /\ stolen = FALSE
  /\ unreached = FALSE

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
  /\ UNCHANGED <<mode, migrated, staged, attempted, healthy, checked, restoreFailed, release>>

Migrate ==
  /\ phase = "migrate"
  /\ phase' = "stageVercel"
  /\ migrated' = TRUE
  /\ UNCHANGED <<mode, staged, attempted, live, healthy, checked, restoreFailed, release>>

\* After migration, probe the staged deployment's auth and RPC readiness.
ProbeStagedVercel ==
  /\ phase = "stageVercel"
  /\ phase' = IF mode = "disabled" THEN "promoteVercel" ELSE "promoteGCP"
  /\ staged' = TRUE
  /\ UNCHANGED <<mode, migrated, attempted, live, healthy, checked, restoreFailed, release>>

\* The promoted release serves, but stays pending: it is unverified until
\* Confirm records that its checks passed.
PromoteGCP ==
  /\ phase = "promoteGCP"
  /\ phase' = "checkGCP"
  /\ attempted' = attempted \cup {GCP}
  /\ live' = [live EXCEPT ![GCP] = "candidate"]
  /\ recorded' = IF Fault = "settleAsGood" THEN "candidate" ELSE recorded
  /\ pending' = (Fault # "settleAsGood")
  /\ UNCHANGED <<lock, doubt, refused, stolen, unreached>>
  /\ UNCHANGED <<mode, migrated, staged, healthy, checked, restoreFailed>>

\* The record names the candidate as the release to return to.
Confirmed ==
  /\ recorded' = "candidate"
  /\ pending' = FALSE
  /\ UNCHANGED <<lock, doubt, refused, stolen, unreached>>

CheckGCP ==
  /\ phase = "checkGCP"
  /\ phase' = "promoteVercel"
  /\ healthy' = TRUE
  /\ IF Fault = "confirmUnchecked" THEN Confirmed ELSE UNCHANGED release
  /\ UNCHANGED <<mode, migrated, staged, attempted, live, checked, restoreFailed>>

PromoteVercel ==
  /\ phase = "promoteVercel"
  /\ phase' = "smoke"
  /\ attempted' = attempted \cup {VC}
  /\ live' = [live EXCEPT ![VC] = "candidate"]
  /\ UNCHANGED <<mode, migrated, staged, healthy, checked, restoreFailed, release>>

Smoke ==
  /\ phase = "smoke"
  /\ phase' = "confirm"
  /\ checked' = (Fault # "skipSmoke")
  /\ UNCHANGED <<mode, migrated, staged, attempted, live, healthy, restoreFailed, release>>

\* One compare-and-set, without the lock. Without Cloud Run there is no
\* record to write.
Confirm ==
  /\ phase = "confirm"
  /\ phase' = "released"
  /\ IF mode = "disabled" THEN UNCHANGED release ELSE Confirmed
  /\ UNCHANGED <<mode, migrated, staged, attempted, live, healthy, checked, restoreFailed>>

GCPAfterDeploy == {live, [live EXCEPT ![GCP] = "candidate"],
                        [live EXCEPT ![GCP] = "partial"]}

\* A Cloud Run promotion can fail in four ways. Cloud Run applies its API and
\* workers separately, so a failed deploy can leave only some of them on the
\* candidate.
FailedGCPPromotion ==
  /\ UNCHANGED <<recorded, refused, stolen, unreached>>
  /\ \* Planning failed: nothing was applied, and the record takes the
     \* traffic change back.
     \/ /\ live' \in IF Fault = "unprovenNotStarted" THEN GCPAfterDeploy ELSE {live}
        /\ lock' = IF Fault = "planLocks" THEN "inDoubt" ELSE "free"
        /\ UNCHANGED <<doubt, pending>>
     \* The deploy ended, but readback never showed the candidate serving.
     \/ /\ live' \in GCPAfterDeploy
        /\ pending' = TRUE
        /\ UNCHANGED <<lock, doubt>>
     \* The deploy failed or was interrupted, and its run recorded that.
     \* Or the run was killed first, which leaves its lock held.
     \/ /\ live' \in GCPAfterDeploy
        /\ lock' \in {"inDoubt", "held"}
        /\ doubt' = TRUE
        /\ pending' = TRUE

\* An interrupted mutation may apply before the caller knows its result.
Fail ==
  /\ phase \in {"prepare", "migrate", "stageVercel", "promoteGCP", "checkGCP", "promoteVercel", "smoke", "confirm"}
  /\ phase' = "recover"
  /\ CASE phase = "promoteGCP" ->
            /\ attempted' = attempted \cup {GCP}
            /\ FailedGCPPromotion
       [] phase = "promoteVercel" ->
            /\ attempted' = attempted \cup {VC}
            /\ live' \in {live, [live EXCEPT ![VC] = "candidate"]}
            /\ UNCHANGED release
       [] phase = "confirm" ->
            /\ UNCHANGED <<attempted, live>>
            /\ \/ UNCHANGED release
               \/ mode # "disabled" /\ Confirmed
       [] OTHER ->
            /\ attempted' = IF Fault = "silentFailure" /\ phase = "smoke"
                            THEN attempted \ {GCP} ELSE attempted
            /\ UNCHANGED <<live, release>>
  /\ UNCHANGED <<mode, migrated, staged, healthy, checked, restoreFailed>>

Restored(side) ==
  [live EXCEPT ![side] =
     IF Fault = "wrongBaseline" THEN "wrongRevision" ELSE Baseline(side)]

\* A restore that cannot be verified may still have applied.
RestoreVercel ==
  /\ \/ /\ live' = Restored(VC)
        /\ UNCHANGED restoreFailed
     \/ /\ live' \in {live, [live EXCEPT ![VC] = Baseline(VC)]}
        /\ restoreFailed' = restoreFailed \cup {VC}
  /\ UNCHANGED release

\* The restore needs the release lock. It takes over the one its own
\* promotion left in doubt, and never one that is still held.
RefusesRestore ==
  \/ lock = "held" /\ Fault # "stealHeld"
  \/ lock = "inDoubt" /\ Fault = "refuseInDoubt"

RestoreGCP ==
  IF RefusesRestore
  THEN /\ refused' = TRUE
       /\ restoreFailed' = restoreFailed \cup {GCP}
       /\ UNCHANGED <<live, lock, doubt, pending, recorded, stolen, unreached>>
  ELSE
    \* It could not read the record or Cloud Run, so it never took the lock.
    \/ /\ unreached' = TRUE
       /\ restoreFailed' = restoreFailed \cup {GCP}
       /\ UNCHANGED <<live, lock, doubt, pending, recorded, refused, stolen>>
    \/ /\ stolen' = (lock = "held")
       /\ UNCHANGED <<refused, unreached>>
       /\ \* Readback shows the baseline serving, which ends every doubt.
          \/ /\ live' = Restored(GCP)
             /\ lock' = "free"
             /\ doubt' = FALSE
             /\ pending' = FALSE
             /\ recorded' = Baseline(GCP)
             /\ UNCHANGED restoreFailed
          \* Planning failed after the rollback recorded its traffic change,
          \* which stays pending. Doubt it took over stays, and so does the lock.
          \* Removing a first release has no traffic change to record.
          \/ /\ mode = "existing"
             /\ restoreFailed' = restoreFailed \cup {GCP}
             /\ lock' = IF doubt /\ Fault # "forgetDoubt" THEN "inDoubt" ELSE "free"
             /\ pending' = IF Fault = "withdrawRollback" THEN pending ELSE TRUE
             /\ UNCHANGED <<live, doubt, recorded>>
          \* It failed with nothing recorded, for example because Cloud Run no
          \* longer has the baseline's revision. An unverified release is still
          \* pending then. A confirmed one needs the lock to refuse the next
          \* release.
          \/ LET toUndo == recorded = "candidate" /\ Fault # "unmarkedRollback"
             IN /\ restoreFailed' = restoreFailed \cup {GCP}
                /\ doubt' = (doubt \/ toUndo)
                /\ lock' = IF doubt' THEN "inDoubt" ELSE "free"
                /\ UNCHANGED <<live, pending, recorded>>
          \* The deploy ended, but readback never showed the baseline serving.
          \/ /\ restoreFailed' = restoreFailed \cup {GCP}
             /\ live' \in GCPAfterDeploy \cup {[live EXCEPT ![GCP] = Baseline(GCP)]}
             /\ lock' = IF doubt THEN "inDoubt" ELSE "free"
             /\ pending' = TRUE
             /\ UNCHANGED <<doubt, recorded>>
          \* The deploy failed, was interrupted, or its run was killed.
          \/ /\ restoreFailed' = restoreFailed \cup {GCP}
             /\ live' \in GCPAfterDeploy \cup {[live EXCEPT ![GCP] = Baseline(GCP)]}
             /\ lock' \in {"inDoubt", "held"}
             /\ doubt' = TRUE
             /\ pending' = TRUE
             /\ UNCHANGED recorded

\* Each pending side gets its own restore outcome, even after another fails.
Restore ==
  /\ phase = "recover"
  /\ \E side \in attempted:
       /\ attempted' = attempted \ {side}
       /\ IF side = GCP THEN RestoreGCP ELSE RestoreVercel
  /\ UNCHANGED <<phase, mode, migrated, staged, healthy, checked>>

ReportRecovery ==
  /\ phase = "recover"
  /\ attempted = {}
  /\ phase' = IF restoreFailed = {} THEN "restored" ELSE "recoveryNeeded"
  /\ UNCHANGED <<mode, migrated, staged, attempted, live, healthy, checked, restoreFailed, release>>

\* The runner is gone: no later step runs, the rollback included. Lost inside
\* a Cloud Run change, it leaves the lock held and the outcome unknown.
Lose ==
  /\ phase \in {"prepare", "migrate", "stageVercel", "promoteGCP", "checkGCP",
                "promoteVercel", "smoke", "confirm", "recover"}
  /\ phase' = "lost"
  /\ UNCHANGED <<mode, migrated, staged, attempted, healthy, checked, restoreFailed>>
  /\ \/ UNCHANGED <<live, release>>
     \/ /\ phase = "promoteGCP" \/ (phase = "recover" /\ GCP \in attempted /\ ~RefusesRestore)
        /\ live' \in GCPAfterDeploy \cup {[live EXCEPT ![GCP] = Baseline(GCP)]}
        /\ lock' = "held"
        /\ doubt' = TRUE
        /\ pending' \in {pending, TRUE}
        /\ UNCHANGED <<recorded, refused, stolen, unreached>>
     \/ /\ phase = "promoteVercel"
        /\ live' = [live EXCEPT ![VC] = "candidate"]
        /\ UNCHANGED release
     \/ /\ phase = "confirm"
        /\ mode # "disabled"
        /\ Confirmed
        /\ UNCHANGED live

Done ==
  /\ phase \in {"released", "restored", "recoveryNeeded", "lost"}
  /\ Fault # "deadlock"
  /\ UNCHANGED vars

Next == Prepare \/ Migrate \/ ProbeStagedVercel \/ PromoteGCP \/ CheckGCP
        \/ PromoteVercel \/ Smoke \/ Confirm \/ Fail \/ Lose \/ Restore
        \/ ReportRecovery \/ Done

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
  /\ (live[VC] = "candidate" /\ phase \notin {"recover", "recoveryNeeded", "lost"}) =>
       staged /\ (mode = "disabled" \/ healthy)
  /\ phase = "released" => checked

RollbackTargetsRecordedBaseline ==
  \A side \in Sides:
    /\ live[side] \in
         (IF side = GCP THEN {Baseline(side), "candidate", "partial"}
          ELSE {Baseline(side), "candidate"})
    /\ (phase = "restored") => live[side] = Baseline(side)

\* Releases are locked exactly while a deploy's outcome is unproven, so a
\* step that changed nothing never blocks the next release.
LockedExactlyWhileInDoubt ==
  (lock # "free") <=> doubt

\* What the baseline command accepts: a next release starts from this record.
NextMayStart == mode # "disabled" /\ lock = "free" /\ ~pending

\* Once a next release may start, the record tells the truth about what runs.
NextReleaseStartsFromTruth ==
  (NextMayStart /\ migrated) => live[GCP] = recorded

\* The record names a release as good only once its checks have passed. Every
\* release starts from a record like Init's, so by induction the rollback
\* target of any release, however many failed before it, has passed its checks.
OnlyCheckedReleaseIsGood ==
  recorded = "candidate" => healthy /\ checked

\* A cutover that ended without releasing never leaves its own release to a
\* next release as the one to roll back to. The exception passed every check:
\* the workflow was lost, or its rollback never reached the record, right
\* after the confirmation landed.
FailedReleaseNeverBecomesBaseline ==
  (NextMayStart /\ phase \in {"restored", "recoveryNeeded", "lost"}) =>
    /\ live[GCP] = recorded
    /\ \/ recorded = Baseline(GCP)
       \/ checked /\ (unreached \/ phase = "lost")

\* The automatic rollback runs unless the failed promotion may still be
\* running, and then it touches nothing.
RollbackRefusedOnlyWhileHeld ==
  /\ refused => lock = "held"
  /\ ~stolen
====

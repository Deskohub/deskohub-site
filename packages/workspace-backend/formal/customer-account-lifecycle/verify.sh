#!/usr/bin/env bash
set -euo pipefail

model_dir=$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)
repo_root=$(cd -- "$model_dir/../../../.." && pwd)
(
  cd -- "$repo_root/apps/deskohub-workspace"
  bun run test \
    ./features/account/backend/customer-account-sections.test.ts \
    ./features/account/backend/held-customer-account-link.test.ts \
    ./features/account/backend/customer-profile.service.test.ts \
    ./features/account/backend/signup-referral.test.ts \
    ./features/account/backend/customer-account-deletion.test.ts \
    ./features/account/backend/current-account-deletion.test.ts \
    ./features/account/backend/account-state.test.ts \
    ./features/referrals/referral-verdict.test.ts
)

scratch=$(mktemp -d)
trap 'rm -rf -- "$scratch"' EXIT

if [[ -n ${TLA2TOOLS:-} ]]; then
  jar=$(realpath -- "$TLA2TOOLS")
else
  jar="$scratch/tla2tools.jar"
  curl -fsSL --retry 2 -o "$jar" \
    https://github.com/tlaplus/tlaplus/releases/download/v1.7.4/tla2tools.jar
  (
    cd -- "$scratch"
    printf '%s  %s\n' \
      936a262061c914694dfd669a543be24573c45d5aa0ff20a8b96b23d01e050e88 tla2tools.jar |
      sha256sum --check
  )
fi

cp "$model_dir"/CustomerAccountLifecycle.{tla,cfg} "$scratch/"
cp "$model_dir"/ProvisionedProfileDeletion.{tla,cfg} "$scratch/"
cp "$model_dir"/ProvisionedProfileReactivation.cfg "$scratch/"
cp "$model_dir"/ProvisionedProfileMissingEvidence.cfg "$scratch/"
cd -- "$scratch"

run_tlc() {
  "${JAVA:-java}" -XX:+UseParallelGC -cp "$jar" tlc2.TLC -workers 1 \
    -config "$1" -metadir "states-${1%.cfg}" "${2:-CustomerAccountLifecycle.tla}"
}

for config in ProvisionedProfileDeletion.cfg ProvisionedProfileReactivation.cfg ProvisionedProfileMissingEvidence.cfg; do
  if ! run_tlc "$config" ProvisionedProfileDeletion.tla > "$config.log" 2>&1 ||
    ! grep -Fq 'Model checking completed. No error has been found.' "$config.log"; then
    cat "$config.log"
    printf 'Provisioned-profile lifecycle model failed for %s\n' "$config" >&2
    exit 1
  fi
  printf '\nProvisioned-profile lifecycle holds for %s.\n' "$config"
  grep 'distinct states found' "$config.log"
done

expect_provisioning_fault() {
  local fault=$1 rule=$2 initial_h=${3:-active} expected="Error: Invariant $2 is violated."
  {
    printf 'SPECIFICATION Spec\nCONSTANTS\n  Fault = "%s"\n  InitialH = "%s"\n' "$fault" "$initial_h"
    printf 'INVARIANT %s\nCHECK_DEADLOCK FALSE\n' "$rule"
  } > "fault-$fault.cfg"
  if run_tlc "fault-$fault.cfg" ProvisionedProfileDeletion.tla > "fault-$fault.log" 2>&1 ||
    ! grep -Fxq "$expected" "fault-$fault.log"; then
    cat "fault-$fault.log"
    printf 'Expected %s to violate %s\n' "$fault" "$rule" >&2
    exit 1
  fi
  printf '\n%s (%s)\n' "$expected" "$fault"
  grep '^State [0-9]' "fault-$fault.log"
}

expect_provisioning_fault trustStaleObservation NoActivationAfterDeletion expired
expect_provisioning_fault omitVersionAdvance NoActivationAfterDeletion expired
expect_provisioning_fault supersedeUnconfirmed SupersededStaysExpired expired
expect_provisioning_fault doubleReserve ReservationExclusive
expect_provisioning_fault claimWithoutReservation LinkedReadHasLiveReservation
expect_provisioning_fault pendingClaimsVisible LinkedReadHasLiveReservation
expect_provisioning_fault deleteWhileUncertain NoUnresolvedDeletion
expect_provisioning_fault tombstoneBeforeExpire DeletedKnownProfileExpired
expect_provisioning_fault expireByEmail HistoricalUnlinkedUntouched
expect_provisioning_fault retryDropsKnownTarget KnownReactivationRetainsTarget expired
expect_provisioning_fault emptySearchResolvesActiveWrite AbsentWriteHasNoActiveTarget

# Deliberate faults must break their named rule, and every rule must hold on
# the faithful model.
findings=()
is_finding() {
  local finding
  for finding in "${findings[@]}"; do
    [[ $finding == "$1" ]] && return 0
  done
  return 1
}

checks=(
  recheckIgnoresMarker:NoLinkWhileDeletionRequested:INVARIANT
  tombstoneKeepsLink:TombstoneHoldsNoCustomer:INVARIANT
  hookFailureIgnored:DeletedIdentityLeavesTombstone:INVARIANT
  skipExpire:DeletedLinkedProfileExpired:INVARIANT
  skipExpire:DeletedProvisionedProfileExpired:INVARIANT
  unlockedResolve:AutoLinkedOnlyForOwnClaim:INVARIANT
  unavailableReadAsApplied:AppliedSignupCodeIsAttributed:INVARIANT
  alreadyAcceptedRejected:RefusedSignupCodeIsNotAttributed:INVARIANT
  unboundedGraphWait:deadlock:DEADLOCK
)

{
  printf 'SPECIFICATION Spec\nCONSTANT Fault = "none"\nCHECK_DEADLOCK TRUE\n'
  for check in "${checks[@]}"; do
    IFS=: read -r _ rule kind <<< "$check"
    if [[ $kind != DEADLOCK ]] && ! is_finding "$rule"; then
      printf '%s %s\n' "$kind" "$rule"
    fi
  done
} > holding.cfg
if ! run_tlc holding.cfg > holding.log 2>&1 ||
  ! grep -Fq 'Model checking completed. No error has been found.' holding.log; then
  cat holding.log
  printf 'A rule outside the recorded findings breaks the faithful model\n' >&2
  exit 1
fi
printf '\nRules outside the findings hold on the faithful model.\n'
grep 'distinct states found' holding.log

expect_break() {
  local name=$1 fault=$2 rule=$3 kind=$4 expected
  {
    printf 'SPECIFICATION Spec\nCONSTANT Fault = "%s"\n' "$fault"
    case $kind in
      DEADLOCK)
        printf 'CHECK_DEADLOCK TRUE\n'
        expected='Error: Deadlock reached.'
        ;;
      *)
        printf 'INVARIANT %s\nCHECK_DEADLOCK FALSE\n' "$rule"
        expected="Error: Invariant $rule is violated."
        ;;
    esac
  } > "$name.cfg"
  if run_tlc "$name.cfg" > "$name.log" 2>&1 || ! grep -Fxq "$expected" "$name.log"; then
    cat "$name.log"
    return 1
  fi
  printf '\n%s (%s)\n' "$expected" "$fault"
  grep '^State [0-9]' "$name.log"
}

for check in "${checks[@]}"; do
  IFS=: read -r fault rule kind <<< "$check"
  if is_finding "$rule"; then
    if ! expect_break "finding-$rule" none "$rule" "$kind"; then
      printf 'Finding %s no longer reproduces: remove it from findings\n' "$rule" >&2
      exit 1
    fi
  elif ! expect_break "$fault" "$fault" "$rule" "$kind"; then
    printf 'Expected %s to violate %s\n' "$fault" "$rule" >&2
    exit 1
  fi
done

if ((${#findings[@]} == 0)); then
  run_tlc CustomerAccountLifecycle.cfg
  exit 0
fi
if run_tlc CustomerAccountLifecycle.cfg > faithful.log 2>&1; then
  printf 'The faithful model passes, but findings are recorded\n' >&2
  exit 1
fi
printf '\nOpen findings on the faithful model: %s\n' "${findings[*]}" >&2
exit 1

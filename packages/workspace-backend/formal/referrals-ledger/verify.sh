#!/usr/bin/env bash
set -euo pipefail

model_dir=$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)
repo_root=$(cd -- "$model_dir/../../../.." && pwd)
(
  cd -- "$repo_root/apps/deskohub-workspace"
  bun run test \
    ./features/referrals/attribution.test.ts \
    ./features/referrals/referral-verdict.test.ts \
    ./features/referrals/referral-invitation-ledger.test.ts \
    ./features/referrals/eligibility.test.ts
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

cp "$model_dir"/ReferralsLedger.{tla,cfg} "$scratch/"
cd -- "$scratch"

run_tlc() {
  "${JAVA:-java}" -XX:+UseParallelGC -cp "$jar" tlc2.TLC -workers 1 \
    -config "$1" -metadir "states-${1%.cfg}" ReferralsLedger.tla
}

# Rules the code at the sync commit breaks. Each must still break the
# faithful model, and every other rule must hold on it.
findings=(NoInvitationAdmittedAcrossCycle)
is_finding() {
  local finding
  for finding in "${findings[@]}"; do
    [[ $finding == "$1" ]] && return 0
  done
  return 1
}

checks=(
  acceptanceIgnoresGraphRules:NoSelfReferral:INVARIANT
  paidSkipsGraphLock:NoReferralCycle:INVARIANT
  claimAttributionUpserts:ReferrerNeverChanges:INVARIANT
  admitWithoutLockOrIndex:OneActiveClaimPerInvitee:INVARIANT
  recoverySkipsFirstBookingLock:InvitationOnlyOnFirstPaidBooking:INVARIANT
  admitSkipsPendingCheck:OneAdmittedFirstBookingPerInvitee:INVARIANT
  acceptanceSkipsFirstBookingLock:NoReferralAfterPaidBooking:INVARIANT
  admitSkipsCycleCheck:NoInvitationAdmittedAcrossCycle:INVARIANT
  graphWaitWithoutBound:deadlock:DEADLOCK
)

# The tracked config, which /statechart reads, must name every checked rule.
tracked=$(awk '/^(INVARIANT|PROPERTY)S?$/ { list = 1; next }
  /^[A-Z]/ { list = 0 }
  /^(INVARIANT|PROPERTY) / { print $2 }
  list { print $1 }' ReferralsLedger.cfg | sort)
checked=$(for check in "${checks[@]}"; do
  IFS=: read -r _ rule kind <<< "$check"
  [[ $kind == DEADLOCK ]] || printf '%s\n' "$rule"
done | sort)
if [[ $tracked != "$checked" ]] || ! grep -Fxq 'CHECK_DEADLOCK TRUE' ReferralsLedger.cfg; then
  printf 'ReferralsLedger.cfg must check exactly the rules in checks, and deadlock\n' >&2
  exit 1
fi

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
      PROPERTY)
        printf 'PROPERTY %s\nCHECK_DEADLOCK FALSE\n' "$rule"
        expected='Error: Temporal properties were violated.'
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

# With no findings, holding.cfg checked the same rules as the tracked config.
if ((${#findings[@]} == 0)); then
  printf '\nModel checking completed. No error has been found.\n'
  exit 0
fi
if run_tlc ReferralsLedger.cfg > faithful.log 2>&1; then
  printf 'The faithful model passes, but findings are recorded\n' >&2
  exit 1
fi
printf '\nOpen findings on the faithful model: %s\n' "${findings[*]}" >&2
exit 1

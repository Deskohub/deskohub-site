#!/usr/bin/env bash
set -euo pipefail

model_dir=$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)
repo_root=$(cd -- "$model_dir/../../../.." && pwd)
(
  cd -- "$repo_root/apps/deskohub-workspace"
  bun run test \
    ./features/checkout/backend/fio/fio-movements.service.test.ts \
    ./features/checkout/backend/fio/fio-account-poller.service.postgres.test.ts \
    ./features/checkout/backend/payment/fio-payment-settlement.service.postgres.test.ts \
    ./features/checkout/backend/payment/late-payment-recovery-queue.service.test.ts \
    ./features/checkout/backend/fulfillment/paid-fulfillment-queue.service.test.ts \
    ./features/administration/fio-refund-action.test.ts \
    ./features/administration/reservation-administration.service.postgres.test.ts \
    ./features/passes/backend/entry-pack-purchase.postgres.test.ts \
    ./features/passes/backend/pass-money-outcomes.postgres.test.ts \
    ./features/passes/backend/entry-pack-status.postgres.test.ts
)
if [[ -z ${WORKSPACE_TEST_DATABASE_URL:-} ]]; then
  printf '\nWORKSPACE_TEST_DATABASE_URL is unset: the Postgres suites were skipped.\n' >&2
fi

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

cp "$model_dir"/PassAndQrSettlement.{tla,cfg} "$scratch/"
cd -- "$scratch"

run_tlc() {
  "${JAVA:-java}" -XX:+UseParallelGC -cp "$jar" tlc2.TLC -workers 1 \
    -config "$1" -metadir "states-${1%.cfg}" PassAndQrSettlement.tla
}

# Rules the code at the sync commit breaks. Each must still break the
# faithful model, and every other rule must hold on it.
findings=()
is_finding() {
  local finding
  for finding in "${findings[@]}"; do
    [[ $finding == "$1" ]] && return 0
  done
  return 1
}

checks=(
  keepEverySettledCredit:QrOneCreditKept:INVARIANT
  claimWithoutUniqueKey:QrCreditDecidedOnce:INVARIANT
  secondCreditLeftUnsettled:QrExactCreditHasExit:INVARIANT
  hideMismatchedCredit:QrCreditHasExit:INVARIANT
  leaveReviewOnCancel:QrReviewedCreditReturnable:INVARIANT
  dropFulfilmentRetries:QrKeptCreditFulfilled:PROPERTY
  ackFailedPoll:QrLateCreditResolves:PROPERTY
  skipSupersededRefund:PackOnePaymentKept:INVARIANT
  recoverWithoutPaidCheck:PackActivePassKept:INVARIANT
  markPaidRepeatsSettlement:PackActivatedOnce:INVARIANT
  emailWithoutIdempotencyKey:PackConfirmedOnce:INVARIANT
  sweepSkipsAwaitingDelivery:PackPaidDelivered:PROPERTY
  acceptMarkPaidRefusal:PackCaptureResolves:PROPERTY
  sweepSkipsEndedPayment:PackCaptureResolves:PROPERTY
  deadlock:deadlock:DEADLOCK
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

if ((${#findings[@]} == 0)); then
  run_tlc PassAndQrSettlement.cfg
  exit 0
fi
if run_tlc PassAndQrSettlement.cfg > faithful.log 2>&1; then
  printf 'The faithful model passes, but findings are recorded\n' >&2
  exit 1
fi
printf '\nOpen findings on the faithful model: %s\n' "${findings[*]}" >&2
exit 1

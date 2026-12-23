#!/usr/bin/env bash
set -euo pipefail

model_dir=$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)
repo_root=$(cd -- "$model_dir/../../../.." && pwd)
(
  cd -- "$repo_root/apps/deskohub-workspace"
  bun run test ./scripts/production-release-workflow.test.ts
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

cp "$model_dir"/ProductionDeployRollback.{tla,cfg} "$scratch/"
cd -- "$scratch"

run_tlc() {
  "${JAVA:-java}" -XX:+UseParallelGC -cp "$jar" tlc2.TLC -workers 1 \
    -config "$1" -metadir "states-${1%.cfg}" ProductionDeployRollback.tla
}

run_tlc ProductionDeployRollback.cfg
for check in \
  earlyTraffic:NoPreMigrationLiveTraffic \
  silentFailure:NoSilentBrokenOrSplitTerminalState \
  skipSmoke:NoPromotedUntestedRelease \
  wrongBaseline:RollbackTargetsRecordedBaseline \
  planLocks:LockedExactlyWhileInDoubt \
  forgetDoubt:LockedExactlyWhileInDoubt \
  unprovenNotStarted:NextReleaseStartsFromTruth \
  settleAsGood:FailedReleaseNeverBecomesBaseline \
  settleAsGood:OnlyCheckedReleaseIsGood \
  confirmUnchecked:OnlyCheckedReleaseIsGood \
  rollBackChecked:CheckedReleaseStaysLive \
  vercelFirst:VercelFollowsCloudRun \
  withdrawRollback:FailedReleaseNeverBecomesBaseline \
  unmarkedRollback:FailedReleaseNeverBecomesBaseline \
  refuseInDoubt:RollbackRefusedOnlyWhileHeld \
  stealHeld:RollbackRefusedOnlyWhileHeld \
  deadlock:deadlock; do
  fault=${check%%:*}
  rule=${check#*:}
  {
    printf 'INIT Init\nNEXT Next\nCONSTANT Fault = "%s"\n' "$fault"
    if [[ $rule == deadlock ]]; then
      printf 'CHECK_DEADLOCK TRUE\n'
      expected='Error: Deadlock reached.'
    else
      printf 'INVARIANT %s\nCHECK_DEADLOCK FALSE\n' "$rule"
      expected="Error: Invariant $rule is violated."
    fi
  } > "$fault.cfg"

  if run_tlc "$fault.cfg" > "$fault.log" 2>&1 || ! grep -Fxq "$expected" "$fault.log"; then
    cat "$fault.log"
    printf 'Expected %s to violate %s\n' "$fault" "$rule" >&2
    exit 1
  fi
  printf '\n%s\n' "$expected"
  grep '^State [0-9]' "$fault.log"
done

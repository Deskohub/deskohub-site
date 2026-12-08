#!/usr/bin/env bash
# Generated-input property tests over the real pricing, discount stacking and
# referral math. See .agents/skills/verify-pricing-and-discount-math/SKILL.md.
#
#   verify.sh           property tests plus the covered unit tests
#   verify.sh --faults  also break the real code once per fault and require
#                       the property it targets to catch each break
set -euo pipefail

repo_root=$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")/../../../.." && pwd)
workspace="$repo_root/apps/deskohub-workspace"
property_test=./features/discounts/pricing-and-discount-math.property.test.ts

case ${1:-} in
  "")
    cd -- "$workspace"
    exec bun run test \
      "$property_test" \
      ./features/discounts/calculator.test.ts \
      ./features/discounts/promotion-claim-benefits.test.ts \
      ./features/referrals/referrer-discount.test.ts \
      ./features/referrals/referral-benefits.test.ts
    ;;
  --faults) ;;
  *)
    echo "Usage: verify.sh [--faults]" >&2
    exit 2
    ;;
esac

domain=packages/workspace-domain/src/features
backend=packages/workspace-backend/src/features
covered=(
  "$domain/referrals/referrer-discount.ts"
  "$domain/discounts/discount-arithmetic.ts"
  "$backend/discounts/calculator.ts"
  "$backend/discounts/promotion-claim-benefits.ts"
  "$backend/referrals/referral-pricing.ts"
  "$backend/referrals/referral-benefit-recognition.ts"
)

cd -- "$repo_root"
if ! git diff --quiet HEAD -- "${covered[@]}"; then
  echo "Commit or set aside changes to the covered files before --faults." >&2
  exit 2
fi

backup=$(mktemp -d)
for file in "${covered[@]}"; do
  cp -- "$file" "$backup/${file//\//__}"
done
restore() {
  [[ -d $backup ]] || return 0
  local file
  for file in "${covered[@]}"; do
    cp -- "$backup/${file//\//__}" "$file"
  done
  rm -rf -- "$backup"
}
trap restore EXIT
trap 'exit 130' INT
trap 'exit 143' TERM
trap 'exit 129' HUP

run_properties() {
  (cd -- "$workspace" && bun run test "$property_test" "$@")
}

replace_once() {
  # The script is JavaScript; its ${...} are template literals, not shell.
  # shellcheck disable=SC2016
  bun -e '
    const [file, from, to] = process.argv.slice(1);
    const text = await Bun.file(file).text();
    const count = text.split(from).length - 1;
    if (count !== 1) {
      console.error(`Expected one match in ${file}, found ${count}: ${from}`);
      process.exit(2);
    }
    await Bun.write(file, text.replace(from, () => to));
  ' "$@"
}

missed=()
# Replaces one exact text in a covered file and runs the property whose test
# name contains the pattern. The fault counts as caught only when that test
# fails with a counterexample. The file is restored afterwards.
check_fault() {
  local name=$1 pattern=$2 file=$3 output
  replace_once "$file" "$4" "$5"
  if output=$(run_properties -t "$pattern" 2>&1); then
    missed+=("$name")
    echo "MISSED: $name (the property passed)"
  elif counterexample=$(grep -m 1 -oE 'Counterexample [0-9]+ .*' <<<"$output"); then
    echo "caught: $name"
    echo "  $counterexample"
  else
    missed+=("$name")
    echo "MISSED: $name (failed without a counterexample)"
    tail -n 20 <<<"$output"
  fi
  cp -- "$backup/${file//\//__}" "$file"
}

echo "Baseline: the properties must pass before any fault."
run_properties

check_fault "referrer forgets invitees past 19" "never shrinks" \
  "$domain/referrals/referrer-discount.ts" \
  'const count = BigInt(eligibleInviteeCount);' \
  'const count = BigInt(eligibleInviteeCount % 20);'
check_fault "referrer rounds down" "rounded half up once" \
  "$domain/referrals/referrer-discount.ts" \
  '(2n * exactMinorUnits + denominator) / (2n * denominator)' \
  'exactMinorUnits / denominator'
check_fault "percentage keeps trailing zeros" "canonical decimal" \
  "$domain/referrals/referrer-discount.ts" \
  '.replace(/0+$/, "")' '.replace(/^$/, "")'
check_fault "basis points round down" "rounds the share half up" \
  "$domain/discounts/discount-arithmetic.ts" '+ BigInt(5000)' '+ BigInt(0)'
check_fault "consistency allows an overdraw" "tampered application" \
  "$domain/discounts/discount-arithmetic.ts" \
  'subtotalBefore.value >= amount.value &&' 'true &&'
check_fault "fixed discount exceeds the subtotal" "conserves money" \
  "$backend/discounts/calculator.ts" \
  'Math.min(input.remaining.value, fixedAdjustment.amount.value)' \
  'fixedAdjustment.amount.value'
check_fault "fixed discount exceeds the subtotal, alone" "fixed amounts alone" \
  "$backend/discounts/calculator.ts" \
  'Math.min(input.remaining.value, fixedAdjustment.amount.value)' \
  'fixedAdjustment.amount.value'
check_fault "fixed discount exceeds the subtotal, inserted" \
  "inserting a discount" "$backend/discounts/calculator.ts" \
  'Math.min(input.remaining.value, fixedAdjustment.amount.value)' \
  'fixedAdjustment.amount.value'
check_fault "basis points round down, stacked" "percentages alone" \
  "$domain/discounts/discount-arithmetic.ts" '+ BigInt(5000)' '+ BigInt(0)'
check_fault "foreign currency applies" "in order" \
  "$backend/discounts/calculator.ts" \
  'fixedAdjustment.amount.currency !== input.remaining.currency' 'false'
check_fault "zero application kept" "conserves money" \
  "$backend/discounts/calculator.ts" \
  'input.appliedValue === 0' 'input.appliedValue < 0'
check_fault "appended phase prices the original subtotal" "pricing in phases" \
  "$backend/discounts/calculator.ts" \
  'discountableSubtotal: input.baseQuote.discountedSubtotal,' \
  'discountableSubtotal: input.baseQuote.discountableSubtotal,'
check_fault "invalid subtotal accepted" "refuses a subtotal" \
  "$backend/discounts/calculator.ts" \
  'Schema.decodeEffect(nonNegativeMoneyCodec)(input.discountableSubtotal)' \
  'Effect.succeed(input.discountableSubtotal)'
check_fault "referrer priced before the invitation" "exact remainder" \
  "$backend/referrals/referral-pricing.ts" \
  'input.referrer(invited.quote.discountedSubtotal)' \
  'input.referrer(input.baseQuote.discountedSubtotal)'
check_fault "invitation recognized on the wrong subtotal" "committed snapshot" \
  "$backend/referrals/referral-benefit-recognition.ts" \
  'application.subtotalBefore.value,' 'application.subtotalAfter.value,'
check_fault "voucher shows a stale credit" "quoted voucher" \
  "$backend/discounts/promotion-claim-benefits.ts" \
  '!moneyEquals(adjustment.amount, input.availableAmount) ||' 'false ||'
check_fault "quoted voucher refused" "quoted voucher" \
  "$backend/discounts/promotion-claim-benefits.ts" \
  'adjustment.kind !== "fixed" ||' 'adjustment.kind !== "percentage" ||'

if ((${#missed[@]} > 0)); then
  printf 'Faults the properties missed: %s\n' "${missed[*]}" >&2
  exit 1
fi
echo "Every deliberate fault was caught."

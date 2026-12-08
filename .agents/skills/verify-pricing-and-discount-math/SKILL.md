---
name: verify-pricing-and-discount-math
description: Workspace discount stacking, calculateDiscounts, appendDiscountCalculation, applyBasisPoints, half-up rounding, minor units, referrer discount 1 − 0.95ⁿ BigInt, calculateReferrerDiscountAmount, formatReferrerDiscountPercentage, priceReferralBenefits, invitation 15%, recognizeCommittedReferralBenefit, matchesReferrerFormula, voucher credit, voucherCreditChanged, property-based tests, generated inputs.
---

# Verify pricing, discount stacking and referral math

From the repository root, run:

```sh
packages/workspace-backend/formal/pricing-and-discount-math/verify.sh
```

Install the repository dependencies first. A fresh worktree also needs the generated i18n messages (`bun run i18n:compile` in `packages/i18n`) and the Igloohome client (`bun run generate` in `packages/igloohome`), or the tests fail to import them. The runner runs the property tests in `apps/deskohub-workspace/features/discounts/pricing-and-discount-math.property.test.ts` and the covered unit tests through the Workspace `test` script. It takes about 2 seconds. CI runs the property file in the Workspace test shards like any other test.

`verify.sh --faults` also proves the properties can fail. It breaks the real code once per deliberate fault, runs the property tests, prints the first counterexample, and restores the file. It refuses to start while a covered file has uncommitted changes, and it fails with `Expected one match` when a fault's code no longer exists. It takes about 10 seconds.

No verifier runs on this TypeScript, so the check runs the real functions on generated inputs. It doesn't use a hand model. Each property runs its edge cases first, then seeded random inputs from a fixed seed, so every run sees the same inputs. A failure names the property's test, then `Counterexample <index> (seed <seed>): <input>` with the generated input as JSON, then the failed expectation.

## Coverage

Code sync commit `b59e05d97d479313d28aba7d9c4e9061ab567f20`.

- `packages/workspace-domain/src/features/referrals/referrer-discount.ts`: `calculateReferrerDiscountAmount` and `formatReferrerDiscountPercentage`, the exact referrer fraction 1 − 9500ⁿ/10000ⁿ in `BigInt`.
- `packages/workspace-domain/src/features/discounts/discount-arithmetic.ts`: `applyBasisPoints` and `isApplicationArithmeticConsistent`.
- `packages/workspace-backend/src/features/discounts/calculator.ts`: `calculateDiscounts` and `appendDiscountCalculation`, the sequential fold every pricing phase in `discount.service.ts` and `advertisement-pricing.ts` goes through.
- `packages/workspace-backend/src/features/referrals/referral-pricing.ts` `priceReferralBenefits`, `referral-candidates.ts` `makeReferralInvitationCandidate` and `makeReferralReferrerCandidate` (through the `referral-benefits.ts` wrappers), and `referral-benefit-recognition.ts` `recognizeCommittedReferralBenefit` and `matchesReferrerFormula`.
- `packages/workspace-backend/src/features/discounts/promotion-claim-benefits.ts`: `voucherCreditChanged`.
- The runner also runs `calculator.test.ts`, `promotion-claim-benefits.test.ts`, `referrer-discount.test.ts` and `referral-benefits.test.ts` under `apps/deskohub-workspace/features/`.

The policy behind the properties is in `apps/deskohub-workspace/docs/referrals.md` (Pricing, Checkout) and `apps/deskohub-workspace/docs/discount-codes.md` (vouchers).

## Properties and deliberate faults

Amounts are minor units. Each row is one `test` in the property file. The fault is the one `verify.sh --faults` applies to show the property can fail.

| Property | Promise | Deliberate fault |
| --- | --- | --- |
| Referrer formula | The referrer discount for `n` eligible invitees is the exact 1 − 19ⁿ/20ⁿ share of the remaining subtotal, rounded half up once, in the subtotal's currency and exponent, between 0 and the subtotal, and 0 for no invitees. | Rounding down instead of half up. The manual scratch check below rounds each 5% step on its own. |
| Referrer monotonicity | More invitees or a larger subtotal never gives a smaller referrer discount. | Covered by the formula faults. |
| Account percentage | The account shows exactly 100 · (1 − 19ⁿ/20ⁿ) as a decimal with no trailing zeros. | Keeping trailing zeros. |
| Basis-point share | A percentage share is the value times basis points over 10,000, rounded half up, within the value, and the whole value at 10,000. | Rounding down. |
| Stacking conservation | Total discount plus discounted subtotal equals the discountable subtotal. Each application starts from the previous one's subtotal, takes more than 0 and no more than it, and the last ends at the discounted subtotal. | A fixed discount not capped at the subtotal. Keeping an application that takes 0. |
| Stacking order | Discounts apply in candidate order on what the earlier ones left: a percentage takes `applyBasisPoints` of it, a fixed amount takes the smaller of itself and it, a fixed amount in another currency or exponent takes nothing, and nothing applies at 0. | Applying a fixed amount in another currency. |
| Phase composition | Pricing a prefix with `calculateDiscounts` and appending the rest with `appendDiscountCalculation` gives the same quote and applications as pricing all candidates at once, so the base, code, referral and voucher phases add up to one sequential price. | The appended phase prices the original subtotal instead of the remainder. |
| No price rise | Adding a discount never raises the discounted subtotal. | Covered by the stacking faults. |
| Invalid subtotal | A negative, fractional, NaN or infinite subtotal fails with `invalid_discountable_subtotal`. | Not faulted. |
| Referral pricing | After any base quote, the invitation takes 15% of the base's discounted subtotal first, and the referrer then takes its formula on exactly what the invitation left. A benefit that takes 0 adds no application. | The referrer priced on the base subtotal, before the invitation. |
| Snapshot recognition | Every priced referral application is recognized from its own committed snapshot: the invitation matches the program rate, the referrer carries its invitee count and `matchesReferrerFormula` accepts it, and rejects a neighbouring count whose amount differs. | Recognizing the invitation rate on the subtotal after it. |
| Voucher admission | A voucher priced after other discounts takes no more than its credit, claim admission accepts it while the credit is unchanged, and refuses it once the available credit differs. | Admission expecting a percentage adjustment. |

## Input bounds

- Subtotals and fixed amounts range from 0 (fixed amounts from 1) to `Number.MAX_SAFE_INTEGER`, weighted toward edges (0, 1, 2, 9, 10, 19, 20, 99, 100, 9,999 to 10,001, 1,850,000, the safe-integer maximum) and small prices.
- Basis points range from 1 to 10,000, weighted toward 1, 500, 1,500, 4,999 to 5,001 and 10,000.
- Eligible invitee counts range from 0 to 400, mostly 0 to 60.
- Units are CZK and EUR at exponent 2, JPY at exponent 0 and BHD at exponent 3, plus fixed discounts in another currency at the same exponent or the same currency at another exponent.
- A stack has up to 8 candidates (10 for phase composition), half percentages, and the rest fixed or mismatched fixed amounts.
- Between 200 and 5,000 inputs per property.

## Assumptions and limits

The calculator trusts its candidates. The generators keep them inside the decoded contract (`discountBasisPointsSchema` 1 to 10,000, `positiveMoneyCodec` fixed amounts, safe integers). A negative or fractional adjustment from a provider that skipped decoding is outside the check. Invitee counts are whole numbers from 0. Locale labels, discount IDs, provenance privacy and product canonicalization are left to the unit tests.

Left out: how `discount.service.ts` picks candidates and orders phases, and its voucher removal and reapplication after referral pricing (`removeVoucherApplications`). Also left out are Calendar sale eligibility, promotion code ranges and claim persistence (`promotion-claims.ts`), Dotypos percentage decoding (`dotypos-discount-percentage.ts`), and the signed quote and `pricing_changed` affirmation. A pass covers the listed functions on the generated inputs, not every input.

## Findings at the sync commit

None. Every property holds at the sync commit, and every deliberate fault is caught.

## Scratch check

Temporarily changing `calculateReferrerDiscountAmount` to take each 5% step on the remaining amount and round it separately, the per-step rounding `referrals.md` rules out, made `verify.sh` fail. The referrer formula property gave `Counterexample 2: {"count":3,"value":100}`: the exact share is 14.2625, so the program takes 14, but per-step rounding takes 15. `referrer-discount.test.ts` failed on the same case. Restoring the file brought the runner back to passing.

## Reading a failure

Rerun the failing input from the counterexample against the code. If the code really breaks the promise, it is a finding. Keep the property, report the input as steps in the code's words, and record it under the findings above. Don't change product code unless the user asks. A finding must not stay red in CI: give the property `test.failing` with a comment naming the finding, and remove it when the fix lands.

It is a modeling error when the input leaves the decoded contract, or an intended rule changed and the property still states the old one. Fix the generator or the property, never by loosening it until the input passes.

## Keeping the check synchronized

When a covered function changes, run `verify.sh` and `verify.sh --faults`. If a fault no longer applies, write a new fault for the changed code that breaks the same promise, and confirm the properties catch it. For an intended pricing change, update the property, the business specification and this skill together. Advance the sync commit only after confirming the properties describe the code at the new commit. Use /maintain-formal-verification-skill to bring the check back in line after changes that skipped it.

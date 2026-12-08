import { describe, expect, test } from "bun:test";
import { appendDiscountCalculation } from "@deskohub/workspace-backend/features/discounts/calculator";
import {
  applyBasisPoints,
  isApplicationArithmeticConsistent,
} from "@deskohub/workspace-domain/features/discounts/discount-arithmetic";
import { referralInvitationDiscountBasisPoints } from "@deskohub/workspace-domain/features/referrals/program";
import { Effect, References, Schema } from "effect";
import type { WorkspaceProductIdentity } from "@/features/checkout/product-identity";
import {
  makeReferralInvitationCandidate,
  makeReferralReferrerCandidate,
  matchesReferrerFormula,
  priceReferralBenefits,
  recognizeCommittedReferralBenefit,
} from "@/features/referrals/referral-benefits";
import {
  calculateReferrerDiscountAmount,
  formatReferrerDiscountPercentage,
} from "@/features/referrals/referrer-discount";
import { dotyposCustomerIdSchema } from "@/features/reservation/dotypos-customer";
import type { Money } from "@/shared/money/money";
import { calculateDiscounts } from "./calculator";
import {
  type AppliedDiscount,
  type DiscountQuote,
  discountIdSchema,
} from "./contracts";
import {
  promotionCodeIdSchema,
  voucherIdSchema,
} from "./persistence-contracts";
import { voucherCreditChanged } from "./promotion-claim-benefits";
import type { DiscountCandidate } from "./provider";

// Generated-input properties over the real pricing code. Each property runs
// its edge cases first, then seeded random inputs, so a failure names a small,
// reproducible counterexample. `verify-pricing-and-discount-math` explains the
// properties, their bounds and how to read a failure.

const seed = 0x5eed_2026;

type Random = {
  readonly next: () => number;
  readonly int: (min: number, max: number) => number;
  readonly pick: <T>(values: readonly T[]) => T;
};

// mulberry32: a small deterministic generator with a 32-bit state.
const createRandom = (initialSeed: number): Random => {
  let state = initialSeed >>> 0;
  const next = () => {
    state = (state + 0x6d_2b_79_f5) >>> 0;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4_294_967_296;
  };
  const int = (min: number, max: number) => {
    const span = max - min + 1;
    if (span <= 4_294_967_296) return min + Math.floor(next() * span);
    const wide = Math.floor(next() * 2 ** 21) * 4_294_967_296;
    return min + ((wide + Math.floor(next() * 4_294_967_296)) % span);
  };
  const pick = <T>(values: readonly T[]): T => {
    const value = values[int(0, values.length - 1)];
    if (value === undefined) throw new Error("Cannot pick from no values");
    return value;
  };
  return { next, int, pick };
};

/** Checks the property on every edge case, then on `runs` generated inputs. */
const checkProperty = <T>(input: {
  readonly runs: number;
  readonly edgeCases?: readonly T[];
  readonly generate: (random: Random) => T;
  readonly property: (value: T) => void;
}) => {
  const random = createRandom(seed);
  const cases = [
    ...(input.edgeCases ?? []),
    ...Array.from({ length: input.runs }, () => input.generate(random)),
  ];
  for (const [index, value] of cases.entries()) {
    try {
      input.property(value);
    } catch (error) {
      throw new Error(
        `Counterexample ${index} (seed ${seed}): ${JSON.stringify(value)}\n${
          error instanceof Error ? error.message : String(error)
        }`,
        { cause: error }
      );
    }
  }
};

const maxMinorUnits = Number.MAX_SAFE_INTEGER;
const edgeMinorUnits = [
  0,
  1,
  2,
  3,
  9,
  10,
  19,
  20,
  21,
  99,
  100,
  101,
  9999,
  10_000,
  10_001,
  199_999,
  1_850_000,
  maxMinorUnits - 1,
  maxMinorUnits,
];

/** Minor units weighted toward boundaries, small prices and huge prices. */
const minorUnits = (random: Random) => {
  const roll = random.next();
  if (roll < 0.3) return random.pick(edgeMinorUnits);
  if (roll < 0.6) return random.int(0, 1000);
  if (roll < 0.85) return random.int(0, 10_000_000);
  return random.int(0, maxMinorUnits);
};

const basisPoints = (random: Random) =>
  random.next() < 0.3
    ? random.pick([1, 2, 500, 1500, 4999, 5000, 5001, 9999, 10_000])
    : random.int(1, 10_000);

const inviteeCount = (random: Random) => {
  const roll = random.next();
  if (roll < 0.3) return random.pick([0, 1, 2, 3, 13, 20, 100]);
  if (roll < 0.9) return random.int(0, 60);
  return random.int(0, 400);
};

const moneyUnits = [
  { currency: "CZK", exponent: 2 },
  { currency: "EUR", exponent: 2 },
  { currency: "JPY", exponent: 0 },
  { currency: "BHD", exponent: 3 },
] as const;

type MoneyUnit = (typeof moneyUnits)[number];

const moneyIn = (unit: MoneyUnit, value: number): Money => ({
  value,
  currency: unit.currency,
  exponent: unit.exponent,
});

/** Whether `amount` is `numerator / denominator` rounded half up. */
const isRoundedHalfUp = (
  amount: bigint,
  numerator: bigint,
  denominator: bigint
) =>
  2n * amount * denominator - denominator <= 2n * numerator &&
  2n * numerator < 2n * amount * denominator + denominator;

const quiet = <A, E>(effect: Effect.Effect<A, E>) =>
  Effect.runSync(
    effect.pipe(Effect.provideService(References.MinimumLogLevel, "None"))
  );

const product = {
  kind: "cowork",
  tier: "basic",
} satisfies WorkspaceProductIdentity;

const discountId = Schema.decodeUnknownSync(discountIdSchema);

// A discount as the generator describes it, so counterexamples stay readable.
type DiscountSpec =
  | { readonly kind: "percentage"; readonly basisPoints: number }
  | { readonly kind: "fixed"; readonly value: number }
  | {
      readonly kind: "foreign-fixed";
      readonly value: number;
      readonly currency: string;
      readonly exponent: number;
    };

const discountSpec = (random: Random, unit: MoneyUnit): DiscountSpec => {
  const roll = random.next();
  if (roll < 0.5)
    return { kind: "percentage", basisPoints: basisPoints(random) };
  if (roll < 0.9)
    return { kind: "fixed", value: Math.max(1, minorUnits(random)) };
  // Another currency at the same exponent, or the same currency at another
  // exponent, so each mismatch check is exercised on its own.
  const value = Math.max(1, minorUnits(random));
  return random.next() < 0.5
    ? {
        kind: "foreign-fixed",
        value,
        currency: random.pick(
          moneyUnits.filter((item) => item.currency !== unit.currency)
        ).currency,
        exponent: unit.exponent,
      }
    : {
        kind: "foreign-fixed",
        value,
        currency: unit.currency,
        exponent: unit.exponent + random.int(1, 2),
      };
};

const toCandidate = (
  spec: DiscountSpec,
  index: number,
  unit: MoneyUnit
): DiscountCandidate => ({
  discount: {
    id: discountId(`generated-${index}`),
    label: `generated ${index}`,
    adjustment:
      spec.kind === "percentage"
        ? { kind: "percentage", basisPoints: spec.basisPoints }
        : {
            kind: "fixed",
            amount:
              spec.kind === "fixed"
                ? moneyIn(unit, spec.value)
                : {
                    value: spec.value,
                    currency: spec.currency,
                    exponent: spec.exponent,
                  },
          },
  },
  provenance: {
    providerNamespace: "generated-provider",
    providerReference: `generated-${index}`,
  },
});

type StackSpec = {
  readonly unit: MoneyUnit;
  readonly subtotal: number;
  readonly discounts: readonly DiscountSpec[];
};

const stackSpec = (random: Random, maxDiscounts = 8): StackSpec => {
  const unit = random.pick(moneyUnits);
  return {
    unit,
    subtotal: minorUnits(random),
    discounts: Array.from({ length: random.int(0, maxDiscounts) }, () =>
      discountSpec(random, unit)
    ),
  };
};

const candidatesOf = (spec: StackSpec) =>
  spec.discounts.map((discount, index) =>
    toCandidate(discount, index, spec.unit)
  );

const calculate = (spec: StackSpec, candidates = candidatesOf(spec)) =>
  quiet(
    calculateDiscounts({
      product,
      discountableSubtotal: moneyIn(spec.unit, spec.subtotal),
      candidates,
    })
  );

const expectSameUnit = (money: Money, unit: MoneyUnit) => {
  expect(money.currency).toBe(unit.currency);
  expect(money.exponent).toBe(unit.exponent);
  expect(Number.isSafeInteger(money.value)).toBe(true);
};

/** Conservation, chaining and non-negativity of one quote. */
const expectConsistentQuote = (quote: DiscountQuote, unit: MoneyUnit) => {
  expectSameUnit(quote.discountableSubtotal, unit);
  expectSameUnit(quote.totalDiscount, unit);
  expectSameUnit(quote.discountedSubtotal, unit);
  expect(quote.discountedSubtotal.value).toBeGreaterThanOrEqual(0);
  expect(quote.totalDiscount.value + quote.discountedSubtotal.value).toBe(
    quote.discountableSubtotal.value
  );
  let remaining = quote.discountableSubtotal;
  let taken = 0;
  for (const application of quote.discounts) {
    expect(application.subtotalBefore).toEqual(remaining);
    expect(application.amount.value).toBeGreaterThan(0);
    expect(isApplicationArithmeticConsistent(application)).toBe(true);
    remaining = application.subtotalAfter;
    taken += application.amount.value;
  }
  expect(remaining).toEqual(quote.discountedSubtotal);
  expect(taken).toBe(quote.totalDiscount.value);
};

describe("referrer discount arithmetic", () => {
  test("takes 1 − 19ⁿ/20ⁿ of the subtotal, rounded half up once", () => {
    checkProperty({
      runs: 3000,
      edgeCases: [
        { count: 0, value: 100 },
        { count: 1, value: 10 },
        { count: 3, value: 100 },
        { count: 1, value: maxMinorUnits },
        { count: 400, value: maxMinorUnits },
      ],
      generate: (random) => ({
        count: inviteeCount(random),
        value: minorUnits(random),
      }),
      property: ({ count, value }) => {
        const unit = moneyUnits[value % moneyUnits.length] ?? moneyUnits[0];
        const amount = calculateReferrerDiscountAmount({
          eligibleInviteeCount: count,
          remainingSubtotal: moneyIn(unit, value),
        });
        expectSameUnit(amount, unit);
        const n = BigInt(count);
        const denominator = 20n ** n;
        const exact = BigInt(value) * (denominator - 19n ** n);
        expect(isRoundedHalfUp(BigInt(amount.value), exact, denominator)).toBe(
          true
        );
        expect(amount.value).toBeGreaterThanOrEqual(0);
        expect(amount.value).toBeLessThanOrEqual(value);
        if (count === 0) expect(amount.value).toBe(0);
      },
    });
  });

  test("never shrinks as invitees or the subtotal grow", () => {
    checkProperty({
      runs: 2000,
      generate: (random) => ({
        count: inviteeCount(random),
        value: minorUnits(random),
        extraInvitees: random.int(1, 5),
        extraValue: random.pick([1, random.int(1, 10_000)]),
      }),
      property: ({ count, value, extraInvitees, extraValue }) => {
        const amount = (eligibleInviteeCount: number, minor: number) =>
          calculateReferrerDiscountAmount({
            eligibleInviteeCount,
            remainingSubtotal: moneyIn(moneyUnits[0], minor),
          }).value;
        const base = amount(count, value);
        expect(amount(count + extraInvitees, value)).toBeGreaterThanOrEqual(
          base
        );
        const larger = Math.min(maxMinorUnits, value + extraValue);
        expect(amount(count, larger)).toBeGreaterThanOrEqual(base);
      },
    });
  });

  test("shows the exact percentage 100 · (1 − 19ⁿ/20ⁿ) as a canonical decimal", () => {
    checkProperty({
      runs: 600,
      edgeCases: [0, 1, 2, 3, 20, 400],
      generate: inviteeCount,
      property: (count) => {
        const shown = formatReferrerDiscountPercentage(count);
        const match = /^(0|[1-9]\d*)(?:\.(\d*[1-9]))?$/.exec(shown);
        expect(match).not.toBeNull();
        const digits = match?.[2] ?? "";
        const scaled = BigInt(`${match?.[1] ?? ""}${digits}`);
        const scale = 10n ** BigInt(digits.length);
        const n = BigInt(count);
        expect(scaled * 20n ** n).toBe(100n * (20n ** n - 19n ** n) * scale);
      },
    });
  });
});

describe("basis-point share", () => {
  test("rounds the share half up to a whole minor unit within the value", () => {
    checkProperty({
      runs: 5000,
      edgeCases: [
        { value: 1, basisPoints: 5000 },
        { value: 3, basisPoints: 5000 },
        { value: 1, basisPoints: 4999 },
        { value: maxMinorUnits, basisPoints: 10_000 },
        { value: maxMinorUnits, basisPoints: 1 },
      ],
      generate: (random) => ({
        value: minorUnits(random),
        basisPoints: basisPoints(random),
      }),
      property: ({ value, basisPoints: points }) => {
        const share = applyBasisPoints(value, points);
        expect(Number.isSafeInteger(share)).toBe(true);
        expect(
          isRoundedHalfUp(
            BigInt(share),
            BigInt(value) * BigInt(points),
            10_000n
          )
        ).toBe(true);
        expect(share).toBeGreaterThanOrEqual(0);
        expect(share).toBeLessThanOrEqual(value);
        if (points === 10_000) expect(share).toBe(value);
      },
    });
  });
});

/** What one discount takes from the remaining subtotal under the rule. */
const expectedAmount = (discount: DiscountSpec, remaining: number) => {
  switch (discount.kind) {
    case "percentage":
      return applyBasisPoints(remaining, discount.basisPoints);
    case "fixed":
      return Math.min(remaining, discount.value);
    case "foreign-fixed":
      return 0;
  }
};

describe("discount stacking", () => {
  test("conserves money and chains each application on the previous subtotal", () => {
    checkProperty({
      runs: 2500,
      generate: (random) => stackSpec(random),
      property: (spec) => {
        const { quote, applications } = calculate(spec);
        expect(quote.discountableSubtotal.value).toBe(spec.subtotal);
        expectConsistentQuote(quote, spec.unit);
        expect(applications.map(({ application }) => application)).toEqual([
          ...quote.discounts,
        ]);
      },
    });
  });

  test("applies each discount's own rule on the subtotal earlier ones leave, in order", () => {
    checkProperty({
      runs: 2500,
      generate: (random) => stackSpec(random),
      property: (spec) => {
        const candidates = candidatesOf(spec);
        const { applications } = calculate(spec, candidates);
        // The pricing rule: walk the candidates in order on the remaining
        // subtotal. A fixed discount in another currency or exponent, or one
        // that takes nothing, adds no application. Nothing applies at zero.
        const expected: {
          id: AppliedDiscount["discount"]["id"];
          before: number;
          amount: number;
        }[] = [];
        let remaining = spec.subtotal;
        for (const [index, discount] of spec.discounts.entries()) {
          if (remaining === 0) break;
          const amount = expectedAmount(discount, remaining);
          if (amount === 0) continue;
          expected.push({
            id: discountId(`generated-${index}`),
            before: remaining,
            amount,
          });
          remaining -= amount;
        }
        expect(
          applications.map(({ application, candidate }) => ({
            id: application.discount.id,
            before: application.subtotalBefore.value,
            amount: application.amount.value,
            candidate: candidates.indexOf(candidate),
          }))
        ).toEqual(
          expected.map((item) => ({
            ...item,
            candidate: Number(item.id.replace("generated-", "")),
          }))
        );
      },
    });
  });

  test("pricing in phases equals pricing all candidates at once", () => {
    checkProperty({
      runs: 1500,
      generate: (random) => {
        const spec = stackSpec(random, 10);
        return { spec, split: random.int(0, spec.discounts.length) };
      },
      property: ({ spec, split }) => {
        const candidates = candidatesOf(spec);
        const whole = calculate(spec, candidates);
        const first = calculate(spec, candidates.slice(0, split));
        const appended = quiet(
          appendDiscountCalculation({
            baseQuote: first.quote,
            candidates: candidates.slice(split),
          })
        );
        expect(appended.quote).toEqual(whole.quote);
        expect([...first.applications, ...appended.applications]).toEqual([
          ...whole.applications,
        ]);
        expect(calculate(spec, candidates)).toEqual(whole);
      },
    });
  });

  test("adding a discount never raises the price", () => {
    checkProperty({
      runs: 1500,
      generate: (random) => {
        const spec = stackSpec(random, 6);
        return { spec, extra: discountSpec(random, spec.unit) };
      },
      property: ({ spec, extra }) => {
        const before = calculate(spec).quote;
        const after = calculate({
          ...spec,
          discounts: [...spec.discounts, extra],
        }).quote;
        expect(after.discountedSubtotal.value).toBeLessThanOrEqual(
          before.discountedSubtotal.value
        );
        expect(after.totalDiscount.value).toBeGreaterThanOrEqual(
          before.totalDiscount.value
        );
      },
    });
  });

  test("refuses a subtotal that is not whole non-negative money", () => {
    checkProperty({
      runs: 200,
      edgeCases: [-1, 0.5, -0.5, Number.NaN, Number.POSITIVE_INFINITY],
      generate: (random) =>
        random.next() < 0.5
          ? -random.int(1, maxMinorUnits)
          : random.int(0, 1_000_000) + random.pick([0.25, 0.5, 0.75]),
      property: (value) => {
        const error = quiet(
          Effect.flip(
            calculateDiscounts({
              product,
              discountableSubtotal: moneyIn(moneyUnits[0], value),
              candidates: [
                toCandidate(
                  { kind: "percentage", basisPoints: 1000 },
                  0,
                  moneyUnits[0]
                ),
              ],
            })
          )
        );
        expect(error.reason).toBe("invalid_discountable_subtotal");
      },
    });
  });
});

const customer = dotyposCustomerIdSchema.make("42");
const referrer = dotyposCustomerIdSchema.make("1001");
const promotionCodeId = promotionCodeIdSchema.make("referral-code-id");

describe("referral pricing", () => {
  const priceReferral = (input: {
    readonly base: StackSpec;
    readonly invited: boolean;
    readonly count: number;
  }) => {
    const baseQuote = calculate(input.base).quote;
    const invitation = makeReferralInvitationCandidate({
      dotyposCustomerId: customer,
      locale: "en-US",
      referral: { referrerDotyposCustomerId: referrer, promotionCodeId },
    });
    const priced = quiet(
      priceReferralBenefits({
        baseQuote,
        invitation: Effect.succeed(input.invited ? invitation : undefined),
        referrer: (remainingSubtotal) =>
          Effect.succeed(
            makeReferralReferrerCandidate({
              dotyposCustomerId: customer,
              locale: "en-US",
              eligibleInviteeCount: input.count,
              remainingSubtotal,
            })
          ),
      })
    );
    return { baseQuote, priced };
  };

  const referralSpec = (random: Random) => ({
    base: stackSpec(random, 4),
    invited: random.next() < 0.7,
    count: inviteeCount(random),
  });

  test("takes the invitation rate first, then the referrer formula on the exact remainder", () => {
    checkProperty({
      runs: 2000,
      generate: referralSpec,
      property: (input) => {
        const { baseQuote, priced } = priceReferral(input);
        expectConsistentQuote(priced.quote, input.base.unit);
        expect(
          priced.quote.discounts.slice(0, baseQuote.discounts.length)
        ).toEqual([...baseQuote.discounts]);
        const added = priced.quote.discounts.slice(baseQuote.discounts.length);
        expect(
          priced.applications.map(({ application }) => application)
        ).toEqual(added);

        const invitationAmount = input.invited
          ? applyBasisPoints(
              baseQuote.discountedSubtotal.value,
              referralInvitationDiscountBasisPoints
            )
          : 0;
        const afterInvitation =
          baseQuote.discountedSubtotal.value - invitationAmount;
        const referrerAmount = calculateReferrerDiscountAmount({
          eligibleInviteeCount: input.count,
          remainingSubtotal: moneyIn(input.base.unit, afterInvitation),
        }).value;
        const expected = [
          ...(invitationAmount > 0
            ? [
                {
                  before: baseQuote.discountedSubtotal.value,
                  amount: invitationAmount,
                },
              ]
            : []),
          ...(referrerAmount > 0
            ? [{ before: afterInvitation, amount: referrerAmount }]
            : []),
        ];
        expect(
          added.map((application) => ({
            before: application.subtotalBefore.value,
            amount: application.amount.value,
          }))
        ).toEqual(expected);
      },
    });
  });

  test("every priced referral benefit is recognized from its committed snapshot", () => {
    checkProperty({
      runs: 1500,
      generate: referralSpec,
      property: (input) => {
        const { priced } = priceReferral(input);
        for (const { application, candidate } of priced.applications) {
          const recognized = recognizeCommittedReferralBenefit({
            dotyposCustomerId: customer,
            application: structuredClone(application),
            committed: { application, provenance: candidate.provenance },
          });
          if (candidate.claim?.kind === "referral_invitation") {
            expect(recognized).toEqual({
              kind: "invitation",
              matchesProgram: true,
            });
            continue;
          }
          expect(recognized).toEqual({
            kind: "referrer",
            eligibleInviteeCount: input.count,
          });
          expect(matchesReferrerFormula(application, input.count)).toBe(true);
          for (const other of [input.count - 1, input.count + 1]) {
            if (other < 0) continue;
            const otherAmount = calculateReferrerDiscountAmount({
              eligibleInviteeCount: other,
              remainingSubtotal: application.subtotalBefore,
            });
            if (otherAmount.value !== application.amount.value) {
              expect(matchesReferrerFormula(application, other)).toBe(false);
            }
          }
        }
      },
    });
  });
});

describe("voucher admission", () => {
  const voucherId = voucherIdSchema.make(
    "019bfe6e-8ef0-7def-8b16-55cfbc82eda3"
  );

  test("admits a quoted voucher while its credit is unchanged and refuses any change", () => {
    checkProperty({
      runs: 1500,
      generate: (random) => {
        const base = stackSpec(random, 4);
        return {
          base,
          credit: Math.max(1, minorUnits(random)),
          drift: random.pick([-1, 1, random.int(-1000, 1000)]),
        };
      },
      property: ({ base, credit, drift }) => {
        const creditMoney = moneyIn(base.unit, credit);
        const claim = {
          kind: "voucher" as const,
          voucherId,
          availableAmount: creditMoney,
          dotyposCustomerId: customer,
        };
        const voucher: DiscountCandidate = {
          ...toCandidate({ kind: "fixed", value: credit }, 99, base.unit),
          claim,
        };
        const { applications } = calculate(base, [
          ...candidatesOf(base),
          voucher,
        ]);
        const quoted: AppliedDiscount | undefined = applications.find(
          ({ candidate }) => candidate === voucher
        )?.application;
        if (quoted === undefined) return;
        expect(quoted.amount.value).toBeLessThanOrEqual(credit);
        expect(
          voucherCreditChanged({
            claim,
            application: quoted,
            availableAmount: creditMoney,
          })
        ).toBe(false);
        const changed = credit + drift;
        if (drift === 0 || changed < 0) return;
        expect(
          voucherCreditChanged({
            claim,
            application: quoted,
            availableAmount: moneyIn(base.unit, changed),
          })
        ).toBe(true);
      },
    });
  });
});

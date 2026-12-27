import { describe, expect, test } from "bun:test";
import { appendDiscountCalculation } from "@deskohub/workspace-backend/features/discounts/calculator";
import {
  makeReferralInvitationCandidate,
  makeReferralReferrerCandidate,
} from "@deskohub/workspace-backend/features/referrals/referral-candidates.test-utils";
import {
  applyBasisPoints,
  isApplicationArithmeticConsistent,
} from "@deskohub/workspace-domain/features/discounts/discount-arithmetic";
import { Effect, References, Schema } from "effect";
import type { WorkspaceProductIdentity } from "@/features/checkout/product-identity";
import {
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

/** A property returns "vacuous" for an input that exercised nothing. */
type PropertyOutcome = "vacuous" | undefined;

/**
 * Checks the property on every edge case, then on `runs` generated inputs.
 * At least `minimumChecked` inputs must be non-vacuous.
 */
const checkProperty = <T>(input: {
  readonly runs: number;
  readonly minimumChecked?: number;
  readonly edgeCases?: readonly T[];
  readonly generate: (random: Random) => T;
  readonly property: (value: T) => PropertyOutcome;
}) => {
  const random = createRandom(seed);
  const cases = [
    ...(input.edgeCases ?? []),
    ...Array.from({ length: input.runs }, () => input.generate(random)),
  ];
  let checked = 0;
  for (const [index, value] of cases.entries()) {
    try {
      if (input.property(value) !== "vacuous") checked += 1;
    } catch (error) {
      throw new Error(
        `Counterexample ${index} (seed ${seed}): ${Bun.inspect(value, { compact: true, depth: 8 })}\n${
          error instanceof Error ? error.message : String(error)
        }`,
        { cause: error }
      );
    }
  }
  expect(checked).toBeGreaterThanOrEqual(input.minimumChecked ?? 1);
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

/** A fixed amount, half the time within the subtotal it will meet. */
const fixedValue = (random: Random, subtotal: number) =>
  random.next() < 0.5
    ? random.int(1, Math.max(1, subtotal))
    : Math.max(1, minorUnits(random));

const discountSpec = (
  random: Random,
  unit: MoneyUnit,
  subtotal: number
): DiscountSpec => {
  const roll = random.next();
  if (roll < 0.5)
    return { kind: "percentage", basisPoints: basisPoints(random) };
  if (roll < 0.9) return { kind: "fixed", value: fixedValue(random, subtotal) };
  // Another currency at the same exponent, or the same currency at another
  // exponent, so each mismatch check is exercised on its own.
  const value = fixedValue(random, subtotal);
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
  const subtotal = minorUnits(random);
  return {
    unit,
    subtotal,
    discounts: Array.from({ length: random.int(0, maxDiscounts) }, () =>
      discountSpec(random, unit, subtotal)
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
    expect(application.amount.value).toBeLessThanOrEqual(remaining.value);
    expectSameUnit(application.amount, unit);
    expect(application.subtotalAfter).toEqual(
      moneyIn(unit, remaining.value - application.amount.value)
    );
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

  test("inserting a discount anywhere never raises the price", () => {
    checkProperty({
      runs: 1500,
      generate: (random) => {
        const spec = stackSpec(random, 6);
        return {
          spec,
          extra: discountSpec(random, spec.unit, spec.subtotal),
          at: random.int(0, spec.discounts.length),
        };
      },
      property: ({ spec, extra, at }) => {
        const before = calculate(spec).quote;
        const after = calculate({
          ...spec,
          discounts: spec.discounts.toSpliced(at, 0, extra),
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

  test("fixed amounts alone take the smaller of the subtotal and their sum", () => {
    checkProperty({
      runs: 1500,
      minimumChecked: 1000,
      generate: (random) => {
        const unit = random.pick(moneyUnits);
        const subtotal = minorUnits(random);
        return {
          unit,
          subtotal,
          discounts: Array.from(
            { length: random.int(1, 6) },
            (): DiscountSpec => ({
              kind: "fixed",
              value: fixedValue(random, subtotal),
            })
          ),
        };
      },
      property: (spec) => {
        const { quote } = calculate(spec);
        const sum = spec.discounts.reduce(
          (total, discount) =>
            total + BigInt(discount.kind === "fixed" ? discount.value : 0),
          0n
        );
        const subtotal = BigInt(spec.subtotal);
        expect(BigInt(quote.totalDiscount.value)).toBe(
          sum < subtotal ? sum : subtotal
        );
        return spec.subtotal === 0 ? "vacuous" : undefined;
      },
    });
  });

  test("percentages alone stay within half a minor unit per discount of the exact product", () => {
    checkProperty({
      runs: 1500,
      generate: (random) => ({
        unit: random.pick(moneyUnits),
        subtotal: minorUnits(random),
        discounts: Array.from(
          { length: random.int(1, 6) },
          (): DiscountSpec => ({
            kind: "percentage",
            basisPoints: basisPoints(random),
          })
        ),
      }),
      property: (spec) => {
        const { quote } = calculate(spec);
        // Exact price: subtotal · Π (10,000 − bp) / 10,000ᵏ.
        let numerator = BigInt(spec.subtotal);
        let denominator = 1n;
        for (const discount of spec.discounts) {
          if (discount.kind !== "percentage") continue;
          numerator *= 10_000n - BigInt(discount.basisPoints);
          denominator *= 10_000n;
        }
        const gap =
          BigInt(quote.discountedSubtotal.value) * denominator - numerator;
        const absoluteGap = gap < 0n ? -gap : gap;
        expect(2n * absoluteGap).toBeLessThanOrEqual(
          BigInt(spec.discounts.length) * denominator
        );
      },
    });
  });

  test("the consistency check refuses a tampered application", () => {
    checkProperty({
      runs: 800,
      minimumChecked: 300,
      generate: (random) => ({
        spec: stackSpec(random, 4),
        shift: random.pick([1, random.int(1, 1000)]),
      }),
      property: ({ spec, shift }) => {
        const { quote } = calculate(spec);
        for (const application of quote.discounts) {
          const { subtotalBefore, amount, subtotalAfter } = application;
          const tampered: AppliedDiscount[] = [
            {
              ...application,
              amount: { ...amount, value: amount.value + shift },
            },
            {
              ...application,
              subtotalAfter: {
                ...subtotalAfter,
                value: subtotalAfter.value - shift,
              },
            },
            {
              ...application,
              amount: { ...amount, value: subtotalBefore.value + shift },
              subtotalAfter: { ...subtotalAfter, value: -shift },
            },
            {
              ...application,
              amount: { ...amount, exponent: amount.exponent + 1 },
            },
            { ...application, amount: { ...amount, currency: "XTS" } },
          ];
          for (const item of tampered) {
            expect(isApplicationArithmeticConsistent(item)).toBe(false);
          }
        }
        return quote.discounts.length === 0 ? "vacuous" : undefined;
      },
    });
  });

  test("refuses a subtotal that is not whole non-negative money", () => {
    checkProperty({
      runs: 200,
      edgeCases: [
        -1,
        0.5,
        -0.5,
        Number.NaN,
        Number.POSITIVE_INFINITY,
        Number.NEGATIVE_INFINITY,
        maxMinorUnits + 1,
        2 ** 60,
      ],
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

// The invited customer's first-booking rate, 15% in docs/referrals.md.
const invitationBasisPoints = 1500;

const customer = dotyposCustomerIdSchema.make("42");
const otherCustomer = dotyposCustomerIdSchema.make("43");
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
      minimumChecked: 1000,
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
              invitationBasisPoints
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

        // Within one minor unit of base · (1 − 15%) · (19/20)ⁿ, exactly.
        const n = BigInt(input.count);
        const numerator =
          BigInt(baseQuote.discountedSubtotal.value) *
          (input.invited ? 85n : 100n) *
          19n ** n;
        const denominator = 100n * 20n ** n;
        const gap =
          BigInt(priced.quote.discountedSubtotal.value) * denominator -
          numerator;
        expect(gap < 0n ? -gap : gap).toBeLessThanOrEqual(denominator);
        return added.length === 0 ? "vacuous" : undefined;
      },
    });
  });

  test("recognizes every priced referral benefit from its committed snapshot, and nothing tampered", () => {
    checkProperty({
      runs: 1500,
      minimumChecked: 800,
      generate: referralSpec,
      property: (input) => {
        const { priced } = priceReferral(input);
        for (const { application, candidate } of priced.applications) {
          const committed = { application, provenance: candidate.provenance };
          const recognize = (
            dotyposCustomerId: typeof customer,
            shown: AppliedDiscount,
            snapshot: typeof committed
          ) =>
            recognizeCommittedReferralBenefit({
              dotyposCustomerId,
              application: shown,
              committed: snapshot,
            });
          // Another amount that still subtracts correctly from the subtotal.
          const { subtotalBefore, amount } = application;
          const otherValue =
            amount.value === subtotalBefore.value
              ? amount.value - 1
              : amount.value + 1;
          const tampered: AppliedDiscount = {
            ...application,
            amount: { ...amount, value: otherValue },
            subtotalAfter: {
              ...subtotalBefore,
              value: subtotalBefore.value - otherValue,
            },
          };
          const unrecognized = { kind: "unrecognized" } as const;
          expect(
            recognize(otherCustomer, structuredClone(application), committed)
          ).toEqual(unrecognized);
          expect(recognize(customer, tampered, committed)).toEqual(
            unrecognized
          );
          expect(
            recognize(customer, structuredClone(application), {
              ...committed,
              application: tampered,
            })
          ).toEqual(unrecognized);

          const recognized = recognize(
            customer,
            structuredClone(application),
            committed
          );
          const tamperedSnapshot = recognize(customer, tampered, {
            ...committed,
            application: tampered,
          });
          if (candidate.claim?.kind === "referral_invitation") {
            expect(recognized).toEqual({
              kind: "invitation",
              matchesProgram: true,
            });
            expect(tamperedSnapshot).toEqual({
              kind: "invitation",
              matchesProgram: false,
            });
            continue;
          }
          const referrerBenefit = {
            kind: "referrer",
            eligibleInviteeCount: input.count,
          } as const;
          expect(recognized).toEqual(referrerBenefit);
          expect(tamperedSnapshot).toEqual(referrerBenefit);
          expect(matchesReferrerFormula(application, input.count)).toBe(true);
          expect(matchesReferrerFormula(tampered, input.count)).toBe(false);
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
        return priced.applications.length === 0 ? "vacuous" : undefined;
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
      minimumChecked: 1000,
      generate: (random) => {
        const base = stackSpec(random, 4);
        return {
          base,
          credit: fixedValue(random, base.subtotal),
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
        const remaining = calculate(base).quote.discountedSubtotal.value;
        const { applications } = calculate(base, [
          ...candidatesOf(base),
          voucher,
        ]);
        const quoted = applications.find(
          ({ candidate }) => candidate === voucher
        )?.application;
        if (remaining === 0) {
          expect(quoted).toBeUndefined();
          return "vacuous";
        }
        if (quoted === undefined) throw new Error("Voucher took nothing");
        // docs/discount-codes.md: the smaller of the credit and the subtotal.
        expect(quoted.amount.value).toBe(Math.min(credit, remaining));

        const admits = (
          application: AppliedDiscount,
          availableAmount: Money,
          accepted = claim
        ) =>
          !voucherCreditChanged({
            claim: accepted,
            application,
            availableAmount,
          });
        expect(admits(quoted, creditMoney)).toBe(true);

        const changed = Math.min(maxMinorUnits, Math.max(1, credit + drift));
        if (changed !== credit) {
          const changedMoney = moneyIn(base.unit, changed);
          // The credit now available differs from the accepted credit.
          expect(admits(quoted, changedMoney)).toBe(false);
          // The claim promised another credit than the application shows.
          expect(
            admits(quoted, creditMoney, {
              ...claim,
              availableAmount: changedMoney,
            })
          ).toBe(false);
        }
        // The application takes more than the credit.
        expect(
          admits(
            { ...quoted, amount: { ...quoted.amount, value: credit + 1 } },
            creditMoney
          )
        ).toBe(false);
        // The application is not the voucher's fixed credit.
        expect(
          admits(
            {
              ...quoted,
              discount: {
                ...quoted.discount,
                adjustment: { kind: "percentage", basisPoints: 10_000 },
              },
            },
            creditMoney
          )
        ).toBe(false);
        if (changed !== credit) {
          // The claim and the credit now agree, but the application still
          // shows the old credit as its fixed adjustment.
          const changedMoney = moneyIn(base.unit, changed);
          const taken = Math.min(quoted.amount.value, changed);
          expect(
            admits(
              {
                ...quoted,
                amount: { ...quoted.amount, value: taken },
                subtotalAfter: {
                  ...quoted.subtotalAfter,
                  value: quoted.subtotalBefore.value - taken,
                },
              },
              changedMoney,
              { ...claim, availableAmount: changedMoney }
            )
          ).toBe(false);
        }
        return undefined;
      },
    });
  });
});

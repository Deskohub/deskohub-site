import "@/shared/testing/workspace-test-env";
import { describe, expect, mock, test } from "bun:test";
import { testEmailAddress } from "@deskohub/test-email";
import { getCoworkAdvertisedPriceReservation } from "@deskohub/workspace-domain/features/reservation/cowork-reservation.i18n";
import { Effect, Schema } from "effect";
import { buildCoworkReservationQuote } from "@/features/checkout/reservation-quote-cowork";
import { getReservationQuoteFingerprint } from "@/features/checkout/reservation-quote-fingerprint";
import { calendarSaleDiscountServiceLayer } from "@/features/discounts/calendar-sale.test-utils";
import {
  getDiscountCommitmentPayload,
  makeDiscountCommitment,
} from "@/features/discounts/commitment";
import {
  affirmedDiscountAdvertisementQuoteCodec,
  canonicalPromotionCodeSchema,
  discountAdvertisementQuoteCodec,
  discountIdSchema,
  discountQuoteCodec,
} from "@/features/discounts/contracts";
import type { DiscountService } from "@/features/discounts/discount.service";
import { DiscountServiceMock } from "@/features/discounts/discount.service.mock";
import {
  DiscountAffirmationUnavailableError,
  DiscountProviderError,
  PromotionCodeUnavailableError,
} from "@/features/discounts/errors";
import { orderIdSchema } from "@/features/order/order";
import { dotyposCustomerIdSchema } from "@/features/reservation/dotypos-customer";
import { getCurrentWorkspaceDate } from "@/features/reservation/reservation-date";
import type { Money } from "@/shared/money/money";
import { TestSealedStateKeys } from "@/shared/testing/sealed-state-keys.test-utils";
import {
  buildAdvertisedPriceState,
  sealAdvertisedPriceState,
} from "./advertised-price-state";
import {
  coworkCheckoutPricing,
  quoteCoworkEntryPack,
  quoteCoworkEntryPackForContinue,
} from "./cowork-checkout-pricing";

const testEmailAddressForAda = testEmailAddress("ada");

const money = (value: number): Money => ({
  value,
  exponent: 2,
  currency: "CZK",
});

const advertisedDiscountId =
  Schema.decodeUnknownSync(discountIdSchema)("summer-sale");
const dotyposCustomerId = Schema.decodeUnknownSync(dotyposCustomerIdSchema)(
  "customer-id"
);
const submittedCode = Schema.decodeUnknownSync(canonicalPromotionCodeSchema)(
  "SAVE20"
);
const emptyCommitment = () =>
  makeDiscountCommitment({
    product: { kind: "cowork", tier: "basic" },
    firstServiceDate: "2099-07-30",
    applications: [],
  });

const advertisementQuote = discountAdvertisementQuoteCodec.make({
  product: { kind: "cowork", tier: "basic" },
  discountableSubtotal: money(35_000),
  discounts: [
    {
      discount: {
        id: advertisedDiscountId,
        label: "Summer sale",
        adjustment: { kind: "percentage", basisPoints: 5000 },
      },
      subtotalBefore: money(35_000),
      amount: money(17_500),
      subtotalAfter: money(17_500),
    },
  ],
  totalDiscount: money(17_500),
  discountedSubtotal: money(17_500),
});

const affirmedAdvertisement =
  affirmedDiscountAdvertisementQuoteCodec.make(advertisementQuote);

const reservation = {
  kind: "cowork" as const,
  entryTier: "basic" as const,
  coffee: true,
  date: "2099-07-30",
  name: "Ada Lovelace",
  email: testEmailAddressForAda,
  phone: "+420 777 777 777",
};

const advertisedReservation = {
  kind: "cowork" as const,
  details: {
    kind: reservation.kind,
    entryTier: reservation.entryTier,
    coffee: reservation.coffee,
    date: reservation.date,
  },
};

const runWithDiscounts = <A, E>(
  effect: Effect.Effect<A, E, DiscountService>,
  discounts: ReturnType<typeof DiscountServiceMock>
) => effect.pipe(Effect.provide(discounts), Effect.runPromise);

const bookedAt = Temporal.Instant.from("2099-06-01T10:00:00Z");

describe("Entry pack checkout pricing", () => {
  const passId = orderIdSchema.make("00000000-0000-4000-8000-000000000001");
  const openSpace = {
    ...reservation,
    entryTier: "open-space" as const,
    coffee: false,
  };
  const reservedDesk = { ...openSpace, entryTier: "reserved-desk" as const };
  const workstation = { ...reservedDesk, monitorOption: "2x27-qhd" as const };
  const cases = [
    ["open-space", openSpace, 0, 29_000, undefined],
    ["open-space", { ...openSpace, coffee: true }, 5_000, 29_000, "coffee"],
    ["reserved-desk", reservedDesk, 0, 41_000, undefined],
    ["reserved-desk", workstation, 12_000, 41_000, "workstation"],
    ["reserved-desk-workstation", workstation, 0, 53_000, "workstation"],
  ] as const;

  test("requires the exact signed Entry pack even when nothing is payable", async () => {
    const entryPack = { passId, tier: "open-space" } as const;
    const quoteFor = (funded: boolean) =>
      Effect.gen(function* () {
        const quote = yield* buildCoworkReservationQuote(
          openSpace,
          funded ? { entryPack } : {}
        );
        const advertisement = yield* buildAdvertisedPriceState({
          kind: openSpace.kind,
          locale: "en-US",
          reservation: getCoworkAdvertisedPriceReservation(openSpace),
          quote,
        });
        return yield* sealAdvertisedPriceState(advertisement);
      });
    const continueWith = (
      token: string,
      selectedPassId = passId,
      order = openSpace
    ) =>
      quoteCoworkEntryPackForContinue({
        reservation: order,
        entryPack: { ...entryPack, passId: selectedPassId },
        advertisedPriceToken: token,
        requireEntryPackQuote: true,
        locale: "en-US",
      });
    const result = await Effect.gen(function* () {
      const funded = yield* quoteFor(true);
      const card = yield* quoteFor(false);
      const accepted = yield* continueWith(funded);
      const swapped = yield* Effect.flip(
        continueWith(
          funded,
          orderIdSchema.make("00000000-0000-4000-8000-000000000002")
        )
      );
      const wrongSelection = yield* Effect.flip(
        continueWith(funded, passId, { ...openSpace, date: "2099-07-31" })
      );
      const unbound = yield* Effect.flip(continueWith(card));
      return { accepted, swapped, wrongSelection, unbound };
    }).pipe(Effect.provide(TestSealedStateKeys), Effect.runPromise);

    expect(result.accepted.quote.payment.expectedPrice).toEqual(money(0));
    for (const failure of [
      result.swapped,
      result.wrongSelection,
      result.unbound,
    ]) {
      expect(failure).toMatchObject({
        _tag: "AdvertisedPriceMismatchError",
        reason: "input_mismatch",
      });
    }
  });

  test.each(cases)(
    "quotes %s at Continue and reaffirms the same add-on amounts at Pay",
    async (tier, order, total, covered, addon) => {
      const entryPack = { passId, tier };
      const { quote } = await Effect.runPromise(
        quoteCoworkEntryPack({ reservation: order, entryPack })
      );

      expect(quote.items[0].amount).toEqual(money(0));
      expect(quote.items[1]).toEqual(
        addon ? { type: addon, amount: money(total) } : undefined
      );
      expect(quote.payment).toEqual({
        expectedPrice: money(total),
        undiscountedPrice: money(total),
        discounts: [],
      });
      expect(quote.entryPack).toEqual({
        ...entryPack,
        coveredAmount: money(covered),
      });

      const affirmDisplayedDiscounts = mock(() =>
        Effect.fail(
          new DiscountAffirmationUnavailableError({ message: "offline" })
        )
      );
      const pay = await runWithDiscounts(
        Effect.gen(function* () {
          const pricing = yield* coworkCheckoutPricing;
          return yield* pricing.affirmForPayment({
            reservation: order,
            locale: "en-US",
            bookedAt,
            dotyposCustomerId,
            submittedCode,
            referralCode: submittedCode,
            quote,
            acceptedTotal: money(total),
          });
        }),
        DiscountServiceMock({ affirmDisplayedDiscounts })
      );

      expect(pay.status).toBe("affirmed");
      expect(pay.priced.quote).toEqual(quote);
      expect(pay.priced.summary.total).toEqual(money(total));
      expect(
        getDiscountCommitmentPayload(pay.priced.commitment).applications
      ).toEqual([]);
      expect(affirmDisplayedDiscounts).not.toHaveBeenCalled();
    }
  );

  const openSpaceWithCoffee = { ...openSpace, coffee: true };
  test.each([
    ["open-space", openSpaceWithCoffee, 4_000, 5_000, "addon:coffee"],
    ["open-space", openSpaceWithCoffee, 5_000, 5_000, undefined],
    ["reserved-desk", workstation, 11_000, 12_000, "addon:workstation"],
    ["reserved-desk-workstation", workstation, 11_000, 0, undefined],
  ] as const)(
    "reviews a changed advertised add-on at Continue for %s only when the pack leaves it payable",
    async (tier, order, oldAddonAmount, payable, changedAddon) => {
      const prepared = await Effect.gen(function* () {
        const cashQuote = yield* buildCoworkReservationQuote(order);
        const [product, addon] = cashQuote.items;
        const oldAmount = money(oldAddonAmount);
        const oldTotal = money(product.amount.value + oldAddonAmount);
        const previousQuote = {
          items:
            addon?.type === "workstation"
              ? ([product, { type: "workstation", amount: oldAmount }] as const)
              : ([product, { type: "coffee", amount: oldAmount }] as const),
          payment: {
            expectedPrice: oldTotal,
            undiscountedPrice: oldTotal,
            discounts: [],
          },
        };
        const advertisement = yield* buildAdvertisedPriceState({
          kind: order.kind,
          locale: "en-US",
          reservation: getCoworkAdvertisedPriceReservation(order),
          requestedDiscountCode: submittedCode,
          quote: {
            ...previousQuote,
            fingerprint: getReservationQuoteFingerprint(order, previousQuote),
          },
        });
        const advertisedPriceToken =
          yield* sealAdvertisedPriceState(advertisement);

        return yield* quoteCoworkEntryPackForContinue({
          reservation: order,
          entryPack: { passId, tier },
          advertisedPriceToken,
          locale: "en-US",
        });
      }).pipe(Effect.provide(TestSealedStateKeys), Effect.runPromise);

      expect(prepared.changedKeys).toEqual(
        changedAddon
          ? {
              sectionKeys: ["order", "total"],
              itemKeys: [changedAddon, "total:final"],
            }
          : undefined
      );
      expect(prepared.quote.payment.expectedPrice).toEqual(money(payable));
      expect(prepared.quote.payment.discounts).toEqual([]);
      expect(prepared).not.toHaveProperty("requestedDiscountCode");
    }
  );

  test("keeps the historical cash quote fingerprint", async () => {
    const quote = await Effect.runPromise(
      buildCoworkReservationQuote({ ...openSpace, coffee: true })
    );
    expect(quote.entryPack).toBeUndefined();
    expect(quote.fingerprint).toBe("3107b217");
  });

  test("binds the complete Entry pack coverage to the quote fingerprint", async () => {
    const { quote } = await Effect.runPromise(
      quoteCoworkEntryPack({
        reservation: workstation,
        entryPack: { passId, tier: "reserved-desk-workstation" },
      })
    );
    const coverage = {
      passId,
      tier: "reserved-desk-workstation" as const,
      coveredAmount: money(53_000),
    };
    const variants = [
      {
        ...coverage,
        passId: orderIdSchema.make("00000000-0000-4000-8000-000000000002"),
      },
      { ...coverage, tier: "reserved-desk" as const },
      { ...coverage, coveredAmount: money(52_000) },
    ];
    for (const entryPack of variants) {
      expect(
        getReservationQuoteFingerprint(workstation, { ...quote, entryPack })
      ).not.toBe(quote.fingerprint);
    }
  });

  test("refreshes a changed add-on price and refuses promotion code pricing", async () => {
    const order = { ...openSpace, coffee: true };
    const { quote } = await Effect.runPromise(
      quoteCoworkEntryPack({
        reservation: order,
        entryPack: { passId, tier: "open-space" },
      })
    );
    const previousAmount = money(4_000);
    const previousQuote = {
      ...quote,
      items: [
        quote.items[0],
        { type: "coffee", amount: previousAmount },
      ] as const,
      payment: {
        ...quote.payment,
        expectedPrice: previousAmount,
        undiscountedPrice: previousAmount,
      },
    };
    const applyDiscountCode = mock(() => Effect.die("Unexpected code lookup"));
    const { verdict, refreshed, rejectedApply, rejectedClear } =
      await runWithDiscounts(
        Effect.gen(function* () {
          const pricing = yield* coworkCheckoutPricing;
          const input = {
            reservation: order,
            locale: "en-US" as const,
            bookedAt,
            dotyposCustomerId,
            quote: {
              ...previousQuote,
              fingerprint: getReservationQuoteFingerprint(order, previousQuote),
            },
            submittedCode,
          };
          const verdict = yield* pricing.affirmForPayment({
            ...input,
            acceptedTotal: previousAmount,
          });
          const refreshed = yield* pricing.repriceForPayment(input);
          const rejectedApply = yield* Effect.flip(
            pricing.applyDiscountCode(input)
          );
          const rejectedClear = yield* Effect.flip(
            pricing.clearDiscountCode({
              ...input,
              submittedCodeDiscountId: advertisedDiscountId,
            })
          );
          return { verdict, refreshed, rejectedApply, rejectedClear };
        }),
        DiscountServiceMock({ applyDiscountCode })
      );

    expect(verdict).toMatchObject({
      status: "pricing_changed",
      changedKeys: { itemKeys: ["addon:coffee", "total:final"] },
    });
    expect(verdict.priced.quote).toEqual(quote);
    expect(refreshed.quote).toEqual(quote);
    expect(rejectedApply).toBeInstanceOf(PromotionCodeUnavailableError);
    expect(rejectedClear).toBeInstanceOf(PromotionCodeUnavailableError);
    expect(applyDiscountCode).not.toHaveBeenCalled();
  });
});

describe("cowork checkout pricing", () => {
  test("quotes the advertised catalog price with anonymous discounts", async () => {
    const discoverAdvertisedDiscounts = mock(() =>
      Effect.succeed({ quote: advertisementQuote, complete: true })
    );

    const result = await runWithDiscounts(
      Effect.gen(function* () {
        const pricing = yield* coworkCheckoutPricing;
        return yield* pricing.quoteAdvertisement({
          reservation: advertisedReservation,
          locale: "en-US",
        });
      }),
      DiscountServiceMock({ discoverAdvertisedDiscounts })
    );
    const expectedQuote = await Effect.runPromise(
      buildCoworkReservationQuote(advertisedReservation.details, {
        discountQuote: advertisementQuote,
      })
    );

    expect(discoverAdvertisedDiscounts).toHaveBeenCalledWith({
      product: { kind: "cowork", tier: "basic" },
      discountableSubtotal: money(35_000),
      firstServiceDate: reservation.date,
      lastServiceDate: reservation.date,
      locale: "en-US",
      bookedAt: expect.any(Temporal.Instant),
    });
    expect(result.kind).toBe("cowork");
    expect(result.reservation).toBe(advertisedReservation);
    expect(result.quote).toEqual(expectedQuote);
    expect(result.discountsComplete).toBeTrue();
    expect(result.quote.payment.expectedPrice).toEqual(money(22_500));
  });

  test("previews a submitted query code in the advertised quote", async () => {
    const baseQuote = discountAdvertisementQuoteCodec.make({
      product: { kind: "cowork", tier: "basic" },
      discountableSubtotal: money(35_000),
      discounts: [],
      totalDiscount: money(0),
      discountedSubtotal: money(35_000),
    });
    const codeDiscountId = Schema.decodeUnknownSync(discountIdSchema)("code");
    const application = {
      discount: {
        id: codeDiscountId,
        label: "Campaign code",
        adjustment: { kind: "percentage" as const, basisPoints: 2000 },
      },
      subtotalBefore: money(35_000),
      amount: money(7000),
      subtotalAfter: money(28_000),
    };
    const previewDiscountCode = mock(() =>
      Effect.succeed({
        application,
        quote: discountQuoteCodec.make({
          ...baseQuote,
          discounts: [application],
          totalDiscount: money(7000),
          discountedSubtotal: money(28_000),
        }),
      })
    );

    const result = await runWithDiscounts(
      Effect.gen(function* () {
        const pricing = yield* coworkCheckoutPricing;
        return yield* pricing.quoteAdvertisement({
          reservation: advertisedReservation,
          locale: "en-US",
          submittedCode,
        });
      }),
      DiscountServiceMock({
        discoverAdvertisedDiscounts: () =>
          Effect.succeed({ quote: baseQuote, complete: true }),
        previewDiscountCode,
      })
    );

    expect(previewDiscountCode).toHaveBeenCalledWith({
      baseQuote,
      firstServiceDate: "2099-07-30",
      locale: "en-US",
      submittedCode,
    });
    expect(result).toMatchObject({
      submittedCode,
      submittedCodeDiscountId: codeDiscountId,
      quote: { payment: { expectedPrice: money(33_000) } },
    });
  });

  test("freshly affirms exactly the discounts in the advertisement", async () => {
    const affirmAdvertisement = mock(() =>
      Effect.succeed(affirmedAdvertisement)
    );
    const displayedQuote = await Effect.runPromise(
      buildCoworkReservationQuote(reservation, {
        discountQuote: advertisementQuote,
      })
    );

    const result = await runWithDiscounts(
      Effect.gen(function* () {
        const pricing = yield* coworkCheckoutPricing;
        return yield* pricing.affirmAdvertisement({
          advertisement: {
            locale: "en-US",
            reservation: advertisedReservation,
            quote: displayedQuote,
          },
          reservation,
          locale: "en-US",
          bookedAt,
        });
      }),
      DiscountServiceMock({ affirmAdvertisement })
    );

    expect(affirmAdvertisement).toHaveBeenCalledWith({
      product: { kind: "cowork", tier: "basic" },
      discountableSubtotal: money(35_000),
      firstServiceDate: reservation.date,
      lastServiceDate: reservation.date,
      locale: "en-US",
      bookedAt,
      advertisedDiscountIds: [advertisedDiscountId],
    });
    expect(result.status).toBe("affirmed");
    expect(result.priced.discountQuote).toBe(affirmedAdvertisement);
  });

  describe("affirming an advertised query code", () => {
    const codeDiscountId = Schema.decodeUnknownSync(discountIdSchema)("code");
    const codeApplication = {
      discount: {
        id: codeDiscountId,
        label: "Campaign code",
        adjustment: { kind: "percentage" as const, basisPoints: 2000 },
      },
      subtotalBefore: money(17_500),
      amount: money(3500),
      subtotalAfter: money(14_000),
    };

    /** Affirms an advertisement carrying the code while code preview fails. */
    const affirmWithFailedCodePreview = async (
      failure: DiscountProviderError | PromotionCodeUnavailableError
    ) => {
      const advertisedQuote = await Effect.runPromise(
        buildCoworkReservationQuote(reservation, {
          discountQuote: discountQuoteCodec.make({
            ...advertisementQuote,
            discounts: [...advertisementQuote.discounts, codeApplication],
            totalDiscount: money(21_000),
            discountedSubtotal: money(14_000),
          }),
        })
      );
      const affirmAdvertisement = mock(() =>
        Effect.succeed(affirmedAdvertisement)
      );

      const result = await runWithDiscounts(
        Effect.gen(function* () {
          const pricing = yield* coworkCheckoutPricing;
          return yield* pricing
            .affirmAdvertisement({
              advertisement: {
                locale: "en-US",
                reservation: advertisedReservation,
                quote: advertisedQuote,
                submittedCode,
                submittedCodeDiscountId: codeDiscountId,
              },
              reservation,
              locale: "en-US",
              bookedAt,
            })
            .pipe(Effect.result);
        }),
        DiscountServiceMock({
          affirmAdvertisement,
          previewDiscountCode: () => Effect.fail(failure),
        })
      );

      return { advertisedQuote, affirmAdvertisement, result };
    };

    test("fails instead of dropping a code whose provider is unavailable", async () => {
      const { affirmAdvertisement, result } = await affirmWithFailedCodePreview(
        new DiscountProviderError({
          reason: "provider_failure",
          message: "Promotion codes could not be loaded.",
        })
      );

      expect(affirmAdvertisement).toHaveBeenCalledWith(
        expect.objectContaining({
          advertisedDiscountIds: [advertisedDiscountId],
        })
      );
      expect(result).toMatchObject({
        _tag: "Failure",
        failure: {
          _tag: "DiscountAffirmationUnavailableError",
          discountIds: [codeDiscountId],
        },
      });
    });

    test("drops a code that is no longer available", async () => {
      const { result } = await affirmWithFailedCodePreview(
        new PromotionCodeUnavailableError({
          reason: "usage_limit_reached",
          message: "The code has no uses left.",
        })
      );

      expect(result._tag).toBe("Success");
      if (result._tag !== "Success") return;
      expect(result.success.status).toBe("pricing_changed");
      expect(result.success.priced.submittedCodeDiscountId).toBeUndefined();
      expect(result.success.priced.discountQuote.discounts).toEqual(
        affirmedAdvertisement.discounts
      );
    });

    test("affirms a still-available advertised code with its submitted-code metadata", async () => {
      const codeQuote = discountQuoteCodec.make({
        ...advertisementQuote,
        discounts: [...advertisementQuote.discounts, codeApplication],
        totalDiscount: money(21_000),
        discountedSubtotal: money(14_000),
      });
      const advertisedQuote = await Effect.runPromise(
        buildCoworkReservationQuote(reservation, { discountQuote: codeQuote })
      );

      const result = await runWithDiscounts(
        Effect.gen(function* () {
          const pricing = yield* coworkCheckoutPricing;
          return yield* pricing.affirmAdvertisement({
            advertisement: {
              locale: "en-US",
              reservation: advertisedReservation,
              quote: advertisedQuote,
              submittedCode,
              submittedCodeDiscountId: codeDiscountId,
            },
            reservation,
            locale: "en-US",
            bookedAt,
          });
        }),
        DiscountServiceMock({
          affirmAdvertisement: () => Effect.succeed(affirmedAdvertisement),
          previewDiscountCode: () =>
            Effect.succeed({ application: codeApplication, quote: codeQuote }),
        })
      );

      expect(result).toMatchObject({
        status: "affirmed",
        priced: {
          submittedCode,
          submittedCodeDiscountId: codeDiscountId,
          advertisedQuote,
          discountQuote: { discounts: codeQuote.discounts },
        },
      });
    });

    test("omits a code from discovery when its provider is unavailable", async () => {
      const result = await runWithDiscounts(
        Effect.gen(function* () {
          const pricing = yield* coworkCheckoutPricing;
          return yield* pricing.quoteAdvertisement({
            reservation: advertisedReservation,
            locale: "en-US",
            submittedCode,
          });
        }),
        DiscountServiceMock({
          discoverAdvertisedDiscounts: () =>
            Effect.succeed({ quote: advertisementQuote, complete: true }),
          previewDiscountCode: () =>
            Effect.fail(
              new DiscountProviderError({
                reason: "provider_failure",
                message: "Promotion codes could not be loaded.",
              })
            ),
        })
      );

      expect(result.submittedCodeDiscountId).toBeUndefined();
      expect(result.quote.payment.expectedPrice).toEqual(money(22_500));
    });
  });

  test("affirms the displayed price before appending a submitted code", async () => {
    const commitment = emptyCommitment();
    const affirmDisplayedDiscounts = mock(() =>
      Effect.succeed({ quote: affirmedAdvertisement, commitment })
    );
    const codeDiscountId = Schema.decodeUnknownSync(discountIdSchema)("code");
    const codeQuote = discountQuoteCodec.make({
      ...affirmedAdvertisement,
      discounts: [
        ...affirmedAdvertisement.discounts,
        {
          discount: {
            id: codeDiscountId,
            label: "Member code",
            adjustment: { kind: "percentage", basisPoints: 2000 },
          },
          subtotalBefore: money(17_500),
          amount: money(3500),
          subtotalAfter: money(14_000),
        },
      ],
      totalDiscount: money(21_000),
      discountedSubtotal: money(14_000),
    });
    const codeApplication = codeQuote.discounts.at(-1);
    if (!codeApplication) throw new Error("Expected code application");
    const applyDiscountCode = mock(() =>
      Effect.succeed({ quote: codeQuote, application: codeApplication })
    );
    const displayedQuote = await Effect.runPromise(
      buildCoworkReservationQuote(reservation, {
        discountQuote: advertisementQuote,
      })
    );

    const result = await runWithDiscounts(
      Effect.gen(function* () {
        const pricing = yield* coworkCheckoutPricing;
        return yield* pricing.applyDiscountCode({
          reservation,
          locale: "en-US",
          bookedAt,
          dotyposCustomerId,
          quote: displayedQuote,
          submittedCode,
        });
      }),
      DiscountServiceMock({
        affirmDisplayedDiscounts,
        applyDiscountCode,
      })
    );

    expect(affirmDisplayedDiscounts).toHaveBeenCalledWith({
      product: { kind: "cowork", tier: "basic" },
      discountableSubtotal: money(35_000),
      firstServiceDate: reservation.date,
      lastServiceDate: reservation.date,
      dotyposCustomerId,
      locale: "en-US",
      bookedAt,
      submittedCode: undefined,
      displayedDiscountIds: [advertisedDiscountId],
    });
    expect(applyDiscountCode).toHaveBeenCalledWith({
      baseQuote: affirmedAdvertisement,
      dotyposCustomerId,
      firstServiceDate: "2099-07-30",
      locale: "en-US",
      submittedCode,
    });
    expect(result).toMatchObject({
      status: "affirmed",
      priced: {
        submittedCodeDiscountId: codeApplication.discount.id,
        quote: { payment: { expectedPrice: money(19_000) } },
      },
    });
  });

  test("returns pricing_changed before resolving a submitted code", async () => {
    const commitment = emptyCommitment();
    const affirmDisplayedDiscounts = mock(() =>
      Effect.succeed({
        quote: discountQuoteCodec.make({
          product: { kind: "cowork", tier: "basic" },
          discountableSubtotal: money(35_000),
          discounts: [],
          totalDiscount: money(0),
          discountedSubtotal: money(35_000),
        }),
        commitment,
      })
    );
    const applyDiscountCode = mock(() => Effect.die("must not resolve code"));
    const displayedQuote = await Effect.runPromise(
      buildCoworkReservationQuote(reservation, {
        discountQuote: advertisementQuote,
      })
    );

    const result = await runWithDiscounts(
      Effect.gen(function* () {
        const pricing = yield* coworkCheckoutPricing;
        return yield* pricing.applyDiscountCode({
          reservation,
          locale: "en-US",
          bookedAt,
          dotyposCustomerId,
          quote: displayedQuote,
          submittedCode,
        });
      }),
      DiscountServiceMock({
        affirmDisplayedDiscounts,
        applyDiscountCode,
      })
    );

    expect(result).toMatchObject({
      status: "pricing_changed",
      changedKeys: {
        itemKeys: ["product:cowork:basic", "total:final"],
        sectionKeys: ["order", "total"],
      },
    });
    expect(applyDiscountCode).not.toHaveBeenCalled();
  });

  describe("clearing an entered code", () => {
    const codeDiscountId = Schema.decodeUnknownSync(discountIdSchema)("code");
    const referralCode = Schema.decodeUnknownSync(canonicalPromotionCodeSchema)(
      "RFL12345"
    );
    /** The sale and, stacked on it, the entered code. */
    const codeOnSaleQuote = discountQuoteCodec.make({
      ...affirmedAdvertisement,
      discounts: [
        ...affirmedAdvertisement.discounts,
        {
          discount: {
            id: codeDiscountId,
            label: "Member code",
            adjustment: { kind: "percentage", basisPoints: 2000 },
          },
          subtotalBefore: money(17_500),
          amount: money(3500),
          subtotalAfter: money(14_000),
        },
      ],
      totalDiscount: money(21_000),
      discountedSubtotal: money(14_000),
    });

    test("affirms every displayed discount but the code's, keeping a referral", async () => {
      const affirmDisplayedDiscounts = mock(() =>
        Effect.succeed({
          quote: affirmedAdvertisement,
          commitment: emptyCommitment(),
        })
      );
      const displayedQuote = await Effect.runPromise(
        buildCoworkReservationQuote(reservation, {
          discountQuote: codeOnSaleQuote,
        })
      );

      const result = await runWithDiscounts(
        Effect.gen(function* () {
          const pricing = yield* coworkCheckoutPricing;
          return yield* pricing.clearDiscountCode({
            reservation,
            locale: "en-US",
            bookedAt,
            dotyposCustomerId,
            quote: displayedQuote,
            submittedCodeDiscountId: codeDiscountId,
            referralCode,
          });
        }),
        DiscountServiceMock({ affirmDisplayedDiscounts })
      );

      expect(affirmDisplayedDiscounts).toHaveBeenCalledWith({
        product: { kind: "cowork", tier: "basic" },
        discountableSubtotal: money(35_000),
        firstServiceDate: reservation.date,
        lastServiceDate: reservation.date,
        dotyposCustomerId,
        locale: "en-US",
        bookedAt,
        submittedCode: undefined,
        referralCode,
        displayedDiscountIds: [advertisedDiscountId],
      });
      expect(result).toMatchObject({
        kind: "cowork",
        quote: { payment: { expectedPrice: money(22_500) } },
        changedKeys: {
          itemKeys: ["product:cowork:basic", "total:final"],
          sectionKeys: ["order", "total"],
        },
      });
      expect(
        result.quote.payment.discounts.map(({ discount }) => discount.id)
      ).toEqual([advertisedDiscountId]);
    });

    test("stacks the discounts it keeps afresh instead of taking the code's amount back off", async () => {
      const saleDate = getCurrentWorkspaceDate().add({ days: 1 });
      const saleReservation = { ...reservation, date: saleDate.toString() };
      const saleDiscounts = calendarSaleDiscountServiceLayer({
        calendarId: "clear-code-stacked-sale",
        firstDay: saleDate.subtract({ days: 2 }),
        lastDay: saleDate.add({ days: 2 }),
        labels: { "en-US": "Summer sale", "cs-CZ": "Letní sleva" },
        products: [{ kind: "cowork" }],
      });
      const runWithSale = <A, E>(
        effect: Effect.Effect<A, E, DiscountService>
      ) => effect.pipe(Effect.provide(saleDiscounts), Effect.runPromise);
      const advertised = await runWithSale(
        Effect.gen(function* () {
          const pricing = yield* coworkCheckoutPricing;
          return yield* pricing.quoteAdvertisement({
            reservation: getCoworkAdvertisedPriceReservation(saleReservation),
            locale: "en-US",
          });
        })
      );
      const sale = advertised.quote.payment.discounts[0]?.discount;
      if (!sale) throw new Error("Expected the synthetic sale");
      // The code ran first, so the sale's displayed amount is on the
      // code-reduced subtotal. Without the code the sale applies to the full
      // subtotal again.
      const saleOnCodeQuote = discountQuoteCodec.make({
        product: { kind: "cowork", tier: "basic" },
        discountableSubtotal: money(35_000),
        discounts: [
          {
            discount: {
              id: codeDiscountId,
              label: "Member code",
              adjustment: { kind: "percentage", basisPoints: 5000 },
            },
            subtotalBefore: money(35_000),
            amount: money(17_500),
            subtotalAfter: money(17_500),
          },
          {
            discount: sale,
            subtotalBefore: money(17_500),
            amount: money(3500),
            subtotalAfter: money(14_000),
          },
        ],
        totalDiscount: money(21_000),
        discountedSubtotal: money(14_000),
      });
      const displayedQuote = await Effect.runPromise(
        buildCoworkReservationQuote(saleReservation, {
          discountQuote: saleOnCodeQuote,
        })
      );

      const result = await runWithSale(
        Effect.gen(function* () {
          const pricing = yield* coworkCheckoutPricing;
          return yield* pricing.clearDiscountCode({
            reservation: saleReservation,
            locale: "en-US",
            bookedAt: Temporal.Now.instant(),
            dotyposCustomerId,
            quote: displayedQuote,
            submittedCodeDiscountId: codeDiscountId,
          });
        })
      );

      expect(result.quote.payment.discounts).toEqual([
        expect.objectContaining({
          discount: expect.objectContaining({ id: sale.id }),
          subtotalBefore: money(35_000),
          amount: money(7000),
          subtotalAfter: money(28_000),
        }),
      ]);
      expect(result.quote.payment.expectedPrice).toEqual(
        money(displayedQuote.payment.undiscountedPrice.value - 7000)
      );
    });

    test("fails when a provider can't affirm a discount it keeps", async () => {
      const unavailable = new DiscountAffirmationUnavailableError({
        message: "Calendar was unavailable.",
        discountIds: [advertisedDiscountId],
      });
      const displayedQuote = await Effect.runPromise(
        buildCoworkReservationQuote(reservation, {
          discountQuote: codeOnSaleQuote,
        })
      );

      const exit = await Effect.gen(function* () {
        const pricing = yield* coworkCheckoutPricing;
        return yield* pricing.clearDiscountCode({
          reservation,
          locale: "en-US",
          bookedAt,
          dotyposCustomerId,
          quote: displayedQuote,
          submittedCodeDiscountId: codeDiscountId,
        });
      }).pipe(
        Effect.provide(
          DiscountServiceMock({
            affirmDisplayedDiscounts: () => Effect.fail(unavailable),
          })
        ),
        Effect.flip,
        Effect.runPromise
      );

      expect(exit).toBe(unavailable);
    });
  });

  test("keeps a historical profi full order pricable through quote and payment", async () => {
    const profiOrder = {
      kind: "cowork" as const,
      entryTier: "profi" as const,
      coffee: true,
      monitorOption: "2x27-qhd" as const,
      date: "2099-07-30",
      name: "Ada Lovelace",
      email: testEmailAddressForAda,
      phone: "+420 777 777 777",
    };
    const profiQuote = discountQuoteCodec.make({
      product: { kind: "cowork", tier: "profi" },
      discountableSubtotal: money(55_000),
      discounts: [],
      totalDiscount: money(0),
      discountedSubtotal: money(55_000),
    });
    const profiAffirmedAdvertisement =
      affirmedDiscountAdvertisementQuoteCodec.make(profiQuote);
    const commitment = makeDiscountCommitment({
      product: { kind: "cowork", tier: "profi" },
      firstServiceDate: "2099-07-30",
      applications: [],
    });
    const applyCustomerDiscount = mock(() => Effect.succeed(profiQuote));
    const affirmDisplayedDiscounts = mock(() =>
      Effect.succeed({ quote: profiAffirmedAdvertisement, commitment })
    );
    const expectedQuote = await Effect.runPromise(
      buildCoworkReservationQuote(profiOrder, { discountQuote: profiQuote })
    );

    const customerVerdict = await runWithDiscounts(
      Effect.gen(function* () {
        const pricing = yield* coworkCheckoutPricing;
        return yield* pricing.quoteForCustomer({
          advertisement: {
            status: "affirmed",
            priced: {
              kind: profiOrder.kind,
              reservation: profiOrder,
              advertisedQuote: expectedQuote,
              discountQuote: profiAffirmedAdvertisement,
            },
          },
          locale: "en-US",
          dotyposCustomerId,
        });
      }),
      DiscountServiceMock({ applyCustomerDiscount })
    );
    expect(customerVerdict.status).toBe("affirmed");
    const customerQuote = customerVerdict.priced;

    expect(applyCustomerDiscount).toHaveBeenCalledWith({
      affirmedAdvertisement: profiAffirmedAdvertisement,
      dotyposCustomerId,
      firstServiceDate: profiOrder.date,
      locale: "en-US",
    });
    expect(customerQuote.reservation).toBe(profiOrder);
    expect(customerQuote.quote).toEqual(expectedQuote);
    expect(customerQuote.quote.items).toEqual([
      { type: "cowork", tier: "profi", amount: money(55_000) },
      { type: "coffee", amount: money(0) },
    ]);
    expect(customerQuote.quote.payment.expectedPrice).toEqual(money(55_000));

    const payment = await runWithDiscounts(
      Effect.gen(function* () {
        const pricing = yield* coworkCheckoutPricing;
        return yield* pricing.affirmForPayment({
          reservation: profiOrder,
          locale: "en-US",
          bookedAt,
          dotyposCustomerId,
          quote: customerQuote.quote,
          acceptedTotal: money(55_000),
        });
      }),
      DiscountServiceMock({ affirmDisplayedDiscounts })
    );

    expect(affirmDisplayedDiscounts).toHaveBeenCalledWith({
      product: { kind: "cowork", tier: "profi" },
      discountableSubtotal: money(55_000),
      firstServiceDate: profiOrder.date,
      lastServiceDate: profiOrder.date,
      dotyposCustomerId,
      locale: "en-US",
      bookedAt,
      submittedCode: undefined,
      displayedDiscountIds: [],
    });
    expect(payment.status).toBe("affirmed");
    expect(payment.priced.reservation).toBe(profiOrder);
    expect(payment.priced.commitment).toBe(commitment);
    expect(payment.priced.quote.fingerprint).toBe(
      customerQuote.quote.fingerprint
    );
    expect(payment.priced.quote.payment.expectedPrice).toEqual(money(55_000));
  });

  test("prices workstation presence from the advertised reserved-desk selection", async () => {
    const reservedDeskQuote = discountAdvertisementQuoteCodec.make({
      product: { kind: "cowork", tier: "reserved-desk" },
      discountableSubtotal: money(41_000),
      discounts: [],
      totalDiscount: money(0),
      discountedSubtotal: money(41_000),
    });
    const discoverAdvertisedDiscounts = mock(() =>
      Effect.succeed({ quote: reservedDeskQuote, complete: true })
    );
    const withMonitor = getCoworkAdvertisedPriceReservation({
      entryTier: "reserved-desk",
      coffee: true,
      date: "2099-07-30",
      monitorOption: "2x27-qhd",
    });
    const withOtherMonitor = getCoworkAdvertisedPriceReservation({
      entryTier: "reserved-desk",
      coffee: true,
      date: "2099-07-30",
      monitorOption: "2x32-4k",
    });
    const withoutMonitor = getCoworkAdvertisedPriceReservation({
      entryTier: "reserved-desk",
      coffee: true,
      date: "2099-07-30",
    });

    expect(withMonitor.details).toMatchObject({ workstation: true });
    expect(withoutMonitor.details).toMatchObject({ workstation: false });

    const quoteFor = (advertised: typeof withMonitor) =>
      runWithDiscounts(
        Effect.gen(function* () {
          const pricing = yield* coworkCheckoutPricing;
          return yield* pricing.quoteAdvertisement({
            reservation: advertised,
            locale: "en-US",
          });
        }),
        DiscountServiceMock({ discoverAdvertisedDiscounts })
      );

    const withWorkstation = await quoteFor(withMonitor);
    const withoutWorkstation = await quoteFor(withoutMonitor);
    const withOtherWorkstation = await quoteFor(withOtherMonitor);

    expect(discoverAdvertisedDiscounts).toHaveBeenCalledWith({
      product: { kind: "cowork", tier: "reserved-desk" },
      discountableSubtotal: money(41_000),
      firstServiceDate: "2099-07-30",
      lastServiceDate: "2099-07-30",
      locale: "en-US",
      bookedAt: expect.any(Temporal.Instant),
    });
    expect(withWorkstation.quote.items).toEqual([
      { type: "cowork", tier: "reserved-desk", amount: money(41_000) },
      { type: "workstation", amount: money(12_000) },
    ]);
    expect(withWorkstation.quote.payment.expectedPrice).toEqual(money(53_000));
    expect(withoutWorkstation.quote.items).toEqual([
      { type: "cowork", tier: "reserved-desk", amount: money(41_000) },
    ]);
    expect(withoutWorkstation.quote.payment.expectedPrice).toEqual(
      money(41_000)
    );
    // The chosen monitor model never changes the advertised quote or its
    // fingerprint; only workstation presence prices the add-on.
    expect(withOtherWorkstation.quote).toEqual(withWorkstation.quote);
  });
});

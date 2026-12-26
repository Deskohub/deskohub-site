import "@/shared/testing/workspace-test-env";

import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { DotyposCustomerIdSchema } from "@deskohub/dotypos";
import { testEmailAddress } from "@deskohub/test-email";
import { repriceEntryPackPurchase } from "@deskohub/workspace-backend/features/passes/backend/entry-pack-purchase";
import {
  makeUnlimitedDraftProvider,
  unlimitedPurchaseTestLayer,
} from "@deskohub/workspace-backend/features/passes/backend/unlimited-pass-purchase.test-utils";
import { DiscountProviderError } from "@deskohub/workspace-domain/features/discounts/discount-provider-error";
import { PromotionCodeUnavailableError } from "@deskohub/workspace-domain/features/discounts/promotion-code-unavailable";
import { Effect, Layer } from "effect";
import { WorkspaceDatabase } from "@/db/database.service";
import { customerAccounts } from "@/db/schema";
import { CustomerAccountContactService } from "@/features/account/backend/customer-account-contact.service";
import { customerAccountIdSchema } from "@/features/account/customer-account";
import { calculateDiscounts } from "@/features/discounts/calculator";
import { canonicalPromotionCodeSchema } from "@/features/discounts/contracts";
import { DiscountService } from "@/features/discounts/discount.service";
import { deriveOpaqueDiscountId } from "@/features/discounts/opaque-discount-id";
import type { DiscountCandidate } from "@/features/discounts/provider";
import { type OrderId, orderIdSchema } from "@/features/order";
import { getCurrentWorkspaceDate } from "@/features/reservation/reservation-date";
import { currencyCZK } from "@/shared/money/currencies";
import {
  createWorkspacePostgresSuiteDatabase,
  requireTestDatabase,
  type WorkspacePostgresSuiteDatabase,
} from "@/shared/testing/workspace-postgres-test-database.test-utils";
import { plainDateStringSchema } from "@/shared/utils/temporal";
import { beginPurchase } from "./customer-pass-purchase";
import { passCheckoutTestServices } from "./pass-checkout.test-utils";

let database: WorkspacePostgresSuiteDatabase | null;
beforeAll(async () => {
  database = await createWorkspacePostgresSuiteDatabase("carried_code");
});
afterAll(async () => {
  await database?.close();
});

const it = test.skipIf(!process.env.WORKSPACE_TEST_DATABASE_URL);
const code = canonicalPromotionCodeSchema.make("CARRIED10");
/** One Dotypos for the whole database, with a desk for every buyer. */
const provider = makeUnlimitedDraftProvider(
  Array.from({ length: 30 }, (_, desk) => String(desk + 1))
);
const newOrderId = () => orderIdSchema.make(crypto.randomUUID());
const startIn = (days: number) =>
  plainDateStringSchema.make(
    getCurrentWorkspaceDate().add({ days }).toString()
  );

const candidate: DiscountCandidate = {
  discount: {
    id: deriveOpaqueDiscountId({
      providerNamespace: "database-code",
      providerReference: "synthetic-code",
    }),
    label: "Synthetic code",
    adjustment: { kind: "fixed", amount: currencyCZK(10_000) },
  },
  provenance: {
    providerNamespace: "database-code",
    providerReference: "synthetic-code",
  },
};

type CodeAnswer = "valid" | "unavailable" | "unreachable";

/** A signed-in buyer, and what the discount service says about any code. */
const makeBuyer = async () => {
  const accountId = customerAccountIdSchema.make(crypto.randomUUID());
  const email = testEmailAddress(`carried-code-${accountId}`);
  const testDatabase = requireTestDatabase(database);
  let answer: CodeAnswer = "valid";
  const services = Layer.mergeAll(
    unlimitedPurchaseTestLayer({
      testDatabase,
      accountId,
      email,
      dotypos: provider.service,
    }),
    passCheckoutTestServices(Effect.succeed(true)),
    Layer.mock(CustomerAccountContactService, {
      linkedContact: () =>
        Effect.succeed({
          accountId,
          dotyposCustomerId: DotyposCustomerIdSchema.make("123"),
          email,
          name: "Fixture Buyer",
          phone: null,
        }),
    }),
    Layer.mock(DiscountService, {
      quote: (input) =>
        calculateDiscounts({ ...input, candidates: [] }).pipe(
          Effect.map(({ quote }) => quote)
        ),
      applyDiscountCode: ({ baseQuote }) =>
        Effect.gen(function* () {
          if (answer === "unavailable")
            return yield* new PromotionCodeUnavailableError({
              reason: "product_ineligible",
              message: "Synthetic refusal.",
            });
          if (answer === "unreachable")
            return yield* new DiscountProviderError({
              reason: "provider_failure",
              message: "Synthetic outage.",
            });
          const { quote } = yield* calculateDiscounts({
            product: baseQuote.product,
            discountableSubtotal: baseQuote.discountableSubtotal,
            candidates: [candidate],
          });
          const [application] = quote.discounts;
          if (!application) throw new Error("Expected the code's discount");
          return { quote, application };
        }),
    })
  );
  await Effect.runPromise(
    Effect.flatMap(WorkspaceDatabase, ({ db }) =>
      db.insert(customerAccounts).values({ id: accountId })
    ).pipe(Effect.provide(testDatabase.layer))
  );
  type Begin = Parameters<typeof beginPurchase>[0];
  return {
    codesAre: (next: CodeAnswer) => {
      answer = next;
    },
    begin: (product: Begin["product"], input: Partial<Begin> = {}) =>
      Effect.runPromise(
        beginPurchase({
          orderId: newOrderId(),
          locale: "en-US",
          product,
          ...input,
        }).pipe(Effect.provide(services))
      ),
    /** Pay's code field: adds the code, or removes it when none is given. */
    submitCode: async (
      order: Effect.Success<ReturnType<typeof beginPurchase>>,
      submittedCode?: typeof code
    ) => {
      const result = await Effect.runPromise(
        repriceEntryPackPurchase({
          orderId: order.orderId,
          productKind: order.product.kind,
          displayedPriceFingerprint: order.price.fingerprint,
          ...(submittedCode && { submittedCode }),
        }).pipe(Effect.provide(services))
      );
      expect(result.status).toBe("ready");
      return result.quote;
    },
  };
};
const desk = (days: number) =>
  ({
    kind: "unlimited",
    selection: { tier: "reserved-desk", startDate: startIn(days) },
  }) as const;
const pack = (size: 5 | 10) =>
  ({ kind: "entry-pack", tier: "open-space", size }) as const;

/** Each product, first as ordered and then as changed from Pay. */
const products = [
  { name: "Unlimited pass", from: desk(2), to: desk(40) },
  { name: "Entry pack", from: pack(5), to: pack(10) },
];

describe.each(products)("the $name that replaces another", ({ from, to }) => {
  it("is priced with the replaced order's code before paying", async () => {
    const buyer = await makeBuyer();
    const first = await buyer.begin(from);
    await buyer.submitCode(first, code);
    const next = await buyer.begin(to, { discountCodeOrderId: first.orderId });
    expect(next.price).toMatchObject({ appliedDiscountCode: code });
    expect(next.price.total.value).toBe(next.price.subtotal.value - 10_000);
    expect(next.price).not.toHaveProperty("unappliedDiscountCode");
  });

  it.each([
    { answer: "unavailable", reason: "unavailable" },
    { answer: "unreachable", reason: "not-checked" },
  ] as const)(
    "keeps a code that is $answer, at full price, with the reason",
    async ({ answer, reason }) => {
      const buyer = await makeBuyer();
      const first = await buyer.begin(from);
      await buyer.submitCode(first, code);
      buyer.codesAre(answer);
      const orderId = newOrderId();
      const change = { orderId, discountCodeOrderId: first.orderId };
      const next = await buyer.begin(to, change);
      expect(next.price).toMatchObject({
        unappliedDiscountCode: { code, reason },
      });
      expect(next.price).not.toHaveProperty("appliedDiscountCode");
      expect(next.price.total).toEqual(next.price.subtotal);
      // Opening the order again, after sign-in or a reload, still says so.
      expect((await buyer.begin(to, change)).price).toEqual(next.price);

      // The code survives another change, and applies once it is valid.
      buyer.codesAre("valid");
      const last = await buyer.begin(from, {
        discountCodeOrderId: next.orderId,
      });
      expect(last.price).toMatchObject({ appliedDiscountCode: code });
    }
  );

  it("forgets a code the buyer removed", async () => {
    const buyer = await makeBuyer();
    const first = await buyer.begin(from);
    await buyer.submitCode(first, code);
    buyer.codesAre("unavailable");
    const second = await buyer.begin(to, {
      discountCodeOrderId: first.orderId,
    });
    expect(await buyer.submitCode(second)).not.toHaveProperty(
      "unappliedDiscountCode"
    );
    const third = await buyer.begin(from, {
      discountCodeOrderId: second.orderId,
    });
    expect(third.price).not.toHaveProperty("unappliedDiscountCode");
    expect(third.price).not.toHaveProperty("appliedDiscountCode");
  });

  it("never takes the code of another customer's order", async () => {
    const [owner, buyer] = [await makeBuyer(), await makeBuyer()];
    const owned = await owner.begin(from);
    await owner.submitCode(owned, code);
    const { price } = await buyer.begin(to, {
      discountCodeOrderId: owned.orderId,
    });
    expect(price).not.toHaveProperty("appliedDiscountCode");
    expect(price).not.toHaveProperty("unappliedDiscountCode");
    expect(price.total).toEqual(price.subtotal);
  });
});

it("an Unlimited pass takes the code from the order a released app or an agent replaces", async () => {
  const buyer = await makeBuyer();
  const first = await buyer.begin(desk(2));
  await buyer.submitCode(first, code);
  const { price } = await buyer.begin(desk(40), {
    supersedeOrderId: first.orderId,
  });
  expect(price).toMatchObject({ appliedDiscountCode: code });
});

it("an Unlimited pass passes over a replaced order that was never recorded", async () => {
  const buyer = await makeBuyer();
  const first = await buyer.begin(desk(2));
  await buyer.submitCode(first, code);
  const neverRecorded: OrderId = newOrderId();
  const { price } = await buyer.begin(desk(40), {
    supersedeOrderId: first.orderId,
    discountCodeOrderId: neverRecorded,
  });
  expect(price).toMatchObject({ appliedDiscountCode: code });
});

it("a new purchase that replaces nothing has no code", async () => {
  const buyer = await makeBuyer();
  const first = await buyer.begin(pack(5));
  await buyer.submitCode(first, code);
  const { price } = await buyer.begin(pack(10));
  expect(price).not.toHaveProperty("appliedDiscountCode");
  expect(price).not.toHaveProperty("unappliedDiscountCode");
});

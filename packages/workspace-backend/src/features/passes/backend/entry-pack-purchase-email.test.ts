import { expect, test } from "bun:test";
import assert from "node:assert/strict";
import {
  EmailConfigTag,
  EmailDeliveryIdSchema,
  type EmailMessage,
  EmailServiceTag,
} from "@deskohub/email";
import * as m from "@deskohub/i18n/paraglide/messages";
import { testEmailAddress } from "@deskohub/test-email";
import { customerAccountIdSchema } from "@deskohub/workspace-domain/features/account/customer-account";
import { paymentAttemptIdSchema } from "@deskohub/workspace-domain/features/checkout/checkout-identifiers";
import { orderIdSchema } from "@deskohub/workspace-domain/features/order/order";
import { passPurchaseQuoteCodec } from "@deskohub/workspace-domain/features/passes/pass-purchase-quote";
import { unlimitedAccessTokenQueryParam } from "@deskohub/workspace-domain/features/passes/unlimited-access";
import { moneyCodec } from "@deskohub/workspace-domain/shared/money/money";
import { plainDateStringSchema } from "@deskohub/workspace-domain/shared/utils/temporal";
import { ConfigProvider, Effect, Layer, Schema } from "effect";
import type { passPurchases } from "../../../db/schema";
import { sendEntryPackPurchaseEmail } from "./entry-pack-purchase-email";
import {
  exchangeUnlimitedAccessToken,
  openUnlimitedAccessCookie,
} from "./unlimited-access-capability";

const testConfig = ConfigProvider.layer(
  ConfigProvider.fromUnknown({
    VERCEL_ENV: "development",
    WORKSPACE_PUBLIC_ORIGIN: "http://localhost:3000",
    RESERVATION_ACCESS_TOKEN_SECRET: "synthetic-reservation-access-secret",
  })
);

test("emails the holder capability for a self-purchase and buyer status for a gift", async () => {
  const buyerAccountId = customerAccountIdSchema.make("synthetic-pass-buyer");
  const giftHolder = customerAccountIdSchema.make("synthetic-gift-holder");
  const id = orderIdSchema.make("01900000-0000-7000-8000-000000000014");
  const paidAt = Temporal.Instant.from("2030-03-30T12:00:00Z");
  const subtotal = Schema.decodeUnknownSync(moneyCodec)({
    value: 350000,
    exponent: 2,
    currency: "CZK",
  });
  const purchase: typeof passPurchases.$inferSelect = {
    id,
    product: "unlimited",
    tier: "open-space",
    buyerAccountId,
    holderAccountId: buyerAccountId,
    entryCount: null,
    unlimitedCoffee: false,
    unlimitedMonitorOption: null,
    holdsExpireAt: null,
    status: "active",
    validFrom: plainDateStringSchema.make("2030-03-31"),
    validUntil: plainDateStringSchema.make("2030-04-30"),
    accessEndsOn: null,
    buyerConfirmationDeliveredAt: null,
    quote: {
      product: { kind: "unlimited", tier: "open-space" },
      discountableSubtotal: subtotal,
      discounts: [],
      totalDiscount: { ...subtotal, value: 0 },
      discountedSubtotal: subtotal,
    },
    locale: "en-US",
    createdAt: paidAt,
    giftIssuedAt: null,
    giftClaimedAt: null,
    autoRenew: false,
    holderVersion: 0,
    renewsPassId: null,
  };
  const quote = Schema.decodeSync(passPurchaseQuoteCodec)(purchase.quote);

  const renderConfirmation = async (
    holderAccountId: typeof buyerAccountId,
    earlyStartRequested = true
  ) => {
    const gift = holderAccountId !== buyerAccountId;
    const messages: EmailMessage[] = [];
    await Effect.runPromise(
      sendEntryPackPurchaseEmail({
        purchase: { ...purchase, holderAccountId },
        price: { quote },
        paidAt,
        paymentAttemptId: paymentAttemptIdSchema.make(
          "synthetic-payment-attempt"
        ),
        buyer: { email: testEmailAddress("pass-buyer") },
        holderEmail: gift ? testEmailAddress("pass-gift-holder") : null,
        gift,
        invitationSent: gift,
        invoiceRequested: false,
        earlyStartRequested,
      }).pipe(
        Effect.provide(
          Layer.mergeAll(
            testConfig,
            Layer.succeed(EmailConfigTag, {
              defaultFrom: { email: testEmailAddress("pass-sender") },
            }),
            Layer.mock(EmailServiceTag, {
              send: (message) =>
                Effect.sync(() => {
                  messages.push(message);
                  return {
                    id: EmailDeliveryIdSchema.make("synthetic-delivery"),
                    status: "sent" as const,
                    provider: "fixture",
                    timestamp: new Date(paidAt.epochMilliseconds),
                  };
                }),
            })
          )
        )
      )
    );
    expect(messages).toHaveLength(1);
    const [message] = messages;
    assert(message);
    return message;
  };

  const self = await renderConfirmation(buyerAccountId);
  const accessPath = `/en-US/reservation/access/${id}`;
  const hrefs = [...(self.html ?? "").matchAll(/href="([^"]+)"/g)].flatMap(
    (match) => (match[1] ? [match[1]] : [])
  );
  const href = hrefs.find((candidate) => candidate.includes(accessPath));
  assert(href);
  const url = new URL(href.replaceAll("&amp;", "&"));
  expect(url.pathname).toBe(accessPath);
  const token = url.searchParams.get(unlimitedAccessTokenQueryParam);
  assert(token);
  let now = paidAt.epochMilliseconds;
  const clock = { now: () => now };
  const cookie = await Effect.runPromise(
    exchangeUnlimitedAccessToken(
      { token, orderId: id, locale: purchase.locale },
      clock
    ).pipe(Effect.provide(testConfig))
  );
  const allowsHolder = await Effect.runPromise(
    openUnlimitedAccessCookie(id, cookie.value, clock).pipe(
      Effect.provide(testConfig)
    )
  );
  expect(allowsHolder(buyerAccountId)).toBe(true);
  expect(allowsHolder(giftHolder)).toBe(false);
  now += cookie.maxAge * 1000 - 1;
  expect(allowsHolder(buyerAccountId)).toBe(true);
  now += 1;
  expect(allowsHolder(buyerAccountId)).toBe(false);
  expect(self.sensitiveContent).toBe(true);

  const retry = await renderConfirmation(buyerAccountId);
  expect(retry.idempotencyKey).toBe(self.idempotencyKey);
  expect(retry.html?.includes(href)).toBe(true);
  const earlyStart = m.unlimitedPassEmailEarlyStart({}, { locale: "en-US" });
  expect(self.text).toContain(earlyStart);
  const withoutEarlyStart = await renderConfirmation(buyerAccountId, false);
  expect(withoutEarlyStart.text).not.toContain(earlyStart);
  const gift = await renderConfirmation(giftHolder);
  expect(gift.html).toContain(`/en-US/reservation/status/${id}`);
  expect(gift.html).not.toContain(accessPath);
});

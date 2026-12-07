import { expect, test } from "bun:test";
import { supportedLocales } from "@deskohub/i18n/locale-registry";
import { discountAdminMutationSchema } from "@deskohub/workspace-domain/features/discounts/admin/contracts";
import {
  workspaceCacheTag,
  workspaceCacheTags,
} from "@deskohub/workspace-rpc/cache-tags";
import { Effect, Layer, Schema } from "effect";
import {
  QueueMessageSendError,
  type QueuePublication,
  QueuePublisher,
} from "../../../shared/backend/queue/queue-publisher";
import { cacheInvalidationTopic } from "../../../shared/frontend-invalidation-queue";
import { DiscountCacheInvalidationSettlement } from "./discount-cache-invalidation-settlement";
import { DiscountMutationSettlement } from "./discount-operations.service";

const decodeMutation = Schema.decodeSync(discountAdminMutationSchema);

const settle = async (
  input: typeof discountAdminMutationSchema.Encoded,
  fail = false
) => {
  const published: QueuePublication[] = [];
  const publisher = Layer.succeed(QueuePublisher, {
    publish: (publication) =>
      fail
        ? Effect.fail(new QueueMessageSendError({ topic: publication.topic }))
        : Effect.sync(() => {
            published.push(publication);
            return "published" as const;
          }),
  });
  await Effect.runPromise(
    Effect.flatMap(DiscountMutationSettlement, (settlement) =>
      settlement.start(decodeMutation(input))
    ).pipe(
      Effect.provide(
        DiscountCacheInvalidationSettlement.pipe(Layer.provide(publisher))
      )
    )
  );
  return published;
};

test("a calendar-source change publishes the calendar discount tag", async () => {
  const published = await settle({
    kind: "delete-discount",
    id: "01980000-0000-7000-8000-000000000003",
  });
  expect(published).toHaveLength(1);
  expect(published[0]?.topic).toBe(cacheInvalidationTopic);
  expect(published[0]?.message).toEqual({
    tags: [workspaceCacheTag(workspaceCacheTags.calendarDiscounts)],
  });
});

test("a customer voucher publishes its customer page in every locale", async () => {
  const published = await settle({
    kind: "create-customer-voucher",
    voucher: {
      customerId: "dotypos-customer-4217",
      code: "CREDIT500",
      enabled: true,
      validFrom: null,
      validUntil: null,
      credit: { value: 50_000, exponent: 2, currency: "CZK" },
    },
  });
  expect(published.map((publication) => publication.message)).toEqual([
    {
      paths: supportedLocales.map(
        (locale) => `/${locale}/admin/customers/dotypos-customer-4217`
      ),
    },
  ]);
});

test("a mutation that makes nothing stale publishes nothing", async () => {
  const published = await settle({
    kind: "delete-voucher",
    id: "01980000-0000-7000-8000-000000000003",
  });
  expect(published).toEqual([]);
});

test("a failed publish never fails the mutation's settlement", async () => {
  await settle(
    { kind: "delete-discount", id: "01980000-0000-7000-8000-000000000003" },
    true
  );
});

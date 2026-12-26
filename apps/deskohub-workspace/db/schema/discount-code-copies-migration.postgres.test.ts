import "@/shared/testing/workspace-test-env";

import { afterAll, describe, expect, test } from "bun:test";
import assert from "node:assert/strict";
import {
  DotyposCloudIdSchema,
  DotyposCustomerIdSchema,
} from "@deskohub/dotypos";
import { DotyposServiceMock } from "@deskohub/dotypos/backend/service.mock";
import { GoogleCalendarServiceMock } from "@deskohub/google-calendar/backend/service.mock";
import {
  AdministrationDiscountCodeCreateInput,
  AdministrationDiscountCodeUpdateInput,
} from "@deskohub/workspace-admin-api";
import { WorkspaceDatabase } from "@deskohub/workspace-backend/db/database.service";
import { DiscountAdministration } from "@deskohub/workspace-backend/features/discounts/admin/discount-administration.service";
import {
  disableDiscountCode,
  insertGeneratedDiscountCode,
} from "@deskohub/workspace-backend/features/discounts/discount-code-issuance";
import { PromotionCodeRepository } from "@deskohub/workspace-backend/features/discounts/promotion-code.repository";
import { Effect, Layer, Option, Schema } from "effect";
import {
  canonicalPromotionCodeSchema,
  storedDiscountIdSchema,
} from "@/features/discounts/persistence-contracts";
import {
  CalendarResourceConfig,
  salesCalendarIdSchema,
  workspaceLimitationsCalendarIdSchema,
} from "@/shared/backend/config/calendar-resource.config";
import {
  createWorkspacePostgresSuiteDatabase,
  type WorkspacePostgresTestDatabase,
} from "@/shared/testing/workspace-postgres-test-database.test-utils";

const synchronized = await createWorkspacePostgresSuiteDatabase(
  "discount_code_copies"
);
const withoutCopies = await createWorkspacePostgresSuiteDatabase(
  "discount_code_no_copies"
);
await withoutCopies?.pool.query(`
  drop function sync_discount_code_to_promotion() cascade;
  drop function sync_promotion_to_discount_code() cascade;
  drop function delete_discount_promotion() cascade;
  drop function sync_legacy_discount_code_customer() cascade;
  drop function sync_promotion_discount_code_customer() cascade;
  drop table discount_code_customers;
  alter table discount_codes
    drop column code,
    drop column enabled,
    drop column valid_from,
    drop column valid_until,
    drop column updated_at;
`);

afterAll(async () => {
  await Promise.all([synchronized?.close(), withoutCopies?.close()]);
});

const discountId = storedDiscountIdSchema.make(
  "6f0c5a1e-8f0b-4c39-9a53-0f5b7a5f6d11"
);
const customerA = DotyposCustomerIdSchema.make("900000001");
const customerB = DotyposCustomerIdSchema.make("900000002");

const seedDiscount = (database: WorkspacePostgresTestDatabase) =>
  database.pool.query(
    "insert into discounts (id, labels, percentage_basis_points) values ($1, $2, 1000) on conflict do nothing",
    [discountId, { "cs-CZ": "Synthetic", "en-US": "Synthetic" }]
  );

/** Creates, edits, restricts and issues codes as this release does. */
const useDiscountCodes = (database: WorkspacePostgresTestDatabase) =>
  Effect.runPromise(
    Effect.gen(function* () {
      const administration = yield* DiscountAdministration;
      const promotions = yield* PromotionCodeRepository;
      const { transaction } = yield* WorkspaceDatabase;
      const input = {
        code: "COPIES_CREATED",
        enabled: true,
        validFrom: null,
        validUntil: null,
        maxUses: 3,
        maxUsesPerCustomer: 1,
      };
      const codeId = yield* administration.createCode(
        Schema.decodeUnknownSync(AdministrationDiscountCodeCreateInput)({
          code: input,
          discount: { kind: "existing", discountId },
        })
      );
      yield* administration.updateCode(
        Schema.decodeUnknownSync(AdministrationDiscountCodeUpdateInput)({
          ...input,
          id: codeId,
          discountId,
          code: "COPIES_EDITED",
          validUntil: "2099-01-01T00:00:00Z",
        })
      );
      yield* administration.addCodeCustomer({ codeId, customerId: customerA });
      yield* administration.addCodeCustomer({ codeId, customerId: customerB });
      yield* administration.removeCodeCustomer({
        codeId,
        customerId: customerA,
      });
      const issued = yield* transaction(
        insertGeneratedDiscountCode({
          discountId,
          enabled: true,
          validFrom: null,
          validUntil: null,
          serviceDateFrom: null,
          serviceDateUntil: null,
          maxUses: 1,
          maxUsesPerCustomer: 1,
          audience: [customerA],
        })
      );
      const beforeDisabling = yield* promotions.findByCode({
        code: issued.code,
      });
      const disabled = yield* transaction(disableDiscountCode(issued.code));
      const removedCodeId = yield* administration.createCode(
        Schema.decodeUnknownSync(AdministrationDiscountCodeCreateInput)({
          code: { ...input, code: "COPIES_REMOVED" },
          discount: { kind: "existing", discountId },
        })
      );
      yield* administration.deleteCode({ id: removedCodeId });
      return {
        edited: (yield* administration.loadCodeDetail({ codeId })).code,
        replacedValue: yield* promotions.findByCode({
          code: canonicalPromotionCodeSchema.make("COPIES_CREATED"),
        }),
        issued,
        beforeDisabling,
        disabled,
        afterDisabling: yield* promotions.findByCode({ code: issued.code }),
        audience: yield* promotions.loadDiscountCodeAvailability({
          promotionCodeId: issued.promotionCodeId,
          codeId: issued.id,
          dotyposCustomerId: customerB,
        }),
      };
    }).pipe(
      Effect.provide(
        Layer.mergeAll(
          PromotionCodeRepository.Default,
          DiscountAdministration.Default
        ).pipe(
          Layer.provideMerge(
            Layer.mergeAll(
              database.layer,
              GoogleCalendarServiceMock({}),
              DotyposServiceMock({
                getCustomersByIds: () => Effect.succeed(new Map()),
                getCustomer: (id) =>
                  Effect.succeed(
                    Option.some({
                      id,
                      _cloudId: DotyposCloudIdSchema.make("synthetic-cloud"),
                      points: null,
                      flags: "0",
                      display: true,
                      deleted: false,
                    })
                  ),
              }),
              Layer.succeed(CalendarResourceConfig, {
                salesCalendarId: salesCalendarIdSchema.make("sales"),
                workspaceLimitationsCalendarId:
                  workspaceLimitationsCalendarIdSchema.make("limitations"),
              })
            )
          )
        )
      )
    )
  );

const expectCodesInUse = (
  result: Awaited<ReturnType<typeof useDiscountCodes>>
) => {
  expect(result.edited).toMatchObject({
    code: "COPIES_EDITED",
    maxUses: 3,
    audienceCustomerIds: [customerB],
  });
  expect(Option.isNone(result.replacedValue)).toBe(true);
  expect(Option.getOrThrow(result.beforeDisabling)).toMatchObject({
    enabled: true,
  });
  expect(result.disabled).toBe(true);
  expect(Option.getOrThrow(result.afterDisabling)).toMatchObject({
    enabled: false,
  });
  expect(result.audience).toMatchObject({
    allowlistSize: 1,
    customerAllowed: false,
  });
};

/** Discount codes whose copies differ from their promotion or its customers. */
const differingCopies = async (database: WorkspacePostgresTestDatabase) =>
  (
    await database.pool.query<{ codes: number; customers: number }>(`
      select
        (select count(*)::int from discount_codes d
           left join promotion_codes p on p.id = d.promotion_code_id
          where (d.code, d.enabled, d.valid_from, d.valid_until, d.updated_at)
            is distinct from (p.code, p.enabled, p.valid_from, p.valid_until, p.updated_at)) as codes,
        (select count(*)::int from (
            select d.promotion_code_id, c.dotypos_customer_id
              from discount_code_customers c join discount_codes d on d.id = c.code_id
          ) copied full join (
            select c.promotion_code_id, c.dotypos_customer_id
              from promotion_code_customers c join discount_codes d using (promotion_code_id)
          ) source using (promotion_code_id, dotypos_customer_id)
          where copied.dotypos_customer_id is null or source.dotypos_customer_id is null) as customers
    `)
  ).rows[0];

describe.skipIf(!synchronized || !withoutCopies)(
  "discount codes and their copies of the promotion",
  () => {
    assert(synchronized && withoutCopies);

    test("a release that leaves the copies out still gives earlier releases equal ones", async () => {
      await seedDiscount(synchronized);
      expectCodesInUse(await useDiscountCodes(synchronized));

      const { rows } = await synchronized.pool.query(
        "select d.code, d.enabled, d.valid_until is not null as expires, count(c.*)::int as customers from discount_codes d left join discount_code_customers c on c.code_id = d.id group by d.id"
      );
      expect(rows).toHaveLength(2);
      expect(rows).toEqual(
        expect.arrayContaining([
          {
            code: "COPIES_EDITED",
            enabled: true,
            expires: true,
            customers: 1,
          },
          expect.objectContaining({ enabled: false, customers: 1 }),
        ])
      );
      expect(await differingCopies(synchronized)).toEqual({
        codes: 0,
        customers: 0,
      });
    });

    test("an earlier release's writes to the copies still reach the promotion", async () => {
      await seedDiscount(synchronized);
      const { pool } = synchronized;
      await pool.query(
        "insert into discount_codes (id, promotion_code_id, code, enabled, discount_id) values ('copies-old', 'copies-old', 'COPIES_OLD', true, $1)",
        [discountId]
      );
      await pool.query(
        "insert into discount_code_customers (code_id, dotypos_customer_id) values ('copies-old', $1)",
        [customerA]
      );
      await pool.query(
        "update discount_codes set enabled = false, valid_until = '2099-01-01', updated_at = now() where id = 'copies-old'"
      );

      const { rows } = await pool.query(
        "select p.code, p.enabled, p.valid_until is not null as expires, c.dotypos_customer_id as customer from promotion_codes p left join promotion_code_customers c on c.promotion_code_id = p.id where p.id = 'copies-old'"
      );
      expect(rows).toEqual([
        {
          code: "COPIES_OLD",
          enabled: false,
          expires: true,
          customer: customerA,
        },
      ]);
      expect(await differingCopies(synchronized)).toEqual({
        codes: 0,
        customers: 0,
      });
    });

    test("a code without a promotion is refused", async () => {
      await seedDiscount(synchronized);
      await expect(
        synchronized.pool.query(
          "insert into discount_codes (id, promotion_code_id, discount_id) values ('copies-orphan', 'copies-orphan', $1)",
          [discountId]
        )
      ).rejects.toMatchObject({ code: "23502" });
    });

    test("codes are created, edited, issued and disabled once the copies are gone", async () => {
      await seedDiscount(withoutCopies);
      expectCodesInUse(await useDiscountCodes(withoutCopies));
    });
  }
);

import "@/shared/testing/workspace-test-env";

import { describe, expect, test } from "bun:test";
import assert from "node:assert/strict";
import { rm } from "node:fs/promises";
import {
  DotyposCloudIdSchema,
  type DotyposCustomerId,
  DotyposCustomerIdSchema,
} from "@deskohub/dotypos";
import { DotyposServiceMock } from "@deskohub/dotypos/backend/service.mock";
import { GoogleCalendarServiceMock } from "@deskohub/google-calendar/backend/service.mock";
import {
  AdministrationDiscountCodeCreateInput,
  AdministrationDiscountCodeUpdateInput,
} from "@deskohub/workspace-admin-api";
import { WorkspaceDatabase } from "@deskohub/workspace-backend/db/database.service";
import {
  discountApplications,
  paymentAttempts,
} from "@deskohub/workspace-backend/db/schema";
import { DiscountAdministration } from "@deskohub/workspace-backend/features/discounts/admin/discount-administration.service";
import {
  disableDiscountCode,
  insertGeneratedDiscountCode,
} from "@deskohub/workspace-backend/features/discounts/discount-code-issuance";
import { PromotionClaims } from "@deskohub/workspace-backend/features/discounts/promotion-claims";
import { PromotionCodeRepository } from "@deskohub/workspace-backend/features/discounts/promotion-code.repository";
import { getPromotionTiming } from "@deskohub/workspace-domain/features/discounts/promotion-code";
import { drizzle } from "drizzle-orm/node-postgres";
import { migrate } from "drizzle-orm/node-postgres/migrator";
import { Effect, Layer, Option, Schema } from "effect";
import type { Pool } from "pg";
import type { AppliedDiscount } from "@/features/discounts/contracts";
import {
  canonicalPromotionCodeSchema,
  discountApplicationIdSchema,
  discountCodeIdSchema,
  promotionCodeIdSchema,
  storedDiscountIdSchema,
} from "@/features/discounts/persistence-contracts";
import {
  CalendarResourceConfig,
  salesCalendarIdSchema,
  workspaceLimitationsCalendarIdSchema,
} from "@/shared/backend/config/calendar-resource.config";
import {
  makeDatabaseClient,
  openDatabasePool,
} from "@/shared/testing/workspace-database-pool.test-utils";
import {
  fixtureReservationAuthorId,
  workspaceFixtures,
} from "@/shared/testing/workspace-fixtures.test-utils";
import {
  linkMigrationsBefore,
  withScratchDatabase,
  workspaceMigrationsFolder,
} from "../migration-scratch-database.test-utils";

const migration = "20270102114534_drop_discount_code_copies";
const testDatabaseUrl = process.env.WORKSPACE_TEST_DATABASE_URL;

const migrateTo = (pool: Pool, migrationsFolder: string) =>
  migrate(drizzle({ client: pool }), { migrationsFolder });

const discountId = storedDiscountIdSchema.make(
  "6f0c5a1e-8f0b-4c39-9a53-0f5b7a5f6d11"
);
const oldCodeId = discountCodeIdSchema.make(
  "7c3d9b12-3f4e-4a8b-9c21-1a2b3c4d5e6f"
);
const oldPromotionId = promotionCodeIdSchema.make(oldCodeId);
const liveCodeId = discountCodeIdSchema.make(
  "8d4e0c23-4a5f-4b9c-8d32-2b3c4d5e6f70"
);
const livePromotionId = promotionCodeIdSchema.make(liveCodeId);
const customerA = DotyposCustomerIdSchema.make("900000001");
const customerB = DotyposCustomerIdSchema.make("900000002");
const product = { kind: "cowork", tier: "basic" } as const;
const now = Temporal.Instant.from("2027-03-01T08:00:00Z");

const discountApplication: AppliedDiscount = {
  discount: {
    id: discountId,
    label: "Synthetic",
    adjustment: { kind: "percentage", basisPoints: 1000 },
    ...getPromotionTiming(Temporal.Instant.from("2099-01-01T00:00:00Z")),
  },
  subtotalBefore: { value: 35_000, exponent: 2, currency: "CZK" },
  amount: { value: 3_500, exponent: 2, currency: "CZK" },
  subtotalAfter: { value: 31_500, exponent: 2, currency: "CZK" },
};

const makeServiceLayer = (databaseLayer: Layer.Layer<WorkspaceDatabase>) =>
  Layer.mergeAll(
    PromotionCodeRepository.Default,
    DiscountAdministration.Default
  ).pipe(
    Layer.provideMerge(
      Layer.mergeAll(
        databaseLayer,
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
  );

describe.skipIf(!testDatabaseUrl)("discount code copies removal", () => {
  test("migrates old-style data, supports full lifecycle and leaves nothing dropped behind", async () => {
    if (!testDatabaseUrl) return;
    const earlier = await linkMigrationsBefore(migration);
    try {
      await withScratchDatabase(
        testDatabaseUrl,
        "discount_code_copies",
        async (pool) => {
          await migrateTo(pool, earlier);
          await pool.query(
            "insert into customer_accounts (id) values ($1) on conflict do nothing",
            [fixtureReservationAuthorId]
          );
          await pool.query(
            "insert into discounts (id, labels, percentage_basis_points) values ($1, $2, 1000)",
            [discountId, { "cs-CZ": "Synthetic", "en-US": "Synthetic" }]
          );
          await pool.query(
            "insert into discount_targets (discount_id, product_target) values ($1, $2::jsonb)",
            [discountId, JSON.stringify({ kind: "cowork" })]
          );

          // Seed one code in old-style copy tables and one as the previous release writes it.
          await pool.query(
            `insert into discount_codes
               (id, promotion_code_id, code, enabled, valid_until, discount_id, max_uses, max_uses_per_customer)
             values ($1, $2, 'OLD_RESTRICTED', true, '2099-01-01T00:00:00Z', $3, 3, 1)`,
            [oldCodeId, oldPromotionId, discountId]
          );
          await pool.query(
            "insert into discount_code_customers (code_id, dotypos_customer_id) values ($1, $2)",
            [oldCodeId, customerA]
          );
          await pool.query(
            `insert into promotion_codes (id, kind, code, enabled)
             values ($1, 'discount', 'LIVE_OPEN', true)`,
            [livePromotionId]
          );
          await pool.query(
            `insert into discount_codes (id, promotion_code_id, discount_id, max_uses)
             values ($1, $2, $3, 2)`,
            [liveCodeId, livePromotionId, discountId]
          );

          await migrateTo(pool, workspaceMigrationsFolder);

          const connectionString = pool.options.connectionString;
          assert(
            connectionString,
            "Expected scratch database connectionString"
          );
          const databasePool = await openDatabasePool({
            connectionString,
            maxConnections: 4,
          });
          try {
            const db = await Effect.runPromise(
              makeDatabaseClient(databasePool)
            );
            const databaseLayer = Layer.succeed(
              WorkspaceDatabase,
              WorkspaceDatabase.make(db)
            );
            const serviceLayer = makeServiceLayer(databaseLayer);

            const reserveAndRedeem = async (customer: DotyposCustomerId) => {
              const reservation = await Effect.runPromise(
                workspaceFixtures(db).reservation({
                  stage: { reservation: "held" },
                  customer,
                })
              );
              const [attempt] = await Effect.runPromise(
                db
                  .insert(paymentAttempts)
                  .values({
                    workspaceReservationId: reservation.id,
                    provider: "nexi",
                    providerOrderId: `order-${crypto.randomUUID()}`,
                    state: "created",
                    amountValue: discountApplication.subtotalAfter.value,
                    amountExponent: 2,
                    currency: "CZK",
                  })
                  .returning({ id: paymentAttempts.id })
              );
              assert(attempt);
              const [persisted] = await Effect.runPromise(
                db
                  .insert(discountApplications)
                  .values({
                    paymentAttemptId: attempt.id,
                    workspaceReservationId: reservation.id,
                    sequence: 0,
                    publicDiscountId: discountApplication.discount.id,
                    label: discountApplication.discount.label,
                    adjustment: discountApplication.discount.adjustment,
                    productIdentity: product,
                    subtotalBeforeValue:
                      discountApplication.subtotalBefore.value,
                    subtotalBeforeExponent: 2,
                    subtotalBeforeCurrency: "CZK",
                    appliedAmountValue: discountApplication.amount.value,
                    appliedAmountExponent: 2,
                    appliedAmountCurrency: "CZK",
                    subtotalAfterValue: discountApplication.subtotalAfter.value,
                    subtotalAfterExponent: 2,
                    subtotalAfterCurrency: "CZK",
                    provenance: {
                      providerNamespace: "test",
                      providerReference: "test",
                    },
                  })
                  .returning({ id: discountApplications.id })
              );
              assert(persisted);
              const applicationId = discountApplicationIdSchema.make(
                persisted.id
              );
              return Effect.runPromise(
                Effect.gen(function* () {
                  const { transaction } = yield* WorkspaceDatabase;
                  return yield* transaction(
                    Effect.gen(function* () {
                      yield* PromotionClaims.admit({
                        applicationId,
                        paymentAttemptId: attempt.id,
                        locale: "en-US",
                        reservationCustomerId: customer,
                        reservationExpiresAt: Temporal.Now.instant().add({
                          hours: 1,
                        }),
                        firstServiceDate: "2027-03-01",
                        claim: {
                          kind: "discount_code",
                          codeId: oldCodeId,
                          storedDiscountId: discountId,
                          dotyposCustomerId: customer,
                          product,
                        },
                        application: discountApplication,
                      });
                      yield* PromotionClaims.redeem({
                        paymentAttemptId: attempt.id,
                        redeemedAt: now,
                      });
                      return attempt.id;
                    })
                  );
                }).pipe(Effect.provide(databaseLayer), Effect.result)
              );
            };

            const lifecycle = await Effect.runPromise(
              Effect.gen(function* () {
                const administration = yield* DiscountAdministration;
                const promotions = yield* PromotionCodeRepository;
                const { transaction } = yield* WorkspaceDatabase;

                const oldDetail = (yield* administration.loadCodeDetail({
                  codeId: oldCodeId,
                })).code;
                const liveDetail = (yield* administration.loadCodeDetail({
                  codeId: liveCodeId,
                })).code;
                const oldAvailabilityForA =
                  yield* promotions.loadDiscountCodeAvailability({
                    promotionCodeId: oldPromotionId,
                    codeId: oldCodeId,
                    dotyposCustomerId: customerA,
                  });
                const oldAvailabilityForB =
                  yield* promotions.loadDiscountCodeAvailability({
                    promotionCodeId: oldPromotionId,
                    codeId: oldCodeId,
                    dotyposCustomerId: customerB,
                  });

                const input = {
                  code: "POST_DROP_CREATED",
                  enabled: true,
                  validFrom: null,
                  validUntil: null,
                  maxUses: 3,
                  maxUsesPerCustomer: 1,
                };
                const createdId = yield* administration.createCode(
                  Schema.decodeUnknownSync(
                    AdministrationDiscountCodeCreateInput
                  )({
                    code: input,
                    discount: { kind: "existing", discountId },
                  })
                );
                yield* administration.updateCode(
                  Schema.decodeUnknownSync(
                    AdministrationDiscountCodeUpdateInput
                  )({
                    ...input,
                    id: createdId,
                    discountId,
                    code: "POST_DROP_EDITED",
                    validUntil: "2099-01-01T00:00:00Z",
                  })
                );
                yield* administration.addCodeCustomer({
                  codeId: createdId,
                  customerId: customerA,
                });
                yield* administration.addCodeCustomer({
                  codeId: createdId,
                  customerId: customerB,
                });
                yield* administration.removeCodeCustomer({
                  codeId: createdId,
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
                const disabled = yield* transaction(
                  disableDiscountCode(issued.code)
                );
                const afterDisabling = yield* promotions.findByCode({
                  code: issued.code,
                });

                const removableId = yield* administration.createCode(
                  Schema.decodeUnknownSync(
                    AdministrationDiscountCodeCreateInput
                  )({
                    code: { ...input, code: "POST_DROP_REMOVED" },
                    discount: { kind: "existing", discountId },
                  })
                );
                yield* administration.deleteCode({ id: removableId });

                return {
                  oldDetail,
                  liveDetail,
                  oldAvailabilityForA,
                  oldAvailabilityForB,
                  edited: (yield* administration.loadCodeDetail({
                    codeId: createdId,
                  })).code,
                  replacedCode: yield* promotions.findByCode({
                    code: canonicalPromotionCodeSchema.make(
                      "POST_DROP_CREATED"
                    ),
                  }),
                  beforeDisabling,
                  disabled,
                  afterDisabling,
                  removedLookup: yield* promotions.findByCode({
                    code: canonicalPromotionCodeSchema.make(
                      "POST_DROP_REMOVED"
                    ),
                  }),
                };
              }).pipe(Effect.provide(serviceLayer))
            );

            expect(lifecycle.oldDetail).toMatchObject({
              code: "OLD_RESTRICTED",
              enabled: true,
              maxUses: 3,
              maxUsesPerCustomer: 1,
              audienceCustomerIds: [customerA],
            });
            expect(lifecycle.liveDetail).toMatchObject({
              code: "LIVE_OPEN",
              enabled: true,
              maxUses: 2,
              audienceCustomerIds: [],
            });
            expect(lifecycle.oldAvailabilityForA).toMatchObject({
              allowlistSize: 1,
              customerAllowed: true,
            });
            expect(lifecycle.oldAvailabilityForB).toMatchObject({
              allowlistSize: 1,
              customerAllowed: false,
            });
            expect(lifecycle.edited).toMatchObject({
              code: "POST_DROP_EDITED",
              maxUses: 3,
              audienceCustomerIds: [customerB],
            });
            expect(Option.isNone(lifecycle.replacedCode)).toBe(true);
            expect(Option.getOrThrow(lifecycle.beforeDisabling)).toMatchObject({
              enabled: true,
            });
            expect(lifecycle.disabled).toBe(true);
            expect(Option.getOrThrow(lifecycle.afterDisabling)).toMatchObject({
              enabled: false,
            });
            expect(Option.isNone(lifecycle.removedLookup)).toBe(true);

            // Ineligible customer is refused, eligible customer redeems once,
            // and per-customer limit blocks a second redemption.
            expect(await reserveAndRedeem(customerB)).toMatchObject({
              _tag: "Failure",
              failure: { reason: "customer_ineligible" },
            });
            const redeemed = await reserveAndRedeem(customerA);
            expect(redeemed._tag).toBe("Success");
            assert(redeemed._tag === "Success");
            const { rows: redemptions } = await pool.query<{
              readonly state: string;
            }>(
              "select state from discount_code_redemptions where payment_attempt_id = $1",
              [redeemed.success]
            );
            expect(redemptions).toEqual([{ state: "redeemed" }]);
            expect(await reserveAndRedeem(customerA)).toMatchObject({
              _tag: "Failure",
              failure: { reason: "usage_limit_reached" },
            });

            const { rows: leftovers } = await pool.query<{
              readonly name: string;
            }>(
              `select column_name as name from information_schema.columns
                 where table_schema = 'public'
                   and table_name = 'discount_codes'
                   and column_name in ('code', 'enabled', 'valid_from', 'valid_until', 'updated_at')
               union all
               select table_name from information_schema.tables
                 where table_schema = 'public'
                   and table_name = 'discount_code_customers'
               union all
               select indexname from pg_indexes
                 where schemaname = 'public'
                   and indexname = 'discount_codes_code_unique_idx'
               union all
               select conname from pg_constraint
                 where conrelid = 'discount_codes'::regclass
                   and conname in ('discount_codes_code_check', 'discount_codes_valid_window_check')
               union all
               select tgname from pg_trigger
                 where tgrelid in (
                     'discount_codes'::regclass,
                     'promotion_codes'::regclass,
                     'promotion_code_customers'::regclass
                   )
                   and not tgisinternal
               union all
               select proname from pg_proc
                 where proname in (
                   'sync_discount_code_to_promotion',
                   'sync_promotion_to_discount_code',
                   'delete_discount_promotion',
                   'sync_legacy_discount_code_customer',
                   'sync_promotion_discount_code_customer'
                 )`
            );
            expect(leftovers).toEqual([]);
          } finally {
            await databasePool.close();
          }
        }
      );
    } finally {
      await rm(earlier, { recursive: true, force: true });
    }
  });
});

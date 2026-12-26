import "@/shared/testing/workspace-test-env";

import { afterAll, describe, expect, test } from "bun:test";
import assert from "node:assert/strict";
import {
  DotyposCloudIdSchema,
  type DotyposCustomer,
  type DotyposCustomerId,
  DotyposCustomerIdSchema,
} from "@deskohub/dotypos";
import { DotyposServiceMock } from "@deskohub/dotypos/backend/service.mock";
import { GoogleCalendarServiceMock } from "@deskohub/google-calendar/backend/service.mock";
import {
  AdministrationCustomerDiscountCodeCreateInput,
  AdministrationCustomerVoucherCreateInput,
  AdministrationDiscountCodeCreateInput,
  AdministrationDiscountCodeUpdateInput,
  AdministrationDiscountDefinitionInput,
  AdministrationDiscountUpdateInput,
  AdministrationDotyposCustomerId,
  AdministrationVoucherCreateInput,
  AdministrationVoucherUpdateInput,
} from "@deskohub/workspace-admin-api";
import { DiscountAdministration } from "@deskohub/workspace-backend/features/discounts/admin/discount-administration.service";
import { recordedEndOf } from "@deskohub/workspace-backend/shared/testing/administration-action-log-fixtures";
import { eq } from "drizzle-orm";
import { Effect, Layer, Option, Schema } from "effect";
import { emailCampaignAutomations } from "@/db/schema";
import {
  type StoredDiscountId,
  storedDiscountIdSchema,
} from "@/features/discounts/persistence-contracts";
import type { WorkspaceProductTarget } from "@/features/discounts/product-target";
import { seedAutomationRun } from "@/features/email-campaigns/automation/backend/automation-steps.test-utils";
import {
  deleteAutomatedCampaigns,
  discountEmailDocumentFixture,
  seedAutomatedCampaign,
  seedAutomation,
  seedAutomationVersion,
  seedCampaignDiscount,
  seedPublishedEmail,
} from "@/features/email-campaigns/backend/email-campaigns.test-utils";
import type { CampaignId } from "@/features/email-campaigns/campaign-identifiers";
import {
  CalendarResourceConfig,
  salesCalendarIdSchema,
  workspaceLimitationsCalendarIdSchema,
} from "@/shared/backend/config/calendar-resource.config";
import { connectWorkspacePostgresTestDatabase } from "@/shared/testing/workspace-postgres-test-database.test-utils";
import type { CreateDiscountAdminInput } from "./contracts";

const testDatabase = await connectWorkspacePostgresTestDatabase();

const dotyposForExistingCustomers = DotyposServiceMock({
  // An empty audience batch falls back to individual reads.
  getCustomersByIds: () =>
    Effect.succeed(new Map<DotyposCustomerId, DotyposCustomer>()),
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
});

type UncheckedServiceDates = {
  readonly serviceDateFrom?: string | null;
  readonly serviceDateUntil?: string | null;
};

describe.skipIf(!testDatabase)(
  "DiscountAdministration conflicts on disposable Postgres",
  () => {
    if (!testDatabase) return;
    const labels: string[] = [];
    const codes: string[] = [];
    const campaignIds: CampaignId[] = [];
    const automationDiscountIds: StoredDiscountId[] = [];

    afterAll(async () => {
      await deleteAutomatedCampaigns(testDatabase.db, campaignIds);
      await testDatabase.pool.query(
        "delete from discounts where id = any($1)",
        [automationDiscountIds]
      );
      const discountIds =
        "select id from discounts where labels->>'en-US' = any($1)";
      await testDatabase.pool.query(
        `delete from promotion_codes where id in (select promotion_code_id from discount_codes where discount_id in (${discountIds}))`,
        [labels]
      );
      await testDatabase.pool.query(
        `delete from discount_product_targets where discount_id in (${discountIds})`,
        [labels]
      );
      await testDatabase.pool.query(
        "delete from promotion_codes where code = any($1)",
        [codes]
      );
      await testDatabase.pool.query(
        "delete from discounts where labels->>'en-US' = any($1)",
        [labels]
      );
    });

    const run = <A, E>(
      operation: (
        administration: typeof DiscountAdministration.Service
      ) => Effect.Effect<A, E>,
      dotypos = DotyposServiceMock({})
    ) =>
      Effect.runPromise(
        DiscountAdministration.pipe(
          Effect.flatMap(operation),
          Effect.provide(
            DiscountAdministration.Default.pipe(
              Layer.provide(
                Layer.mergeAll(
                  testDatabase.layer,
                  GoogleCalendarServiceMock({}),
                  dotypos,
                  Layer.succeed(CalendarResourceConfig, {
                    salesCalendarId: salesCalendarIdSchema.make("sales"),
                    workspaceLimitationsCalendarId:
                      workspaceLimitationsCalendarIdSchema.make("limitations"),
                  })
                )
              )
            )
          ),
          Effect.result
        )
      );

    const createDiscountCode = (code: string, label: string) =>
      run((administration) =>
        administration.createCode(
          Schema.decodeUnknownSync(AdministrationDiscountCodeCreateInput)({
            code: {
              code,
              enabled: true,
              validFrom: null,
              validUntil: null,
              maxUses: null,
            },
            discount: {
              kind: "new",
              discount: {
                labels: { "cs-CZ": label, "en-US": label },
                adjustment: { kind: "percentage", basisPoints: 1000 },
                products: [{ kind: "cowork" }],
              },
            },
          })
        )
      );

    const countDiscounts = async (label: string) =>
      (
        await testDatabase.pool.query(
          "select 1 from discounts where labels->>'en-US' = $1",
          [label]
        )
      ).rowCount;

    const uniqueSuffix = () =>
      crypto.randomUUID().replaceAll("-", "").slice(0, 12).toUpperCase();

    test("discount updates replace only the targets supported by the caller", async () => {
      const label = `Synthetic mixed discount ${uniqueSuffix()}`;
      labels.push(label);

      const result = await run(
        Effect.fn(function* (administration) {
          const definition = {
            labels: { "cs-CZ": label, "en-US": label },
            adjustment: { kind: "percentage", basisPoints: 1000 },
          } satisfies Pick<CreateDiscountAdminInput, "labels" | "adjustment">;
          const passTarget = {
            kind: "entry-pack",
            tier: "open-space",
            size: 10,
          } satisfies WorkspaceProductTarget;
          const id = yield* administration.createDiscount({
            ...definition,
            products: [{ kind: "office" }, { kind: "table" }, passTarget],
          });
          const readTargets = () =>
            administration
              .loadCodesPage()
              .pipe(
                Effect.map(
                  ({ discounts }) =>
                    discounts.find((discount) => discount.id === id)?.products
                )
              );
          yield* administration.updateDiscount(
            { id, ...definition, products: [{ kind: "meeting-room" }] },
            "reservations-before-team-table"
          );
          const afterLegacy = yield* readTargets();
          yield* administration.updateDiscount(
            { id, ...definition, products: [{ kind: "office" }] },
            "reservations"
          );
          const afterV1 = yield* readTargets();
          yield* administration.updateDiscount({
            id,
            ...definition,
            products: [{ kind: "cowork" }],
          });
          return {
            afterLegacy,
            afterV1,
            afterWorkspaceForm: yield* readTargets(),
          };
        })
      );

      if (result._tag === "Failure") throw result.failure;
      expect(result.success.afterLegacy).toHaveLength(3);
      expect(result.success.afterLegacy).toContainEqual({ kind: "table" });
      expect(result.success.afterLegacy).toContainEqual({
        kind: "meeting-room",
      });
      expect(result.success.afterLegacy).toContainEqual({
        kind: "entry-pack",
        tier: "open-space",
        size: 10,
      });
      expect(result.success.afterV1).toHaveLength(2);
      expect(result.success.afterV1).toContainEqual({ kind: "office" });
      expect(result.success.afterV1).toContainEqual({
        kind: "entry-pack",
        tier: "open-space",
        size: 10,
      });
      expect(result.success.afterWorkspaceForm).toEqual([{ kind: "cowork" }]);
    });

    test("rejects a duplicate promotion code and rolls back its new discount", async () => {
      const code = `SYNTHETIC_${uniqueSuffix()}`;
      const firstLabel = `Synthetic first ${code}`;
      const duplicateLabel = `Synthetic duplicate ${code}`;
      labels.push(firstLabel, duplicateLabel);

      expect(await createDiscountCode(code, firstLabel)).toMatchObject({
        _tag: "Success",
      });
      expect(await createDiscountCode(code, duplicateLabel)).toMatchObject({
        _tag: "Failure",
        failure: {
          _tag: "DiscountAdminConflictError",
          message: "A promotion code with this value already exists.",
        },
      });
      expect(await countDiscounts(duplicateLabel)).toBe(0);
    });

    test("rejects deleting a discount a code still references", async () => {
      const code = `SYNTHETIC_${uniqueSuffix()}`;
      const label = `Synthetic referenced ${code}`;
      labels.push(label);
      await createDiscountCode(code, label);
      const {
        rows: [discount],
      } = await testDatabase.pool.query<{ id: string }>(
        "select id from discounts where labels->>'en-US' = $1",
        [label]
      );
      const id = storedDiscountIdSchema.make(discount?.id ?? "");

      expect(
        await run((administration) => administration.deleteDiscount({ id }))
      ).toMatchObject({
        _tag: "Failure",
        failure: {
          _tag: "DiscountAdminConflictError",
          reason: "discount-referenced",
        },
      });
      expect(await countDiscounts(label)).toBe(1);
    });

    /**
     * A discount whose code an automated campaign's frozen email issues
     * (unless `referenced` is false), its automation in `state` and its
     * version with an optional run in `run` status.
     */
    const seedAutomationEmailDiscount = async (input: {
      readonly state: "draft" | "active" | "paused" | "archived";
      readonly run?: "active" | "ended";
      readonly referenced?: boolean;
    }) => {
      const { db } = testDatabase;
      const at = Temporal.Instant.from("2026-12-01T09:00:00Z");
      const discountId = await seedCampaignDiscount(db);
      automationDiscountIds.push(discountId);
      const fixture = discountEmailDocumentFixture(discountId);
      const email = await seedPublishedEmail(db, {
        document:
          input.referenced === false
            ? {
                ...fixture,
                translations: {
                  "cs-CZ": {
                    subject: [{ _tag: "Text", text: "Synthetic offer" }],
                    preheader: [],
                    texts: { body: [{ _tag: "Text", text: "No code" }] },
                  },
                },
              }
            : fixture,
      });
      const campaignId = await seedAutomatedCampaign(db, {
        purpose: "marketing",
        status: input.state,
        emailId: email.emailId,
      });
      campaignIds.push(campaignId);
      if (input.state === "draft") {
        await Effect.runPromise(
          db.insert(emailCampaignAutomations).values({
            campaignId,
            flow: { trigger: { _tag: "reservation-booked" }, steps: [] },
          })
        );
        return discountId;
      }
      const versionId = await seedAutomationVersion(db, {
        campaignId,
        purpose: "marketing",
        emailId: email.emailId,
        frozenEmailVersionId: email.versionId,
      });
      await seedAutomation(db, {
        campaignId,
        activeVersionId: versionId,
        acceptingSince: input.state === "active" ? at : null,
        pausedAt: input.state === "paused" ? at : null,
      });
      if (input.state === "archived") {
        await Effect.runPromise(
          db
            .update(emailCampaignAutomations)
            .set({ archivedAt: at })
            .where(eq(emailCampaignAutomations.campaignId, campaignId))
        );
      }
      if (input.run) {
        const runId = await seedAutomationRun(db, {
          campaignId,
          versionId,
          customerId: DotyposCustomerIdSchema.make(
            `synthetic-${crypto.randomUUID()}`
          ),
          stepId: "send",
          phase: "ready",
          stepEnteredAt: at,
          dueAt: at,
        });
        if (input.run === "ended") {
          await testDatabase.pool.query(
            "update email_campaign_automation_runs set status = 'ended', phase = null, due_at = null, outcome = 'sent', ended_at = now() where id = $1",
            [runId]
          );
        }
      }
      return discountId;
    };

    const countDiscountsById = async (id: StoredDiscountId) =>
      (
        await testDatabase.pool.query("select 1 from discounts where id = $1", [
          id,
        ])
      ).rowCount;

    test.each([
      ["an active automation", { state: "active" }],
      ["a paused automation", { state: "paused" }],
      [
        "an archived automation's open run",
        { state: "archived", run: "active" },
      ],
    ] as const)(
      "rejects deleting a discount the email of %s issues",
      async (_, automation) => {
        const id = await seedAutomationEmailDiscount(automation);

        expect(
          await run((administration) => administration.deleteDiscount({ id }))
        ).toMatchObject({
          _tag: "Failure",
          failure: {
            _tag: "DiscountAdminConflictError",
            reason: "discount-referenced-by-automation",
          },
        });
        expect(await countDiscountsById(id)).toBe(1);
      }
    );

    test.each([
      [
        "an archived automation with only ended runs",
        { state: "archived", run: "ended" },
      ],
      ["a draft automation", { state: "draft" }],
      [
        "an active automation's email that never shows the value",
        { state: "active", referenced: false },
      ],
    ] as const)("deletes a discount only %s links", async (_, automation) => {
      const id = await seedAutomationEmailDiscount(automation);

      expect(
        await run((administration) => administration.deleteDiscount({ id }))
      ).toMatchObject({ _tag: "Success" });
      expect(await countDiscountsById(id)).toBe(0);
    });

    test("stores, keeps, replaces, and clears a code's service dates", async () => {
      const suffix = uniqueSuffix();
      const label = `Synthetic service dates ${suffix}`;
      const code = `SYNTHETIC_DATES_${suffix}`;
      const customerCode = `SYNTHETIC_DATES_CUSTOMER_${suffix}`;
      labels.push(label);
      codes.push(code, customerCode);
      const customerId = Schema.decodeUnknownSync(
        AdministrationDotyposCustomerId
      )(`synthetic-dates-${suffix}`);
      const configuration = (value: string) => ({
        code: value,
        enabled: true,
        validFrom: null,
        validUntil: null,
        maxUses: null,
      });
      const serviceDates = (detail: {
        readonly code: {
          readonly serviceDateFrom: string | null;
          readonly serviceDateUntil: string | null;
        };
      }) => [detail.code.serviceDateFrom, detail.code.serviceDateUntil];

      const outcome = await run(
        Effect.fn(function* (administration) {
          const codeId = yield* administration.createCode(
            Schema.decodeUnknownSync(AdministrationDiscountCodeCreateInput)({
              code: {
                ...configuration(code),
                serviceDateFrom: "2026-07-01",
                serviceDateUntil: "2026-07-31",
              },
              discount: {
                kind: "new",
                discount: {
                  labels: { "cs-CZ": label, "en-US": label },
                  adjustment: { kind: "percentage", basisPoints: 1000 },
                  products: [{ kind: "cowork" }],
                },
              },
            })
          );
          const created = yield* administration.loadCodeDetail({ codeId });
          const customerCodeId = yield* administration.createCustomerCode(
            Schema.decodeUnknownSync(
              AdministrationCustomerDiscountCodeCreateInput
            )({
              customerId,
              code: {
                ...configuration(customerCode),
                serviceDateFrom: "2026-07-15",
                serviceDateUntil: "2026-07-15",
              },
              discount: {
                kind: "existing",
                discountId: created.code.discountId,
              },
            })
          );
          const customerCreated = yield* administration.loadCodeDetail({
            codeId: customerCodeId,
          });
          const update = (dates: UncheckedServiceDates) =>
            administration.updateCode(
              Schema.decodeUnknownSync(AdministrationDiscountCodeUpdateInput)({
                id: codeId,
                discountId: created.code.discountId,
                ...configuration(code),
                ...dates,
              })
            );
          yield* update({});
          const kept = yield* administration.loadCodeDetail({ codeId });
          yield* update({
            serviceDateFrom: "2026-08-01",
            serviceDateUntil: "2026-08-02",
          });
          const replaced = yield* administration.loadCodeDetail({ codeId });
          yield* update({ serviceDateFrom: null, serviceDateUntil: null });
          const cleared = yield* administration.loadCodeDetail({ codeId });
          yield* administration.deleteCode({ id: codeId });
          yield* administration.deleteCode({ id: customerCodeId });
          return {
            created: serviceDates(created),
            customerCreated: serviceDates(customerCreated),
            kept: serviceDates(kept),
            replaced: serviceDates(replaced),
            cleared: serviceDates(cleared),
          };
        }),
        dotyposForExistingCustomers
      );

      expect(outcome).toMatchObject({
        _tag: "Success",
        success: {
          created: ["2026-07-01", "2026-07-31"],
          customerCreated: ["2026-07-15", "2026-07-15"],
          kept: ["2026-07-01", "2026-07-31"],
          replaced: ["2026-08-01", "2026-08-02"],
          cleared: [null, null],
        },
      });
    });

    test("rejects service dates the contract would refuse without writing", async () => {
      const suffix = uniqueSuffix();
      const label = `Synthetic invalid service dates ${suffix}`;
      const code = `SYNTHETIC_BAD_DATES_${suffix}`;
      // The label cleanup removes this code with its discount.
      labels.push(label);
      await createDiscountCode(code, label);
      const {
        rows: [stored],
      } = await testDatabase.pool.query<{ id: string; discount_id: string }>(
        "select discount_codes.id, discount_codes.discount_id from discount_codes join promotion_codes on promotion_codes.id = discount_codes.promotion_code_id where promotion_codes.code = $1",
        [code]
      );
      assert(stored);
      const id = AdministrationDiscountCodeUpdateInput.fields.id.make(
        stored.id
      );
      const discountId =
        AdministrationDiscountCodeUpdateInput.fields.discountId.make(
          stored.discount_id
        );
      const configuration = {
        code: AdministrationDiscountCodeUpdateInput.fields.code.make(code),
        enabled: true,
        validFrom: null,
        validUntil: null,
        maxUses: null,
      };
      type UpdateInput = Parameters<
        typeof DiscountAdministration.Service.updateCode
      >[0];
      type CreateInput = Parameters<
        typeof DiscountAdministration.Service.createCode
      >[0];
      // Skip the contract to prove the service enforces the same rule.
      const uncheckedUpdate = (dates: UncheckedServiceDates): UpdateInput => ({
        id,
        discountId,
        ...configuration,
        ...dates,
      });
      const uncheckedCreate = (dates: UncheckedServiceDates): CreateInput => ({
        code: {
          ...configuration,
          code: AdministrationDiscountCodeUpdateInput.fields.code.make(
            `SYNTHETIC_UNWRITTEN_${suffix}`
          ),
          ...dates,
        },
        discount: { kind: "existing", discountId },
      });

      for (const dates of [
        { serviceDateFrom: "2026-07-01" },
        { serviceDateFrom: "2026-07-01", serviceDateUntil: null },
        { serviceDateFrom: "2026-07-31", serviceDateUntil: "2026-07-01" },
        { serviceDateFrom: "2026-7-1", serviceDateUntil: "2026-07-31" },
      ] satisfies UncheckedServiceDates[]) {
        expect(
          await run((administration) =>
            administration.updateCode(uncheckedUpdate(dates))
          )
        ).toMatchObject({
          _tag: "Failure",
          failure: { _tag: "DiscountAdminServiceDatesError" },
        });
        expect(
          await run((administration) =>
            administration.createCode(uncheckedCreate(dates))
          )
        ).toMatchObject({
          _tag: "Failure",
          failure: { _tag: "DiscountAdminServiceDatesError" },
        });
      }

      const {
        rows: [after],
      } = await testDatabase.pool.query<{
        service_date_from: string | null;
        service_date_until: string | null;
      }>(
        "select service_date_from, service_date_until from discount_codes where id = $1",
        [id]
      );
      expect(after).toEqual({
        service_date_from: null,
        service_date_until: null,
      });
      expect(
        (
          await testDatabase.pool.query(
            "select 1 from promotion_codes where code = $1",
            [`SYNTHETIC_UNWRITTEN_${suffix}`]
          )
        ).rowCount
      ).toBe(0);
    });

    test("records a repeated audience change of a code or voucher as having changed nothing", async () => {
      const suffix = uniqueSuffix();
      const label = `Synthetic audience ${suffix}`;
      const code = `SYNTHETIC_AUDIENCE_${suffix}`;
      const voucher = `SYNTHETIC_AUDIENCE_VOUCHER_${suffix}`;
      labels.push(label);
      codes.push(code, voucher);
      const customerId = Schema.decodeUnknownSync(
        AdministrationDotyposCustomerId
      )(`synthetic-audience-${suffix}`);
      const created = await createDiscountCode(code, label);
      if (created._tag === "Failure") throw created.failure;
      const codeId = created.success;

      const ends = await run(
        Effect.fn(function* (administration) {
          const voucherId = yield* administration.createVoucher(
            Schema.decodeUnknownSync(AdministrationVoucherCreateInput)({
              code: voucher,
              enabled: true,
              validFrom: null,
              validUntil: null,
              credit: { value: 50_000, exponent: 2, currency: "CZK" },
            })
          );
          const addToCode = recordedEndOf(
            "administration.mutateDiscounts.add-code-customer",
            administration.addCodeCustomer({ codeId, customerId })
          );
          const openCode = recordedEndOf(
            "administration.mutateDiscounts.make-code-unrestricted",
            administration.makeCodeUnrestricted({ codeId })
          );
          const addToVoucher = recordedEndOf(
            "administration.mutateDiscounts.add-voucher-customer",
            administration.addVoucherCustomer({ voucherId, customerId })
          );
          const openVoucher = recordedEndOf(
            "administration.mutateDiscounts.make-voucher-unrestricted",
            administration.makeVoucherUnrestricted({ voucherId })
          );
          return yield* Effect.all([
            addToCode,
            addToCode,
            openCode,
            openCode,
            addToVoucher,
            addToVoucher,
            openVoucher,
            openVoucher,
          ]);
        }),
        dotyposForExistingCustomers
      );

      const twice = [{ outcome: "succeeded" }, { outcome: "replayed" }];
      expect(ends).toMatchObject({
        _tag: "Success",
        success: [...twice, ...twice, ...twice, ...twice],
      });
    });

    test("runs every mutation on the Workspace transaction scope", async () => {
      const suffix = uniqueSuffix();
      const label = `Synthetic scope ${suffix}`;
      const code = `SYNTHETIC_CODE_${suffix}`;
      const customerCode = `SYNTHETIC_CUSTOMER_CODE_${suffix}`;
      const voucherCode = `SYNTHETIC_VOUCHER_${suffix}`;
      const customerVoucherCode = `SYNTHETIC_CUSTOMER_VOUCHER_${suffix}`;
      labels.push(label);
      codes.push(code, customerCode, voucherCode, customerVoucherCode);
      const decodeCustomerId = Schema.decodeUnknownSync(
        AdministrationDotyposCustomerId
      );
      const first = decodeCustomerId(`synthetic-first-${suffix}`);
      const second = decodeCustomerId(`synthetic-second-${suffix}`);
      const definition = (basisPoints: number) => ({
        labels: { "cs-CZ": label, "en-US": label },
        adjustment: { kind: "percentage", basisPoints },
        products: [{ kind: "cowork" }],
      });
      const configuration = (value: string) => ({
        code: value,
        enabled: true,
        validFrom: null,
        validUntil: null,
      });
      const credit = (value: number) => ({
        value,
        exponent: 2,
        currency: "CZK",
      });
      // The resolved customer list and the read model's audience ids agree.
      const audience = (detail: {
        readonly customers: readonly { readonly customerId: string }[];
        readonly code?: { readonly audienceCustomerIds: readonly string[] };
        readonly voucher?: { readonly audienceCustomerIds: readonly string[] };
      }) => ({
        customers: detail.customers.map(({ customerId }) => customerId),
        audienceCustomerIds: (detail.code ?? detail.voucher)
          ?.audienceCustomerIds,
      });

      const outcome = await run(
        Effect.fn(function* (administration) {
          const discountId = yield* administration.createDiscount(
            Schema.decodeUnknownSync(AdministrationDiscountDefinitionInput)(
              definition(1000)
            )
          );
          yield* administration.updateDiscount(
            Schema.decodeUnknownSync(AdministrationDiscountUpdateInput)({
              id: discountId,
              ...definition(1500),
            })
          );
          const { discounts } = yield* administration.loadCodesPage();
          const updatedDiscount = discounts.find(({ id }) => id === discountId);
          const codeId = yield* administration.createCode(
            Schema.decodeUnknownSync(AdministrationDiscountCodeCreateInput)({
              code: { ...configuration(code), maxUses: null },
              discount: { kind: "existing", discountId },
            })
          );
          const customerCodeId = yield* administration.createCustomerCode(
            Schema.decodeUnknownSync(
              AdministrationCustomerDiscountCodeCreateInput
            )({
              customerId: first,
              code: { ...configuration(customerCode), maxUses: null },
              discount: { kind: "existing", discountId },
            })
          );
          yield* administration.updateCode(
            Schema.decodeUnknownSync(AdministrationDiscountCodeUpdateInput)({
              id: codeId,
              discountId,
              ...configuration(code),
              maxUses: 3,
            })
          );
          yield* administration.addCodeCustomer({
            codeId: customerCodeId,
            customerId: second,
          });
          yield* administration.removeCodeCustomer({
            codeId: customerCodeId,
            customerId: first,
          });
          const narrowedCode = yield* administration.loadCodeDetail({
            codeId: customerCodeId,
          });
          yield* administration.makeCodeUnrestricted({
            codeId: customerCodeId,
          });
          const unrestrictedCode = yield* administration.loadCodeDetail({
            codeId: customerCodeId,
          });
          const updatedCode = yield* administration.loadCodeDetail({ codeId });
          yield* administration.deleteCode({ id: codeId });
          yield* administration.deleteCode({ id: customerCodeId });

          const voucherId = yield* administration.createVoucher(
            Schema.decodeUnknownSync(AdministrationVoucherCreateInput)({
              ...configuration(voucherCode),
              credit: credit(50_000),
            })
          );
          const customerVoucherId = yield* administration.createCustomerVoucher(
            Schema.decodeUnknownSync(AdministrationCustomerVoucherCreateInput)({
              customerId: first,
              ...configuration(customerVoucherCode),
              credit: credit(20_000),
            })
          );
          yield* administration.updateVoucher(
            Schema.decodeUnknownSync(AdministrationVoucherUpdateInput)({
              id: voucherId,
              ...configuration(voucherCode),
              credit: credit(60_000),
            })
          );
          yield* administration.addVoucherCustomer({
            voucherId: customerVoucherId,
            customerId: second,
          });
          yield* administration.removeVoucherCustomer({
            voucherId: customerVoucherId,
            customerId: first,
          });
          const narrowedVoucher = yield* administration.loadVoucherDetail({
            voucherId: customerVoucherId,
          });
          yield* administration.makeVoucherUnrestricted({
            voucherId: customerVoucherId,
          });
          const unrestrictedVoucher = yield* administration.loadVoucherDetail({
            voucherId: customerVoucherId,
          });
          const updatedVoucher = yield* administration.loadVoucherDetail({
            voucherId,
          });
          yield* administration.deleteVoucher({ id: voucherId });
          yield* administration.deleteVoucher({ id: customerVoucherId });
          yield* administration.deleteDiscount({ id: discountId });

          return {
            narrowedCode: audience(narrowedCode),
            unrestrictedCode: audience(unrestrictedCode),
            updatedAdjustment: updatedDiscount?.adjustment,
            updatedCodeMaxUses: updatedCode.code.maxUses,
            narrowedVoucher: audience(narrowedVoucher),
            unrestrictedVoucher: audience(unrestrictedVoucher),
            updatedVoucherCredit: updatedVoucher.voucher.issuedCredit.value,
          };
        }),
        dotyposForExistingCustomers
      );

      expect(outcome).toMatchObject({
        _tag: "Success",
        success: {
          narrowedCode: { customers: [second], audienceCustomerIds: [second] },
          unrestrictedCode: { customers: [], audienceCustomerIds: [] },
          updatedAdjustment: { kind: "percentage", basisPoints: 1500 },
          updatedCodeMaxUses: 3,
          narrowedVoucher: {
            customers: [second],
            audienceCustomerIds: [second],
          },
          unrestrictedVoucher: { customers: [], audienceCustomerIds: [] },
          updatedVoucherCredit: 60_000,
        },
      });
      expect(await countDiscounts(label)).toBe(0);
      expect(
        (
          await testDatabase.pool.query(
            "select 1 from promotion_codes where code = any($1)",
            [[code, customerCode, voucherCode, customerVoucherCode]]
          )
        ).rowCount
      ).toBe(0);
    });
  }
);

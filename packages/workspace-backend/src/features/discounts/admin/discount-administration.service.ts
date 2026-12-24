import {
  type DotyposConditionalWriteFailure,
  type DotyposDiscountGroupId,
  type DotyposReadFailure,
  DotyposService,
} from "@deskohub/dotypos";
import type {
  GoogleCalendarEventId,
  GoogleCalendarICalUid,
} from "@deskohub/google-calendar";
import {
  reportChanged,
  reportVerdict,
} from "@deskohub/workspace-domain/features/admin-cli/administration-action";
import { and, eq, inArray, sql } from "drizzle-orm";
import type { EffectDrizzleQueryError } from "drizzle-orm/effect-core";
import { Context, Data, Effect, Layer, Match, Option, Schema } from "effect";
import type { SqlError } from "effect/sql/SqlError";
import { WorkspaceDatabase } from "../../../db/database.service";
import {
  type DiscountCodeClaimState,
  type DiscountLabels,
  discountApplications,
  discountCodes,
  discountProductTargets,
  discounts,
  promotionCodeCustomers,
  promotionCodes,
  voucherRedemptions,
  vouchers,
} from "../../../db/schema";
import {
  type DatabaseQueryError,
  findViolatedConstraint,
  isDatabaseQueryError,
} from "../../../db/sql-constraint";
import { AdministrationCustomerDirectory } from "../../administration/customer-directory.service";
import type { AdminDotyposCustomer } from "../../administration/customer-identity";
import { automationEmailsUseDiscount } from "../../email-campaigns/automation/backend/automation-email-discounts";

export type { AdminDotyposCustomer };

import type { DotyposCustomerId } from "@deskohub/dotypos";
import type { PaymentAttemptId } from "@deskohub/workspace-domain/features/checkout/checkout-identifiers";
import type {
  CreateCustomerDiscountCodeAdminInput,
  CreateCustomerVoucherAdminInput,
  CreateDiscountAdminInput,
  CreateManagedDiscountCodeAdminInput,
  CreateVoucherAdminInput,
  UpdateDiscountAdminInput,
  UpdateDiscountCodeAdminInput,
  UpdateVoucherAdminInput,
} from "@deskohub/workspace-domain/features/discounts/admin/contracts";
import type { DiscountAdjustment } from "@deskohub/workspace-domain/features/discounts/contracts";
import type {
  DiscountCodeClaimId,
  DiscountCodeId,
  StoredDiscountId,
  VoucherClaimId,
  VoucherId,
} from "@deskohub/workspace-domain/features/discounts/persistence-contracts";
import {
  type WorkspaceProductTarget,
  workspaceReservationProductFamilies,
} from "@deskohub/workspace-domain/features/discounts/product-target";
import { getAvailableVoucherCredit } from "@deskohub/workspace-domain/features/discounts/promotion-availability";
import {
  getServiceDateWindowIssue,
  type ServiceDateWindow,
  unrestrictedServiceDates,
} from "@deskohub/workspace-domain/features/discounts/service-date-eligibility";
import type { WorkspaceReservationId } from "@deskohub/workspace-domain/features/reservation/persistence-contracts";
import {
  type Money,
  type MoneyUnit,
  sameMoneyUnit,
} from "@deskohub/workspace-domain/shared/money/money";
import { plainDateStringSchema } from "@deskohub/workspace-domain/shared/utils/temporal";
import { WorkspaceDotyposLayer } from "../../../shared/backend/config/dotypos.config";
import {
  CalendarResourceConfigLive,
  WorkspaceGoogleCalendarLayer,
} from "../../../shared/backend/config/google-calendar.config";
import { insertDiscountCode } from "../discount-code-issuance";
import type { DiscountGroupListing } from "../discount-groups";
import { toDotyposDiscountBasisPoints } from "../dotypos-discount-percentage";
import { isAssignableDotyposDiscountGroup } from "./admin-discount-group";
import {
  type DiscountAdminMissingResource,
  DiscountAdminNotFoundError,
} from "./discount-administration-errors";
import { makeDiscountAdministrationReads } from "./discount-administration-reads";

export { DiscountAdminNotFoundError } from "./discount-administration-errors";

export type AdminDiscount = {
  readonly id: StoredDiscountId;
  readonly labels: DiscountLabels;
  readonly adjustment: DiscountAdjustment;
  readonly products: readonly WorkspaceProductTarget[];
  readonly codeCount: number;
  readonly createdAt: Temporal.Instant;
  readonly updatedAt: Temporal.Instant;
};

export type AdminDiscountCode = {
  readonly id: DiscountCodeId;
  readonly discountId: StoredDiscountId;
  readonly code: string;
  readonly enabled: boolean;
  readonly validFrom: Temporal.Instant | null;
  readonly validUntil: Temporal.Instant | null;
  readonly maxUses: number | null;
  readonly maxUsesPerCustomer: number | null;
  readonly audienceSize: number;
  /** The customers the code is limited to; empty when it is unrestricted. */
  readonly audienceCustomerIds: readonly DotyposCustomerId[];
  readonly reservedUses: number;
  readonly redeemedUses: number;
  readonly releasedUses: number;
  readonly remainingUses: number | null;
  readonly createdAt: Temporal.Instant;
  readonly updatedAt: Temporal.Instant;
} & ServiceDateWindow;

export type AdminVoucher = {
  readonly id: VoucherId;
  readonly issuedCredit: Money;
  readonly remainingCredit: Money;
  readonly code: string;
  readonly enabled: boolean;
  readonly validFrom: Temporal.Instant | null;
  readonly validUntil: Temporal.Instant | null;
  readonly audienceSize: number;
  /** The customers the voucher is limited to; empty when it is unrestricted. */
  readonly audienceCustomerIds: readonly DotyposCustomerId[];
  readonly reservedUses: number;
  readonly redeemedUses: number;
  readonly releasedUses: number;
  readonly createdAt: Temporal.Instant;
  readonly updatedAt: Temporal.Instant;
};

export type AdminDiscountGroup = {
  readonly id: DotyposDiscountGroupId;
  readonly name: string;
  readonly basisPoints: number;
};

export type AdminDiscountCodeClaim = {
  readonly id: DiscountCodeClaimId;
  readonly codeId: DiscountCodeId;
  readonly dotyposCustomerId: DotyposCustomerId;
  readonly state: DiscountCodeClaimState;
  readonly paymentAttemptId: PaymentAttemptId;
  readonly workspaceReservationId: WorkspaceReservationId | null;
  readonly appliedAmount: Money;
  readonly reservationExpiresAt: Temporal.Instant;
  readonly reservedAt: Temporal.Instant;
  readonly redeemedAt: Temporal.Instant | null;
  readonly releasedAt: Temporal.Instant | null;
  readonly releaseReason: string | null;
};

export type AdminDiscountCodeDetail = {
  readonly code: AdminDiscountCode;
  /** The English label the administration API returns. */
  readonly discountLabel: string;
  readonly discountLabels: DiscountLabels;
  readonly customers: readonly {
    readonly customerId: DotyposCustomerId;
    readonly customer: AdminDotyposCustomer | null;
  }[];
  readonly claims: readonly AdminDiscountCodeClaim[];
};

export type AdminVoucherClaim = Omit<
  AdminDiscountCodeClaim,
  "id" | "codeId"
> & {
  readonly id: VoucherClaimId;
  readonly voucherId: VoucherId;
};

export type AdminVoucherDetail = {
  readonly voucher: AdminVoucher;
  readonly customers: AdminDiscountCodeDetail["customers"];
  readonly claims: readonly AdminVoucherClaim[];
};

type AdminCustomerCode = AdminDiscountCode & {
  readonly discountAdjustment: DiscountAdjustment;
  /** The English label the administration API returns. */
  readonly discountLabel: string;
  readonly discountLabels: DiscountLabels;
  readonly eligible: boolean;
};

export type AdminCustomerProfile = {
  readonly customer: AdminDotyposCustomer;
} & AdminCustomerDiscountSections;

/** What the customer detail's discount sections show of one customer. */
export type AdminCustomerDiscountSections = {
  readonly discountGroups: readonly AdminDiscountGroup[];
  readonly codes: readonly AdminCustomerCode[];
  readonly claims: readonly AdminDiscountCodeClaim[];
  readonly vouchers: readonly (AdminVoucher & { readonly eligible: boolean })[];
  readonly voucherClaims: readonly AdminVoucherClaim[];
};

type AdminCustomerCodeCreation = {
  readonly customer: AdminDotyposCustomer;
  readonly discounts: readonly Pick<AdminDiscount, "id" | "labels">[];
};

type AdminCustomerVoucherCreation = {
  readonly customer: AdminDotyposCustomer;
};

export type AdminCalendarSale = {
  readonly eventReference?: GoogleCalendarEventId | GoogleCalendarICalUid;
  readonly title: string;
  readonly description: string;
  readonly start: string;
  /** An all-day event's last day, or a timed one's end date-time. */
  readonly end: string;
  readonly status: string;
  readonly eventUrl: string;
  readonly association:
    | {
        readonly kind: "associated";
        readonly discountId: StoredDiscountId;
        readonly discountLabel: string;
        /** Customers never get the sale, because the event can't be read as one. */
        readonly withheldFromCustomers?: boolean;
      }
    | { readonly kind: "missing-description" }
    | { readonly kind: "invalid-description" }
    | {
        readonly kind: "missing-discount";
        readonly discountId: StoredDiscountId;
      };
};

export type DiscountAdminDashboard = {
  readonly discounts: readonly AdminDiscount[];
  readonly codes: readonly AdminDiscountCode[];
  readonly vouchers: readonly AdminVoucher[];
  readonly calendar: {
    readonly events: readonly AdminCalendarSale[];
    readonly unavailable: boolean;
    readonly calendarUrl: string;
    readonly from: string;
    readonly to: string;
  };
};

export type DiscountAdminCodesPage = Pick<
  DiscountAdminDashboard,
  "codes" | "discounts"
>;

export type DiscountAdminVouchersPage = Pick<
  DiscountAdminDashboard,
  "vouchers"
>;

export type DiscountAdminSalesPage = Pick<
  DiscountAdminDashboard,
  "calendar" | "discounts"
>;

export type DiscountTargetScope =
  | "all"
  | "reservations"
  | "reservations-before-team-table";

export interface IDiscountAdministration {
  readonly loadDashboard: () => Effect.Effect<
    DiscountAdminDashboard,
    EffectDrizzleQueryError | SqlError
  >;
  readonly loadCodesPage: () => Effect.Effect<
    DiscountAdminCodesPage,
    EffectDrizzleQueryError | SqlError
  >;
  readonly loadVouchersPage: () => Effect.Effect<
    DiscountAdminVouchersPage,
    EffectDrizzleQueryError | SqlError
  >;
  readonly loadSalesPage: () => Effect.Effect<
    DiscountAdminSalesPage,
    EffectDrizzleQueryError | SqlError
  >;
  readonly createDiscount: (
    input: CreateDiscountAdminInput
  ) => Effect.Effect<StoredDiscountId, EffectDrizzleQueryError | SqlError>;
  readonly updateDiscount: (
    input: UpdateDiscountAdminInput,
    targetScope?: DiscountTargetScope
  ) => Effect.Effect<
    void,
    EffectDrizzleQueryError | SqlError | DiscountAdminNotFoundError
  >;
  readonly deleteDiscount: (
    input: DeleteDiscountInput
  ) => Effect.Effect<
    void,
    | EffectDrizzleQueryError
    | SqlError
    | DiscountAdminNotFoundError
    | DiscountAdminConflictError
  >;
  readonly createCode: (
    input: CreateManagedDiscountCodeAdminInput
  ) => Effect.Effect<
    DiscountCodeId,
    | EffectDrizzleQueryError
    | SqlError
    | DiscountAdminNotFoundError
    | DiscountAdminConflictError
    | DiscountAdminServiceDatesError
  >;
  readonly createCustomerCode: (
    input: CreateCustomerDiscountCodeAdminInput
  ) => Effect.Effect<
    DiscountCodeId,
    | EffectDrizzleQueryError
    | SqlError
    | DotyposReadFailure
    | DiscountAdminNotFoundError
    | DiscountAdminConflictError
    | DiscountAdminServiceDatesError
  >;
  readonly updateCode: (
    input: UpdateDiscountCodeAdminInput
  ) => Effect.Effect<
    void,
    | EffectDrizzleQueryError
    | SqlError
    | DiscountAdminNotFoundError
    | DiscountAdminConflictError
    | DiscountAdminServiceDatesError
  >;
  readonly deleteCode: (
    input: DeleteCodeInput
  ) => Effect.Effect<
    void,
    | EffectDrizzleQueryError
    | SqlError
    | DiscountAdminNotFoundError
    | DiscountAdminConflictError
  >;
  readonly createVoucher: (
    input: CreateVoucherAdminInput
  ) => Effect.Effect<
    VoucherId,
    EffectDrizzleQueryError | SqlError | DiscountAdminConflictError
  >;
  readonly createCustomerVoucher: (
    input: CreateCustomerVoucherAdminInput
  ) => Effect.Effect<
    VoucherId,
    | EffectDrizzleQueryError
    | SqlError
    | DotyposReadFailure
    | DiscountAdminNotFoundError
    | DiscountAdminConflictError
  >;
  readonly updateVoucher: (
    input: UpdateVoucherAdminInput
  ) => Effect.Effect<
    void,
    | EffectDrizzleQueryError
    | SqlError
    | DiscountAdminNotFoundError
    | DiscountAdminConflictError
  >;
  readonly deleteVoucher: (input: {
    readonly id: VoucherId;
  }) => Effect.Effect<
    void,
    | EffectDrizzleQueryError
    | SqlError
    | DiscountAdminNotFoundError
    | DiscountAdminConflictError
  >;
  readonly loadVoucherDetail: (input: {
    readonly voucherId: VoucherId;
  }) => Effect.Effect<
    AdminVoucherDetail,
    EffectDrizzleQueryError | SqlError | DiscountAdminNotFoundError
  >;
  readonly loadCodeDetail: (input: {
    readonly codeId: DiscountCodeId;
  }) => Effect.Effect<
    AdminDiscountCodeDetail,
    EffectDrizzleQueryError | SqlError | DiscountAdminNotFoundError
  >;
  /** Every Dotypos discount group, for choosing one by name. */
  readonly listDiscountGroups: () => Effect.Effect<
    readonly DiscountGroupListing[],
    DotyposReadFailure
  >;
  readonly loadCustomerProfile: (input: {
    readonly customerId: DotyposCustomerId;
  }) => Effect.Effect<
    AdminCustomerProfile,
    | EffectDrizzleQueryError
    | SqlError
    | DotyposReadFailure
    | DiscountAdminNotFoundError
  >;
  readonly loadCustomerDiscountSections: (input: {
    readonly customerId: DotyposCustomerId;
  }) => Effect.Effect<
    AdminCustomerDiscountSections,
    EffectDrizzleQueryError | SqlError | DotyposReadFailure
  >;
  readonly loadCustomerCodeCreation: (input: {
    readonly customerId: DotyposCustomerId;
  }) => Effect.Effect<
    AdminCustomerCodeCreation,
    | EffectDrizzleQueryError
    | SqlError
    | DotyposReadFailure
    | DiscountAdminNotFoundError
  >;
  readonly loadCustomerVoucherCreation: (input: {
    readonly customerId: DotyposCustomerId;
  }) => Effect.Effect<
    AdminCustomerVoucherCreation,
    DotyposReadFailure | DiscountAdminNotFoundError
  >;
  readonly addCodeCustomer: (input: {
    readonly codeId: DiscountCodeId;
    readonly customerId: DotyposCustomerId;
  }) => Effect.Effect<
    void,
    | EffectDrizzleQueryError
    | SqlError
    | DotyposReadFailure
    | DiscountAdminNotFoundError
  >;
  readonly removeCodeCustomer: (input: {
    readonly codeId: DiscountCodeId;
    readonly customerId: DotyposCustomerId;
  }) => Effect.Effect<
    void,
    | EffectDrizzleQueryError
    | SqlError
    | DiscountAdminNotFoundError
    | DiscountAdminAudienceError
  >;
  readonly makeCodeUnrestricted: (input: {
    readonly codeId: DiscountCodeId;
  }) => Effect.Effect<
    void,
    EffectDrizzleQueryError | SqlError | DiscountAdminNotFoundError
  >;
  readonly addVoucherCustomer: (input: {
    readonly voucherId: VoucherId;
    readonly customerId: DotyposCustomerId;
  }) => Effect.Effect<
    void,
    | EffectDrizzleQueryError
    | SqlError
    | DotyposReadFailure
    | DiscountAdminNotFoundError
  >;
  readonly removeVoucherCustomer: (input: {
    readonly voucherId: VoucherId;
    readonly customerId: DotyposCustomerId;
  }) => Effect.Effect<
    void,
    | EffectDrizzleQueryError
    | SqlError
    | DiscountAdminNotFoundError
    | DiscountAdminAudienceError
  >;
  readonly makeVoucherUnrestricted: (input: {
    readonly voucherId: VoucherId;
  }) => Effect.Effect<
    void,
    EffectDrizzleQueryError | SqlError | DiscountAdminNotFoundError
  >;
  readonly setCustomerDiscountGroup: (input: {
    readonly customerId: DotyposCustomerId;
    readonly discountGroupId: DotyposDiscountGroupId | null;
  }) => Effect.Effect<
    void,
    | DotyposConditionalWriteFailure
    | DiscountAdminNotFoundError
    | InvalidDotyposDiscountPercentage
  >;
}

type DeleteDiscountInput = {
  readonly id: StoredDiscountId;
};

type DeleteCodeInput = {
  readonly id: DiscountCodeId;
};

export class DiscountAdministration extends Context.Service<
  DiscountAdministration,
  IDiscountAdministration
>()("@deskohub-workspace/discounts/DiscountAdministration") {
  static Default = Layer.effect(
    this,
    Effect.gen(function* () {
      const { db, transaction } = yield* WorkspaceDatabase;
      const dotypos = yield* DotyposService;
      const { loadActiveCustomer, ...reads } =
        yield* makeDiscountAdministrationReads;

      const createDiscount = Effect.fn("DiscountAdministration.createDiscount")(
        (input: CreateDiscountAdminInput) =>
          transaction(
            Effect.gen(function* () {
              const rows = yield* db
                .insert(discounts)
                .values(toDiscountValues(input))
                .returning({ id: discounts.id });
              const row = rows[0];
              if (!row) {
                return yield* Effect.die(
                  new Error("Discount insert returned no identifier.")
                );
              }
              yield* db
                .insert(discountProductTargets)
                .values(toDiscountProductTargetRows(row.id, input.products));
              return row.id;
            })
          )
      );

      const updateDiscount = Effect.fn("DiscountAdministration.updateDiscount")(
        (
          input: UpdateDiscountAdminInput,
          targetScope: DiscountTargetScope = "all"
        ) =>
          transaction(
            Effect.gen(function* () {
              const rows = yield* db
                .update(discounts)
                .set({
                  ...toDiscountValues(input),
                  updatedAt: Temporal.Now.instant(),
                })
                .where(eq(discounts.id, input.id))
                .returning({ id: discounts.id });
              yield* requireUpdatedRow(rows, {
                kind: "discount",
                id: input.id,
              });
              yield* db.delete(discountProductTargets).where(
                and(
                  eq(discountProductTargets.discountId, input.id),
                  // The v1 API replaces only targets in its reservation view.
                  targetScope !== "all"
                    ? inArray(
                        sql`${discountProductTargets.productTarget}->>'kind'`,
                        targetScope === "reservations"
                          ? workspaceReservationProductFamilies
                          : workspaceReservationProductFamilies.filter(
                              (kind) => kind !== "table"
                            )
                      )
                    : undefined
                )
              );
              yield* db
                .insert(discountProductTargets)
                .values(toDiscountProductTargetRows(input.id, input.products));
            })
          )
      );

      /**
       * Locks the discount first, so an activation either finishes first and
       * counts as a use, or waits and finds the discount gone.
       */
      const deleteDiscount = Effect.fn("DiscountAdministration.deleteDiscount")(
        (input: DeleteDiscountInput) =>
          transaction(
            Effect.gen(function* () {
              const locked = yield* db
                .select({ id: discounts.id })
                .from(discounts)
                .where(eq(discounts.id, input.id))
                .for("update");
              yield* requireUpdatedRow(locked, {
                kind: "discount",
                id: input.id,
              });
              if (yield* automationEmailsUseDiscount(input.id)) {
                return yield* new DiscountAdminConflictError({
                  reason: "discount-referenced-by-automation",
                  message:
                    "An active or paused automated campaign, or one still finishing runs, sends an email that issues codes from this discount. Archive it, or activate a version whose email doesn't use this discount, and let its runs end before deleting the discount.",
                });
              }
              yield* db.delete(discounts).where(eq(discounts.id, input.id));
            })
          )
      );

      const createCode = Effect.fn("DiscountAdministration.createCode")(
        function* (input: CreateManagedDiscountCodeAdminInput) {
          const serviceDates = yield* resolveServiceDateChange(input.code);
          return yield* transaction(
            Effect.gen(function* () {
              const discountId = yield* Match.value(input.discount).pipe(
                Match.discriminatorsExhaustive("kind")({
                  existing: ({ discountId }) =>
                    db
                      .select({ id: discounts.id })
                      .from(discounts)
                      .where(eq(discounts.id, discountId))
                      .for("update")
                      .pipe(
                        Effect.flatMap((rows) =>
                          requireUpdatedRow(rows, {
                            kind: "discount",
                            id: discountId,
                          })
                        ),
                        Effect.as(discountId)
                      ),
                  new: Effect.fn(function* ({ discount }) {
                    const rows = yield* db
                      .insert(discounts)
                      .values(toDiscountValues(discount))
                      .returning({ id: discounts.id });
                    const row = rows[0];
                    if (!row) {
                      return yield* Effect.die(
                        new Error("Discount insert returned no identifier.")
                      );
                    }
                    yield* db
                      .insert(discountProductTargets)
                      .values(
                        toDiscountProductTargetRows(row.id, discount.products)
                      );
                    return row.id;
                  }),
                })
              );
              const code = yield* insertDiscountCode({
                ...toPromotionCodeValues(input.code),
                discountId,
                maxUses: input.code.maxUses,
                maxUsesPerCustomer: input.code.maxUsesPerCustomer ?? null,
                ...Option.getOrElse(
                  serviceDates,
                  () => unrestrictedServiceDates
                ),
                audience: [],
              });
              return code.id;
            })
          );
        }
      );

      const createCustomerCode = Effect.fn(
        "DiscountAdministration.createCustomerCode"
      )(function* (input: CreateCustomerDiscountCodeAdminInput) {
        const serviceDates = yield* resolveServiceDateChange(input.code);
        yield* loadActiveCustomer(input.customerId);

        return yield* transaction(
          Effect.gen(function* () {
            const discountId = yield* Match.value(input.discount).pipe(
              Match.discriminatorsExhaustive("kind")({
                existing: ({ discountId }) =>
                  db
                    .select({ id: discounts.id })
                    .from(discounts)
                    .where(eq(discounts.id, discountId))
                    .for("update")
                    .pipe(
                      Effect.flatMap((rows) =>
                        requireUpdatedRow(rows, {
                          kind: "discount",
                          id: discountId,
                        })
                      ),
                      Effect.as(discountId)
                    ),
                new: Effect.fn(function* ({ discount }) {
                  const rows = yield* db
                    .insert(discounts)
                    .values(toDiscountValues(discount))
                    .returning({ id: discounts.id });
                  const row = rows[0];
                  if (!row) {
                    return yield* Effect.die(
                      new Error("Discount insert returned no identifier.")
                    );
                  }
                  yield* db
                    .insert(discountProductTargets)
                    .values(
                      toDiscountProductTargetRows(row.id, discount.products)
                    );
                  return row.id;
                }),
              })
            );
            const code = yield* insertDiscountCode({
              ...toPromotionCodeValues(input.code),
              discountId,
              maxUses: input.code.maxUses,
              maxUsesPerCustomer: input.code.maxUsesPerCustomer ?? null,
              ...Option.getOrElse(serviceDates, () => unrestrictedServiceDates),
              audience: [input.customerId],
            });
            return code.id;
          })
        );
      });

      const updateCode = Effect.fn("DiscountAdministration.updateCode")(
        function* (input: UpdateDiscountCodeAdminInput) {
          const serviceDates = yield* resolveServiceDateChange(input);
          return yield* transaction(
            Effect.gen(function* () {
              const rows = yield* db
                .select({
                  id: discountCodes.id,
                  promotionCodeId: discountCodes.promotionCodeId,
                })
                .from(discountCodes)
                .where(eq(discountCodes.id, input.id))
                .limit(1)
                .for("update");
              const code = yield* requireUpdatedRow(rows, {
                kind: "discount code",
                id: input.id,
              });
              yield* db
                .update(discountCodes)
                .set({
                  discountId: input.discountId,
                  maxUses: input.maxUses,
                  ...(input.maxUsesPerCustomer !== undefined && {
                    maxUsesPerCustomer: input.maxUsesPerCustomer,
                  }),
                  ...Option.getOrUndefined(serviceDates),
                })
                .where(eq(discountCodes.id, input.id));
              yield* db
                .update(promotionCodes)
                .set({
                  ...toPromotionCodeValues(input),
                  updatedAt: Temporal.Now.instant(),
                })
                .where(eq(promotionCodes.id, code.promotionCodeId));
            })
          );
        }
      );

      const deleteCode = Effect.fn("DiscountAdministration.deleteCode")(
        (input: DeleteCodeInput) =>
          transaction(
            db
              .select({
                id: discountCodes.id,
                promotionCodeId: discountCodes.promotionCodeId,
              })
              .from(discountCodes)
              .where(eq(discountCodes.id, input.id))
              .for("update")
              .pipe(
                Effect.flatMap((rows) =>
                  requireUpdatedRow(rows, {
                    kind: "discount code",
                    id: input.id,
                  })
                ),
                Effect.flatMap((row) =>
                  db
                    .delete(promotionCodes)
                    .where(eq(promotionCodes.id, row.promotionCodeId))
                )
              )
          )
      );

      const insertVoucher = Effect.fn("DiscountAdministration.insertVoucher")(
        function* (input: CreateVoucherAdminInput) {
          const [promotion] = yield* db
            .insert(promotionCodes)
            .values({ kind: "voucher", ...toPromotionCodeValues(input) })
            .returning({ id: promotionCodes.id });
          if (!promotion) {
            return yield* Effect.die(
              new Error("Promotion insert returned no identifier.")
            );
          }
          const [voucher] = yield* db
            .insert(vouchers)
            .values({
              promotionCodeId: promotion.id,
              issuedAmountValue: input.credit.value,
              issuedAmountExponent: input.credit.exponent,
              issuedAmountCurrency: input.credit.currency,
            })
            .returning({ id: vouchers.id });
          if (!voucher) {
            return yield* Effect.die(
              new Error("Voucher insert returned no identifier.")
            );
          }
          return { promotionCodeId: promotion.id, voucherId: voucher.id };
        }
      );

      const createVoucher = Effect.fn("DiscountAdministration.createVoucher")(
        (input: CreateVoucherAdminInput) =>
          transaction(
            insertVoucher(input).pipe(Effect.map(({ voucherId }) => voucherId))
          )
      );

      const createCustomerVoucher = Effect.fn(
        "DiscountAdministration.createCustomerVoucher"
      )(function* (input: CreateCustomerVoucherAdminInput) {
        yield* loadActiveCustomer(input.customerId);
        return yield* transaction(
          Effect.gen(function* () {
            const created = yield* insertVoucher(input);
            yield* db.insert(promotionCodeCustomers).values({
              promotionCodeId: created.promotionCodeId,
              dotyposCustomerId: input.customerId,
            });
            return created.voucherId;
          })
        );
      });

      const updateVoucher = Effect.fn("DiscountAdministration.updateVoucher")(
        (input: UpdateVoucherAdminInput) =>
          transaction(
            Effect.gen(function* () {
              const row = yield* db
                .select()
                .from(vouchers)
                .where(eq(vouchers.id, input.id))
                .limit(1)
                .for("update")
                .pipe(
                  Effect.flatMap((rows) =>
                    requireUpdatedRow(rows, { kind: "voucher", id: input.id })
                  )
                );
              const [usage] = yield* db
                .select({
                  claimCount: sql<number>`count(*)::integer`,
                  value: sql<number>`coalesce(sum(${discountApplications.appliedAmountValue}) filter (where ${voucherRedemptions.state} in ('reserved', 'redeemed')), 0)::integer`,
                })
                .from(voucherRedemptions)
                .innerJoin(
                  discountApplications,
                  eq(discountApplications.id, voucherRedemptions.applicationId)
                )
                .where(eq(voucherRedemptions.voucherId, input.id));
              const usedValue = usage?.value ?? 0;
              if (
                getAvailableVoucherCredit(input.credit, usedValue).value < 0
              ) {
                return yield* new DiscountAdminConflictError({
                  reason: "voucher-credit-below-usage",
                  message:
                    "Voucher credit cannot be lower than its reserved and redeemed value.",
                });
              }
              if (
                !voucherDenominationCanChange({
                  claimCount: usage?.claimCount ?? 0,
                  current: {
                    exponent: row.issuedAmountExponent,
                    currency: row.issuedAmountCurrency,
                  },
                  updated: input.credit,
                })
              ) {
                return yield* new DiscountAdminConflictError({
                  reason: "voucher-currency-locked",
                  message:
                    "Voucher currency cannot change after it has claim history.",
                });
              }
              const updatedAt = Temporal.Now.instant();
              yield* db
                .update(vouchers)
                .set({
                  issuedAmountValue: input.credit.value,
                  issuedAmountExponent: input.credit.exponent,
                  issuedAmountCurrency: input.credit.currency,
                  updatedAt,
                })
                .where(eq(vouchers.id, input.id));
              yield* db
                .update(promotionCodes)
                .set({ ...toPromotionCodeValues(input), updatedAt })
                .where(eq(promotionCodes.id, row.promotionCodeId));
            })
          )
      );

      const deleteVoucher = Effect.fn("DiscountAdministration.deleteVoucher")(
        (input: { readonly id: VoucherId }) =>
          transaction(
            db
              .select({
                id: vouchers.id,
                promotionCodeId: vouchers.promotionCodeId,
              })
              .from(vouchers)
              .where(eq(vouchers.id, input.id))
              .for("update")
              .pipe(
                Effect.flatMap((rows) =>
                  requireUpdatedRow(rows, { kind: "voucher", id: input.id })
                ),
                Effect.flatMap((row) =>
                  db
                    .delete(promotionCodes)
                    .where(eq(promotionCodes.id, row.promotionCodeId))
                )
              )
          )
      );

      const audienceMember = {
        customerId: promotionCodeCustomers.dotyposCustomerId,
      };

      const addCodeCustomer = Effect.fn(
        "DiscountAdministration.addCodeCustomer"
      )(function* (input: {
        readonly codeId: DiscountCodeId;
        readonly customerId: DotyposCustomerId;
      }) {
        yield* loadActiveCustomer(input.customerId);

        yield* transaction(
          Effect.gen(function* () {
            const codeRows = yield* db
              .select({
                id: discountCodes.id,
                promotionCodeId: discountCodes.promotionCodeId,
              })
              .from(discountCodes)
              .where(eq(discountCodes.id, input.codeId))
              .for("update");
            const code = yield* requireUpdatedRow(codeRows, {
              kind: "discount code",
              id: input.codeId,
            });
            const added = yield* db
              .insert(promotionCodeCustomers)
              .values({
                promotionCodeId: code.promotionCodeId,
                dotyposCustomerId: input.customerId,
              })
              .onConflictDoNothing()
              .returning(audienceMember);
            yield* reportChanged(added.length > 0);
          })
        );
      });

      const removeCodeCustomer = Effect.fn(
        "DiscountAdministration.removeCodeCustomer"
      )(
        (input: {
          readonly codeId: DiscountCodeId;
          readonly customerId: DotyposCustomerId;
        }) =>
          transaction(
            Effect.gen(function* () {
              const codeRows = yield* db
                .select({
                  id: discountCodes.id,
                  promotionCodeId: discountCodes.promotionCodeId,
                })
                .from(discountCodes)
                .where(eq(discountCodes.id, input.codeId))
                .for("update");
              const code = yield* requireUpdatedRow(codeRows, {
                kind: "discount code",
                id: input.codeId,
              });
              const audience = yield* db
                .select({
                  customerId: promotionCodeCustomers.dotyposCustomerId,
                })
                .from(promotionCodeCustomers)
                .where(
                  eq(
                    promotionCodeCustomers.promotionCodeId,
                    code.promotionCodeId
                  )
                );
              if (
                !audience.some(
                  ({ customerId }) => customerId === input.customerId
                )
              ) {
                return yield* new DiscountAdminNotFoundError({
                  resource: {
                    kind: "code audience membership",
                    id: input.customerId,
                  },
                  message: "This customer is no longer in the code audience.",
                });
              }
              if (audience.length === 1) {
                return yield* new DiscountAdminAudienceError({
                  promotionKind: "discount-code",
                  message:
                    "Removing the final customer would make this code unrestricted. Use Make unrestricted instead.",
                });
              }
              yield* db
                .delete(promotionCodeCustomers)
                .where(
                  and(
                    eq(
                      promotionCodeCustomers.promotionCodeId,
                      code.promotionCodeId
                    ),
                    eq(
                      promotionCodeCustomers.dotyposCustomerId,
                      input.customerId
                    )
                  )
                );
            })
          )
      );

      const makeCodeUnrestricted = Effect.fn(
        "DiscountAdministration.makeCodeUnrestricted"
      )((input: { readonly codeId: DiscountCodeId }) =>
        transaction(
          Effect.gen(function* () {
            const codeRows = yield* db
              .select({
                id: discountCodes.id,
                promotionCodeId: discountCodes.promotionCodeId,
              })
              .from(discountCodes)
              .where(eq(discountCodes.id, input.codeId))
              .for("update");
            const code = yield* requireUpdatedRow(codeRows, {
              kind: "discount code",
              id: input.codeId,
            });
            const removed = yield* db
              .delete(promotionCodeCustomers)
              .where(
                eq(promotionCodeCustomers.promotionCodeId, code.promotionCodeId)
              )
              .returning(audienceMember);
            yield* reportChanged(removed.length > 0);
          })
        )
      );

      const loadVoucherPromotionId = Effect.fn(
        "DiscountAdministration.loadVoucherPromotionId"
      )((voucherId: VoucherId) =>
        db
          .select({
            id: vouchers.id,
            promotionCodeId: vouchers.promotionCodeId,
          })
          .from(vouchers)
          .where(eq(vouchers.id, voucherId))
          .for("update")
          .pipe(
            Effect.flatMap((rows) =>
              requireUpdatedRow(rows, { kind: "voucher", id: voucherId })
            ),
            Effect.map(({ promotionCodeId }) => promotionCodeId)
          )
      );

      const addVoucherCustomer = Effect.fn(
        "DiscountAdministration.addVoucherCustomer"
      )(function* (input: {
        readonly voucherId: VoucherId;
        readonly customerId: DotyposCustomerId;
      }) {
        yield* loadActiveCustomer(input.customerId);
        yield* transaction(
          loadVoucherPromotionId(input.voucherId).pipe(
            Effect.flatMap((promotionCodeId) =>
              db
                .insert(promotionCodeCustomers)
                .values({
                  promotionCodeId,
                  dotyposCustomerId: input.customerId,
                })
                .onConflictDoNothing()
                .returning(audienceMember)
            ),
            Effect.tap((added) => reportChanged(added.length > 0))
          )
        );
      });

      const removeVoucherCustomer = Effect.fn(
        "DiscountAdministration.removeVoucherCustomer"
      )(
        (input: {
          readonly voucherId: VoucherId;
          readonly customerId: DotyposCustomerId;
        }) =>
          transaction(
            Effect.gen(function* () {
              const promotionCodeId = yield* loadVoucherPromotionId(
                input.voucherId
              );
              const audience = yield* db
                .select({
                  customerId: promotionCodeCustomers.dotyposCustomerId,
                })
                .from(promotionCodeCustomers)
                .where(
                  eq(promotionCodeCustomers.promotionCodeId, promotionCodeId)
                );
              if (
                !audience.some(
                  ({ customerId }) => customerId === input.customerId
                )
              ) {
                return yield* new DiscountAdminNotFoundError({
                  resource: {
                    kind: "voucher audience membership",
                    id: input.customerId,
                  },
                  message:
                    "This customer is no longer in the voucher audience.",
                });
              }
              if (audience.length === 1) {
                return yield* new DiscountAdminAudienceError({
                  promotionKind: "voucher",
                  message:
                    "Removing the final customer would make this voucher unrestricted. Use Make unrestricted instead.",
                });
              }
              yield* db
                .delete(promotionCodeCustomers)
                .where(
                  and(
                    eq(promotionCodeCustomers.promotionCodeId, promotionCodeId),
                    eq(
                      promotionCodeCustomers.dotyposCustomerId,
                      input.customerId
                    )
                  )
                );
            })
          )
      );

      const makeVoucherUnrestricted = Effect.fn(
        "DiscountAdministration.makeVoucherUnrestricted"
      )((input: { readonly voucherId: VoucherId }) =>
        transaction(
          loadVoucherPromotionId(input.voucherId).pipe(
            Effect.flatMap((promotionCodeId) =>
              db
                .delete(promotionCodeCustomers)
                .where(
                  eq(promotionCodeCustomers.promotionCodeId, promotionCodeId)
                )
                .returning(audienceMember)
            ),
            Effect.tap((removed) => reportChanged(removed.length > 0)),
            Effect.asVoid
          )
        )
      );

      const requireAssignableDiscountGroup = Effect.fnUntraced(function* (
        discountGroupId: DotyposDiscountGroupId
      ) {
        const discountGroups = yield* dotypos.getDiscountGroups();
        const group = discountGroups.find(({ id }) => id === discountGroupId);
        if (!group || !isAssignableDotyposDiscountGroup(group)) {
          return yield* new DiscountAdminNotFoundError({
            resource: {
              kind: "Dotypos discount group",
              id: discountGroupId,
            },
            message:
              "The Dotypos discount group does not exist or is unavailable.",
          });
        }
        if (toDotyposDiscountBasisPoints(group.discountPercent) === undefined) {
          return yield* new InvalidDotyposDiscountPercentage({
            discountGroupId,
            message:
              "The Dotypos discount group has an invalid discount percentage.",
          });
        }
      });

      const setCustomerDiscountGroup = Effect.fn(
        "DiscountAdministration.setCustomerDiscountGroup"
      )(function* (input: {
        readonly customerId: DotyposCustomerId;
        readonly discountGroupId: DotyposDiscountGroupId | null;
      }) {
        const customer = yield* loadActiveCustomer(input.customerId);
        if (input.discountGroupId !== null) {
          if (customer._discountGroupId === input.discountGroupId) {
            yield* reportVerdict("unchanged");
            return;
          }
          yield* requireAssignableDiscountGroup(input.discountGroupId);
        }
        yield* dotypos.setCustomerDiscountGroup(
          input.customerId,
          input.discountGroupId
        );
        yield* reportChanged(
          (customer._discountGroupId ?? null) !== input.discountGroupId
        );
      });

      return {
        addCodeCustomer,
        addVoucherCustomer,
        createCode: withDiscountAdminConflict(createCode),
        createCustomerCode: withDiscountAdminConflict(createCustomerCode),
        createCustomerVoucher: withDiscountAdminConflict(createCustomerVoucher),
        createDiscount,
        createVoucher: withDiscountAdminConflict(createVoucher),
        deleteCode: withDiscountAdminConflict(deleteCode),
        deleteDiscount: withDiscountAdminConflict(deleteDiscount),
        deleteVoucher: withDiscountAdminConflict(deleteVoucher),
        ...reads,
        makeCodeUnrestricted,
        makeVoucherUnrestricted,
        removeCodeCustomer,
        removeVoucherCustomer,
        setCustomerDiscountGroup,
        updateCode: withDiscountAdminConflict(updateCode),
        updateDiscount,
        updateVoucher: withDiscountAdminConflict(updateVoucher),
      } satisfies IDiscountAdministration;
    })
  ).pipe(
    // The directory has one implementation: tests substitute `DotyposService` beneath it.
    Layer.provide(AdministrationCustomerDirectory.Default)
  );

  static Live = this.Default.pipe(
    Layer.provide(
      Layer.mergeAll(
        WorkspaceDatabase.Default,
        WorkspaceDotyposLayer,
        WorkspaceGoogleCalendarLayer,
        CalendarResourceConfigLive
      )
    )
  );
}

/** A Dotypos discount group reports a percentage Workspace can't apply. */
class InvalidDotyposDiscountPercentage extends Data.TaggedError(
  "InvalidDotyposDiscountPercentage"
)<{
  readonly discountGroupId: DotyposDiscountGroupId;
  readonly message: string;
}> {}

export class DiscountAdminAudienceError extends Data.TaggedError(
  "DiscountAdminAudienceError"
)<{
  /** The promotion whose final audience customer the removal targeted. */
  readonly promotionKind: "discount-code" | "voucher";
  readonly message: string;
}> {}

/** A discount code mutation's service dates can't be stored. */
export class DiscountAdminServiceDatesError extends Data.TaggedError(
  "DiscountAdminServiceDatesError"
)<{
  readonly message: string;
}> {}

const decodeServiceDate = Schema.decodeUnknownOption(plainDateStringSchema);

const toServiceDate = (value: string | null) =>
  value === null ? Option.some(null) : decodeServiceDate(value);

/**
 * The service dates a code mutation sets, or none when it sends neither date:
 * a new code then has none and an update keeps the stored ones. The two dates
 * travel together, so a change never combines with a stored date.
 */
const resolveServiceDateChange = Effect.fn(
  "DiscountAdministration.resolveServiceDateChange"
)(function* ({
  serviceDateFrom,
  serviceDateUntil,
}: {
  readonly serviceDateFrom?: string | null;
  readonly serviceDateUntil?: string | null;
}) {
  if (serviceDateFrom === undefined && serviceDateUntil === undefined) {
    return Option.none<ServiceDateWindow>();
  }
  if (serviceDateFrom === undefined || serviceDateUntil === undefined) {
    return yield* new DiscountAdminServiceDatesError({
      message: "serviceDateFrom and serviceDateUntil must be sent together.",
    });
  }
  const window = Option.all({
    serviceDateFrom: toServiceDate(serviceDateFrom),
    serviceDateUntil: toServiceDate(serviceDateUntil),
  });
  if (Option.isNone(window)) {
    return yield* new DiscountAdminServiceDatesError({
      message: "Service dates must be canonical calendar dates.",
    });
  }
  const issue = getServiceDateWindowIssue(window.value);
  if (issue !== undefined) {
    return yield* new DiscountAdminServiceDatesError({ message: issue });
  }
  return window;
});

export type DiscountAdminConflictReason =
  | "promotion-code-taken"
  | "discount-referenced"
  | "discount-referenced-by-automation"
  | "discount-code-claimed"
  | "voucher-claimed"
  | "voucher-credit-below-usage"
  | "voucher-currency-locked";

export class DiscountAdminConflictError extends Data.TaggedError(
  "DiscountAdminConflictError"
)<{
  readonly reason: DiscountAdminConflictReason;
  readonly message: string;
}> {}

const discountAdminConstraintConflicts = new Map<
  string,
  Pick<DiscountAdminConflictError, "message" | "reason">
>([
  [
    "promotion_codes_code_unique_idx",
    {
      reason: "promotion-code-taken",
      message: "A promotion code with this value already exists.",
    },
  ],
  [
    "discount_codes_discount_id_discounts_id_fk",
    {
      reason: "discount-referenced",
      message:
        "This discount is still referenced by a discount code and cannot be deleted.",
    },
  ],
  [
    "discount_code_redemptions_code_id_discount_codes_id_fk",
    {
      reason: "discount-code-claimed",
      message: "This discount code has claims and cannot be deleted.",
    },
  ],
  [
    "discount_code_redemptions_code_kind_fk",
    {
      reason: "discount-code-claimed",
      message: "This discount code has claims and cannot be deleted.",
    },
  ],
  [
    "voucher_redemptions_voucher_id_vouchers_id_fkey",
    {
      reason: "voucher-claimed",
      message: "This voucher has claims and cannot be deleted.",
    },
  ],
]);

const withDiscountAdminConflict =
  <Input, A, E, R>(operation: (input: Input) => Effect.Effect<A, E, R>) =>
  (input: Input): Effect.Effect<A, E | DiscountAdminConflictError, R> =>
    operation(input).pipe(
      Effect.catchIf(isDatabaseQueryError, (cause) =>
        Effect.fail(findDiscountAdminConflict(cause) ?? cause)
      )
    );

export const findDiscountAdminConflict = (
  cause: DatabaseQueryError
): DiscountAdminConflictError | undefined =>
  findViolatedConstraint(cause).pipe(
    Option.flatMapNullishOr((constraint) =>
      discountAdminConstraintConflicts.get(constraint)
    ),
    Option.map((conflict) => new DiscountAdminConflictError(conflict)),
    Option.getOrUndefined
  );

export const voucherDenominationCanChange = (input: {
  readonly claimCount: number;
  readonly current: MoneyUnit;
  readonly updated: MoneyUnit;
}) => input.claimCount === 0 || sameMoneyUnit(input.current, input.updated);

const toDiscountValues = (
  input: CreateDiscountAdminInput | UpdateDiscountAdminInput
) => ({
  labels: input.labels,
  percentageBasisPoints:
    input.adjustment.kind === "percentage"
      ? input.adjustment.basisPoints
      : null,
  fixedAmountValue:
    input.adjustment.kind === "fixed" ? input.adjustment.amount.value : null,
  fixedAmountExponent:
    input.adjustment.kind === "fixed" ? input.adjustment.amount.exponent : null,
  fixedAmountCurrency:
    input.adjustment.kind === "fixed" ? input.adjustment.amount.currency : null,
});

const toDiscountProductTargetRows = (
  discountId: StoredDiscountId,
  productTargets: readonly WorkspaceProductTarget[]
) => productTargets.map((productTarget) => ({ discountId, productTarget }));

const toPromotionCodeValues = (
  input:
    | CreateManagedDiscountCodeAdminInput["code"]
    | UpdateDiscountCodeAdminInput
    | CreateVoucherAdminInput
    | CreateCustomerVoucherAdminInput
    | UpdateVoucherAdminInput
) => ({
  code: input.code,
  enabled: input.enabled,
  validFrom:
    input.validFrom === null ? null : Temporal.Instant.from(input.validFrom),
  validUntil:
    input.validUntil === null ? null : Temporal.Instant.from(input.validUntil),
});

type PersistedDiscountResource = Extract<
  DiscountAdminMissingResource,
  { readonly kind: "discount" | "discount code" | "voucher" }
>;

const requireUpdatedRow = <
  const Resource extends PersistedDiscountResource,
  const Row extends { readonly id: Resource["id"] },
>(
  rows: readonly Row[],
  resource: Resource
) =>
  rows[0]
    ? Effect.succeed(rows[0])
    : Effect.fail(
        new DiscountAdminNotFoundError({
          resource,
          message: `The ${resource.kind} no longer exists.`,
        })
      );

import { discountAdminMutationSchema } from "@deskohub/workspace-domain/features/discounts/admin/contracts";
import {
  type AdminDiscountCode as AdminDiscountCodeWire,
  AdminDiscountMutation,
  AdminDiscountMutationRefused,
  AdminDiscountsRpcs,
  AdminDiscountsUnavailable,
  type AdminVoucher as AdminVoucherWire,
} from "@deskohub/workspace-rpc";
import { Effect, Layer, Schema } from "effect";
import { answerUnavailable } from "../../../shared/answer-unavailable";
import {
  CalendarResourceConfigLive,
  WorkspaceGoogleCalendarLayer,
} from "../../../shared/backend/config/google-calendar.config";
import { ContainerDotypos } from "../../../shared/container-dotypos";
import { withPreviewExternalProvider } from "../../../shared/preview-external-providers";
import { RequireAdministratorDefault } from "../../account/auth/rpc-session";
import {
  type AdminDiscount,
  type AdminDiscountCode,
  type AdminDiscountCodeClaim,
  type AdminVoucher,
  type AdminVoucherClaim,
  type DiscountAdminDashboard,
  DiscountAdministration,
} from "./discount-administration.service";
import type { DiscountAdminNotFoundError } from "./discount-administration-errors";
import { discountMutationRefusal } from "./discount-mutation-refusal";
import { executeDiscountAdminMutation } from "./execute-discount-admin-mutation";

const instantOrNull = (instant: Temporal.Instant | null) =>
  instant === null ? null : instant.toString();

const discountToWire = (discount: AdminDiscount) => ({
  ...discount,
  createdAt: discount.createdAt.toString(),
  updatedAt: discount.updatedAt.toString(),
});

const codeToWire = <Code extends AdminDiscountCode>(code: Code) => ({
  ...code,
  validFrom: instantOrNull(code.validFrom),
  validUntil: instantOrNull(code.validUntil),
  createdAt: code.createdAt.toString(),
  updatedAt: code.updatedAt.toString(),
});

const voucherToWire = <Voucher extends AdminVoucher>(voucher: Voucher) => ({
  ...voucher,
  validFrom: instantOrNull(voucher.validFrom),
  validUntil: instantOrNull(voucher.validUntil),
  createdAt: voucher.createdAt.toString(),
  updatedAt: voucher.updatedAt.toString(),
});

const claimToWire = <Claim extends AdminDiscountCodeClaim | AdminVoucherClaim>(
  claim: Claim
) => ({
  ...claim,
  reservationExpiresAt: claim.reservationExpiresAt.toString(),
  reservedAt: claim.reservedAt.toString(),
  redeemedAt: instantOrNull(claim.redeemedAt),
  releasedAt: instantOrNull(claim.releasedAt),
});

const dashboardToWire = <Page extends Partial<DiscountAdminDashboard>>(
  page: Page
) => ({
  ...page,
  ...(page.discounts && { discounts: page.discounts.map(discountToWire) }),
  ...(page.codes && {
    codes: page.codes.map((code): typeof AdminDiscountCodeWire.Type =>
      codeToWire(code)
    ),
  }),
  ...(page.vouchers && {
    vouchers: page.vouchers.map((voucher): typeof AdminVoucherWire.Type =>
      voucherToWire(voucher)
    ),
  }),
});

/** Storage, Dotypos, and calendar failures, and defects, read as discounts being unavailable. */
const unavailableUnlessAnswered = answerUnavailable(
  () => new AdminDiscountsUnavailable()
);

const found = <A>(record: A) => ({ kind: "found" as const, record });
const absentWhenMissing = <A, E, R>(
  effect: Effect.Effect<
    { readonly kind: "found"; readonly record: A },
    E | DiscountAdminNotFoundError,
    R
  >
) =>
  effect.pipe(
    Effect.catchTag("DiscountAdminNotFoundError", () =>
      Effect.succeed({ kind: "absent" as const })
    )
  );

/**
 * The discount administration handlers over whichever Dotypos and calendar
 * sources the caller provides. Each call builds the discount administration
 * from those sources, so a process without Dotypos configuration still
 * starts and answers those calls as unavailable.
 */
export const adminDiscountsRpcHandlersOver = <E, R>(
  administration: Layer.Layer<DiscountAdministration, E, R>
) => {
  const run = <A, E2, R2>(
    query: (
      service: DiscountAdministration["Service"]
    ) => Effect.Effect<A, E2, R2>
  ) =>
    Effect.flatMap(DiscountAdministration, query).pipe(
      Effect.provide(administration),
      unavailableUnlessAnswered
    );

  return AdminDiscountsRpcs.toLayer(
    AdminDiscountsRpcs.of({
      "AdminDiscounts.dashboard": () =>
        run((service) =>
          service.loadDashboard().pipe(Effect.map(dashboardToWire))
        ),
      "AdminDiscounts.codesPage": () =>
        run((service) =>
          service.loadCodesPage().pipe(Effect.map(dashboardToWire))
        ),
      "AdminDiscounts.salesPage": () =>
        run((service) =>
          service.loadSalesPage().pipe(Effect.map(dashboardToWire))
        ),
      "AdminDiscounts.vouchersPage": () =>
        run((service) =>
          service.loadVouchersPage().pipe(Effect.map(dashboardToWire))
        ),
      "AdminDiscounts.getCode": ({ codeId }) =>
        run((service) =>
          service.loadCodeDetail({ codeId }).pipe(
            Effect.map((detail) =>
              found({
                ...detail,
                code: codeToWire(detail.code),
                claims: detail.claims.map(claimToWire),
              })
            ),
            absentWhenMissing
          )
        ),
      "AdminDiscounts.getVoucher": ({ voucherId }) =>
        run((service) =>
          service.loadVoucherDetail({ voucherId }).pipe(
            Effect.map((detail) =>
              found({
                ...detail,
                voucher: voucherToWire(detail.voucher),
                claims: detail.claims.map(claimToWire),
              })
            ),
            absentWhenMissing
          )
        ),
      "AdminDiscounts.customerCodeCreation": ({ customerId }) =>
        run((service) =>
          service
            .loadCustomerCodeCreation({ customerId })
            .pipe(Effect.map(found), absentWhenMissing)
        ),
      "AdminDiscounts.customerVoucherCreation": ({ customerId }) =>
        run((service) =>
          service
            .loadCustomerVoucherCreation({ customerId })
            .pipe(Effect.map(found), absentWhenMissing)
        ),
      "AdminDiscounts.customerSections": ({ customerId }) =>
        run((service) =>
          service.loadCustomerDiscountSections({ customerId }).pipe(
            Effect.map((sections) => ({
              ...sections,
              codes: sections.codes.map(codeToWire),
              claims: sections.claims.map(claimToWire),
              vouchers: sections.vouchers.map(voucherToWire),
              voucherClaims: sections.voucherClaims.map(claimToWire),
            }))
          )
        ),
      "AdminDiscounts.mutate": ({ mutation }) =>
        Schema.encodeEffect(AdminDiscountMutation)(mutation).pipe(
          Effect.flatMap(
            Schema.decodeUnknownEffect(discountAdminMutationSchema)
          ),
          Effect.flatMap((input) =>
            executeDiscountAdminMutation(input, "all").pipe(
              Effect.provide(administration)
            )
          ),
          // The Admin UI settles its own pages and calendar source.
          Effect.map((result) => ({ result, invalidated: [] })),
          answerUnavailable(
            () => new AdminDiscountsUnavailable(),
            (failure) => {
              const refusal = discountMutationRefusal(failure);
              return refusal && new AdminDiscountMutationRefused(refusal);
            }
          )
        ),
    })
  );
};

/**
 * The discount administration handlers and the administrator gate they run
 * behind, which reads the grant from the database on every call.
 */
export const AdminDiscountsRpcHandlers = Layer.mergeAll(
  adminDiscountsRpcHandlersOver(
    DiscountAdministration.Default.pipe(
      Layer.provide(
        Layer.mergeAll(
          ContainerDotypos,
          withPreviewExternalProvider("calendar", WorkspaceGoogleCalendarLayer),
          withPreviewExternalProvider(
            "calendarResources",
            CalendarResourceConfigLive
          )
        )
      )
    )
  ),
  RequireAdministratorDefault
);

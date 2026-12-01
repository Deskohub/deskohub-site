import "server-only";

import {
  GoogleCalendarEventIdSchema,
  GoogleCalendarICalUidSchema,
} from "@deskohub/google-calendar";
import type { SupportedLocale } from "@deskohub/i18n/locale-registry";
import {
  type AdminDiscount,
  type AdminDiscountCode,
  type AdminDiscountCodeClaim,
  type AdminVoucher,
  type AdminVoucherClaim,
  DiscountAdministration,
} from "@deskohub/workspace-backend/features/discounts/admin/discount-administration.service";
import type {
  AdminDiscountCodeClaim as AdminDiscountCodeClaimWire,
  AdminDiscountCode as AdminDiscountCodeWire,
  AdminDiscountSalesPage as AdminDiscountSalesPageWire,
  AdminDiscount as AdminDiscountWire,
  AdminVoucherClaim as AdminVoucherClaimWire,
  AdminVoucher as AdminVoucherWire,
} from "@deskohub/workspace-rpc";
import { Effect, Layer, Option, Schema } from "effect";
import { updateTag } from "next/cache";
import type { DotyposCustomerId } from "@/features/reservation/dotypos-customer";
import { withAdministrationTransport } from "@/shared/rpc/administration-transport.server";
import type { DiscountCodeId, VoucherId } from "../persistence-contracts";
import type { WorkspaceProductTarget } from "../product-target";
import type { DiscountAdminMutation } from "./contracts";
import {
  discountOperationUnavailable,
  toRefusedDiscountOperationError,
} from "./discount-operation-errors";
import {
  DiscountOperations,
  DiscountRequestLedger,
} from "./discount-operations.service";

const instant = (value: string) => Temporal.Instant.from(value);
const instantOrNull = (value: string | null) =>
  value === null ? null : instant(value);

/** A pass target without a tier (or size) covers every pass of its kind. */
const productFromWire = (
  product: (typeof AdminDiscountWire.Type)["products"][number]
): WorkspaceProductTarget => {
  if (product.kind === "entry-pack") {
    return product.tier !== undefined && product.size !== undefined
      ? { kind: "entry-pack", tier: product.tier, size: product.size }
      : { kind: "entry-pack" };
  }
  if (product.kind === "unlimited") {
    return product.tier !== undefined
      ? { kind: "unlimited", tier: product.tier }
      : { kind: "unlimited" };
  }
  return product;
};

const discountFromWire = (
  discount: typeof AdminDiscountWire.Type
): AdminDiscount => ({
  ...discount,
  products: discount.products.map(productFromWire),
  createdAt: instant(discount.createdAt),
  updatedAt: instant(discount.updatedAt),
});

const codeFromWire = <Code extends typeof AdminDiscountCodeWire.Type>(
  code: Code
) => ({
  ...code,
  validFrom: instantOrNull(code.validFrom),
  validUntil: instantOrNull(code.validUntil),
  createdAt: instant(code.createdAt),
  updatedAt: instant(code.updatedAt),
});

const voucherFromWire = <Voucher extends typeof AdminVoucherWire.Type>(
  voucher: Voucher
) => ({
  ...voucher,
  validFrom: instantOrNull(voucher.validFrom),
  validUntil: instantOrNull(voucher.validUntil),
  createdAt: instant(voucher.createdAt),
  updatedAt: instant(voucher.updatedAt),
});

const claimFromWire = <
  Claim extends
    | typeof AdminDiscountCodeClaimWire.Type
    | typeof AdminVoucherClaimWire.Type,
>(
  claim: Claim
) => ({
  ...claim,
  reservationExpiresAt: instant(claim.reservationExpiresAt),
  reservedAt: instant(claim.reservedAt),
  redeemedAt: instantOrNull(claim.redeemedAt),
  releasedAt: instantOrNull(claim.releasedAt),
});

const discountsFromWire = (
  discounts: readonly (typeof AdminDiscountWire.Type)[]
) => discounts.map(discountFromWire);
const codesFromWire = (codes: readonly (typeof AdminDiscountCodeWire.Type)[]) =>
  codes.map((code): AdminDiscountCode => codeFromWire(code));
const vouchersFromWire = (
  vouchers: readonly (typeof AdminVoucherWire.Type)[]
) => vouchers.map((voucher): AdminVoucher => voucherFromWire(voucher));
const codeClaimsFromWire = (
  claims: readonly (typeof AdminDiscountCodeClaimWire.Type)[]
) => claims.map((claim): AdminDiscountCodeClaim => claimFromWire(claim));
const voucherClaimsFromWire = (
  claims: readonly (typeof AdminVoucherClaimWire.Type)[]
) => claims.map((claim): AdminVoucherClaim => claimFromWire(claim));

const calendarEventReference = Schema.decodeSync(
  Schema.Union([GoogleCalendarEventIdSchema, GoogleCalendarICalUidSchema])
);

const calendarFromWire = ({
  events,
  ...calendar
}: (typeof AdminDiscountSalesPageWire.Type)["calendar"]) => ({
  ...calendar,
  events: events.map(({ eventReference, ...event }) => ({
    ...event,
    ...(eventReference !== undefined && {
      eventReference: calendarEventReference(eventReference),
    }),
  })),
});

/** Runs a query against the discount administration of this process. */
const locally = <A, E>(
  query: (
    administration: DiscountAdministration["Service"]
  ) => Effect.Effect<A, E>
) =>
  Effect.flatMap(DiscountAdministration, query).pipe(
    Effect.provide(DiscountAdministration.Live)
  );

/** A record that doesn't exist reads as none. */
const noneWhenMissing = <A, E, R>(
  effect: Effect.Effect<
    A,
    E | { readonly _tag: "DiscountAdminNotFoundError" },
    R
  >
) =>
  effect.pipe(
    Effect.map(Option.some),
    Effect.catchTag("DiscountAdminNotFoundError", () => Effect.succeedNone)
  );

const foundOrNone = <A>(
  lookup:
    | { readonly kind: "absent" }
    | { readonly kind: "found"; readonly record: A }
) => (lookup.kind === "found" ? Option.some(lookup.record) : Option.none());

/** The discounts overview: discounts, codes, vouchers, and calendar sales. */
export const readDiscountDashboard = (locale: SupportedLocale) =>
  withAdministrationTransport(
    locale,
    locally((administration) => administration.loadDashboard()),
    (client) =>
      client.getAdministrationDiscountDashboard().pipe(
        Effect.map((dashboard) => ({
          calendar: calendarFromWire(dashboard.calendar),
          discounts: discountsFromWire(dashboard.discounts),
          codes: codesFromWire(dashboard.codes),
          vouchers: vouchersFromWire(dashboard.vouchers),
        }))
      )
  );

/** The codes page: every code and the discounts they apply. */
export const readDiscountCodesPage = (locale: SupportedLocale) =>
  withAdministrationTransport(
    locale,
    locally((administration) => administration.loadCodesPage()),
    (client) =>
      client.getAdministrationDiscountCodesPage().pipe(
        Effect.map((page) => ({
          codes: codesFromWire(page.codes),
          discounts: discountsFromWire(page.discounts),
        }))
      )
  );

/** The sales page: calendar sales and the discounts they name. */
export const readDiscountSalesPage = (locale: SupportedLocale) =>
  withAdministrationTransport(
    locale,
    locally((administration) => administration.loadSalesPage()),
    (client) =>
      client.getAdministrationDiscountSalesPage().pipe(
        Effect.map((page) => ({
          calendar: calendarFromWire(page.calendar),
          discounts: discountsFromWire(page.discounts),
        }))
      )
  );

/** The vouchers page. */
export const readDiscountVouchersPage = (locale: SupportedLocale) =>
  withAdministrationTransport(
    locale,
    locally((administration) => administration.loadVouchersPage()),
    (client) =>
      client
        .getAdministrationDiscountVouchersPage()
        .pipe(
          Effect.map((page) => ({ vouchers: vouchersFromWire(page.vouchers) }))
        )
  );

/** One code with its audience and claims; none when no code has that ID. */
export const readDiscountCode = (
  locale: SupportedLocale,
  codeId: DiscountCodeId
) =>
  withAdministrationTransport(
    locale,
    noneWhenMissing(
      locally((administration) => administration.loadCodeDetail({ codeId }))
    ),
    (client) =>
      client.getAdministrationDiscountCode({ codeId }).pipe(
        Effect.map(foundOrNone),
        Effect.map(
          Option.map((detail) => ({
            ...detail,
            code: codeFromWire(detail.code),
            claims: codeClaimsFromWire(detail.claims),
          }))
        )
      )
  );

/** One voucher with its audience and claims; none when no voucher has that ID. */
export const readDiscountVoucher = (
  locale: SupportedLocale,
  voucherId: VoucherId
) =>
  withAdministrationTransport(
    locale,
    noneWhenMissing(
      locally((administration) =>
        administration.loadVoucherDetail({ voucherId })
      )
    ),
    (client) =>
      client.getAdministrationVoucher({ voucherId }).pipe(
        Effect.map(foundOrNone),
        Effect.map(
          Option.map((detail) => ({
            ...detail,
            voucher: voucherFromWire(detail.voucher),
            claims: voucherClaimsFromWire(detail.claims),
          }))
        )
      )
  );

/** What creating a customer's own code needs; none when the customer is gone. */
export const readCustomerCodeCreation = (
  locale: SupportedLocale,
  customerId: DotyposCustomerId
) =>
  withAdministrationTransport(
    locale,
    noneWhenMissing(
      locally((administration) =>
        administration.loadCustomerCodeCreation({ customerId })
      )
    ),
    (client) =>
      client
        .getAdministrationCustomerCodeCreation({ customerId })
        .pipe(Effect.map(foundOrNone))
  );

/** What creating a customer's own voucher needs; none when the customer is gone. */
export const readCustomerVoucherCreation = (
  locale: SupportedLocale,
  customerId: DotyposCustomerId
) =>
  withAdministrationTransport(
    locale,
    noneWhenMissing(
      locally((administration) =>
        administration.loadCustomerVoucherCreation({ customerId })
      )
    ),
    (client) =>
      client
        .getAdministrationCustomerVoucherCreation({ customerId })
        .pipe(Effect.map(foundOrNone))
  );

/** The customer detail's discount sections. */
export const readCustomerDiscountSections = (
  locale: SupportedLocale,
  customerId: DotyposCustomerId
) =>
  withAdministrationTransport(
    locale,
    locally((administration) =>
      administration.loadCustomerDiscountSections({ customerId })
    ),
    (client) =>
      client.getAdministrationCustomerDiscountSections({ customerId }).pipe(
        Effect.map((sections) => ({
          ...sections,
          codes: sections.codes.map(codeFromWire),
          claims: codeClaimsFromWire(sections.claims),
          vouchers: sections.vouchers.map(voucherFromWire),
          voucherClaims: voucherClaimsFromWire(sections.voucherClaims),
        }))
      )
  );

/**
 * Applies one discount mutation. Either way a refusal comes back as the
 * port's error with its stable code, so the action's copy reads both alike,
 * and the backend's cache tags expire here.
 */
export const mutateDiscounts = (
  locale: SupportedLocale,
  input: DiscountAdminMutation
) =>
  withAdministrationTransport(
    locale,
    Effect.flatMap(DiscountOperations, (operations) =>
      operations.invoke("mutateDiscounts", input)
    ).pipe(
      Effect.provide(
        DiscountOperations.Live.pipe(
          Layer.provideMerge(DiscountRequestLedger.unscoped)
        )
      )
    ),
    (client) =>
      client.mutateAdministrationDiscounts({ mutation: input }).pipe(
        Effect.tap(({ invalidated }) =>
          Effect.sync(() => {
            for (const tag of invalidated) updateTag(tag);
          })
        ),
        Effect.map(({ result }) => result),
        Effect.catchTags({
          AdminDiscountMutationRefused: (refused) =>
            Effect.fail(toRefusedDiscountOperationError(refused, refused)),
          AdminDiscountsUnavailable: (cause) =>
            Effect.fail(discountOperationUnavailable(cause)),
        })
      )
  );

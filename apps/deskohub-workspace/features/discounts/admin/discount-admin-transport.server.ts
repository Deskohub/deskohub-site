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
import type { DotyposCustomerId } from "@/features/reservation/dotypos-customer";
import { updateInvalidatedTags } from "@/shared/backend/cache-invalidation";
import { withAdministrationTransport } from "@/shared/rpc/administration-transport.server";
import type { WorkspaceRpcClient } from "@/shared/rpc/workspace-rpc-client.server";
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

// Each `FromBackend` operation runs over a client whose caller the backend
// authenticates itself. An installed preview calls only these.

export const readDiscountCodesPageFromBackend = (
  client: Pick<WorkspaceRpcClient, "getAdministrationDiscountCodesPage">
) =>
  client.getAdministrationDiscountCodesPage().pipe(
    Effect.map((page) => ({
      codes: codesFromWire(page.codes),
      discounts: discountsFromWire(page.discounts),
    }))
  );

/** The codes page: every code and the discounts they apply. */
export const readDiscountCodesPage = (locale: SupportedLocale) =>
  withAdministrationTransport(
    locale,
    locally((administration) => administration.loadCodesPage()),
    readDiscountCodesPageFromBackend
  );

export const readDiscountSalesPageFromBackend = (
  client: Pick<WorkspaceRpcClient, "getAdministrationDiscountSalesPage">
) =>
  client.getAdministrationDiscountSalesPage().pipe(
    Effect.map((page) => ({
      calendar: calendarFromWire(page.calendar),
      discounts: discountsFromWire(page.discounts),
    }))
  );

/** The sales page: calendar sales and the discounts they name. */
export const readDiscountSalesPage = (locale: SupportedLocale) =>
  withAdministrationTransport(
    locale,
    locally((administration) => administration.loadSalesPage()),
    readDiscountSalesPageFromBackend
  );

export const readDiscountVouchersPageFromBackend = (
  client: Pick<WorkspaceRpcClient, "getAdministrationDiscountVouchersPage">
) =>
  client
    .getAdministrationDiscountVouchersPage()
    .pipe(
      Effect.map((page) => ({ vouchers: vouchersFromWire(page.vouchers) }))
    );

/** The vouchers page. */
export const readDiscountVouchersPage = (locale: SupportedLocale) =>
  withAdministrationTransport(
    locale,
    locally((administration) => administration.loadVouchersPage()),
    readDiscountVouchersPageFromBackend
  );

export const readDiscountCodeFromBackend = (
  client: Pick<WorkspaceRpcClient, "getAdministrationDiscountCode">,
  codeId: DiscountCodeId
) =>
  client.getAdministrationDiscountCode({ codeId }).pipe(
    Effect.map(foundOrNone),
    Effect.map(
      Option.map((detail) => ({
        ...detail,
        code: codeFromWire(detail.code),
        claims: codeClaimsFromWire(detail.claims),
      }))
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
    (client) => readDiscountCodeFromBackend(client, codeId)
  );

export const readDiscountVoucherFromBackend = (
  client: Pick<WorkspaceRpcClient, "getAdministrationVoucher">,
  voucherId: VoucherId
) =>
  client.getAdministrationVoucher({ voucherId }).pipe(
    Effect.map(foundOrNone),
    Effect.map(
      Option.map((detail) => ({
        ...detail,
        voucher: voucherFromWire(detail.voucher),
        claims: voucherClaimsFromWire(detail.claims),
      }))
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
    (client) => readDiscountVoucherFromBackend(client, voucherId)
  );

export const readCustomerCodeCreationFromBackend = (
  client: Pick<WorkspaceRpcClient, "getAdministrationCustomerCodeCreation">,
  customerId: DotyposCustomerId
) =>
  client
    .getAdministrationCustomerCodeCreation({ customerId })
    .pipe(Effect.map(foundOrNone));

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
    (client) => readCustomerCodeCreationFromBackend(client, customerId)
  );

export const readCustomerVoucherCreationFromBackend = (
  client: Pick<WorkspaceRpcClient, "getAdministrationCustomerVoucherCreation">,
  customerId: DotyposCustomerId
) =>
  client
    .getAdministrationCustomerVoucherCreation({ customerId })
    .pipe(Effect.map(foundOrNone));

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
    (client) => readCustomerVoucherCreationFromBackend(client, customerId)
  );

export const readCustomerDiscountSectionsFromBackend = (
  client: Pick<WorkspaceRpcClient, "getAdministrationCustomerDiscountSections">,
  customerId: DotyposCustomerId
) =>
  client.getAdministrationCustomerDiscountSections({ customerId }).pipe(
    Effect.map((sections) => ({
      ...sections,
      codes: sections.codes.map(codeFromWire),
      claims: codeClaimsFromWire(sections.claims),
      vouchers: sections.vouchers.map(voucherFromWire),
      voucherClaims: voucherClaimsFromWire(sections.voucherClaims),
    }))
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
    (client) => readCustomerDiscountSectionsFromBackend(client, customerId)
  );

export const mutateDiscountsFromBackend = (
  client: Pick<WorkspaceRpcClient, "mutateAdministrationDiscounts">,
  input: DiscountAdminMutation
) =>
  client.mutateAdministrationDiscounts({ mutation: input }).pipe(
    Effect.flatMap(updateInvalidatedTags),
    Effect.catchTags({
      AdminDiscountMutationRefused: (refused) =>
        Effect.fail(toRefusedDiscountOperationError(refused, refused)),
      AdminDiscountsUnavailable: (cause) =>
        Effect.fail(discountOperationUnavailable(cause)),
    })
  );

/**
 * Applies one discount mutation. Wherever it runs, a refusal comes back as the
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
    (client) => mutateDiscountsFromBackend(client, input)
  );

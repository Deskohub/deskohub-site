import "server-only";

import { Effect, Layer, Option } from "effect";
import {
  AdministrationRecordNotFound,
  runAdministrationPage,
} from "@/features/administrators/server/administration-request.server";
import { getRequestLocale } from "@/features/i18n/server/request-locale";
import type { DotyposCustomerId } from "@/features/reservation/dotypos-customer";
import type { DiscountCodeId, VoucherId } from "../persistence-contracts";
import {
  readCustomerCodeCreation,
  readCustomerDiscountSections,
  readCustomerVoucherCreation,
  readDiscountCode,
  readDiscountCodesPage,
  readDiscountDashboard,
  readDiscountSalesPage,
  readDiscountVoucher,
  readDiscountVouchersPage,
} from "./discount-admin-transport.server";

export type DiscountAdminSearchParams = Promise<{
  readonly notice?: string;
  readonly status?: string;
}>;

const requestLocale = Effect.promise(getRequestLocale);

/** Runs a discounts page query wherever discount administration runs. */
const runDiscountAdministration = <A, E>(
  operation: string,
  query: Effect.Effect<A, E | AdministrationRecordNotFound>
) => runAdministrationPage(operation, query, Layer.empty);

/** A record that doesn't exist answers the page with the ordinary 404. */
const requireRecord = <A, E, R>(
  lookup: Effect.Effect<Option.Option<A>, E, R>
) =>
  lookup.pipe(
    Effect.flatMap(
      Option.match({
        onNone: () => Effect.fail(new AdministrationRecordNotFound()),
        onSome: Effect.succeed,
      })
    )
  );

const isNoticeStatus = (
  status: string | undefined
): status is "error" | "success" => status === "success" || status === "error";

const readNotice = (searchParams: DiscountAdminSearchParams) =>
  Effect.promise(() => searchParams).pipe(
    Effect.map(({ notice, status }) =>
      notice && isNoticeStatus(status) ? { message: notice, status } : undefined
    )
  );

export const loadDiscountAdminPageData = (
  searchParams: DiscountAdminSearchParams
) =>
  runDiscountAdministration(
    "discount-administration.load",
    Effect.all(
      {
        dashboard: Effect.flatMap(requestLocale, readDiscountDashboard),
        notice: readNotice(searchParams),
      },
      { concurrency: "unbounded" }
    )
  );

export const loadDiscountAdminCodesPageData = (
  searchParams: DiscountAdminSearchParams
) =>
  runDiscountAdministration(
    "discount-administration.load-codes",
    Effect.all(
      {
        dashboard: Effect.flatMap(requestLocale, readDiscountCodesPage),
        notice: readNotice(searchParams),
      },
      { concurrency: "unbounded" }
    )
  );

export const loadDiscountAdminSalesPageData = (
  searchParams: DiscountAdminSearchParams
) =>
  runDiscountAdministration(
    "discount-administration.load-sales",
    Effect.all(
      {
        dashboard: Effect.flatMap(requestLocale, readDiscountSalesPage),
        notice: readNotice(searchParams),
      },
      { concurrency: "unbounded" }
    )
  );

export const loadDiscountAdminVouchersPageData = (
  searchParams: DiscountAdminSearchParams
) =>
  runDiscountAdministration(
    "discount-administration.load-vouchers",
    Effect.all(
      {
        dashboard: Effect.flatMap(requestLocale, readDiscountVouchersPage),
        notice: readNotice(searchParams),
      },
      { concurrency: "unbounded" }
    )
  );

export const loadDiscountAdminShellPageData = (
  searchParams: DiscountAdminSearchParams
) =>
  runAdministrationPage(
    "discount-administration.load-shell",
    Effect.all({ notice: readNotice(searchParams) }),
    Layer.empty
  );

export const loadDiscountAdminCodePageData = (
  codeId: DiscountCodeId,
  searchParams: DiscountAdminSearchParams
) =>
  runDiscountAdministration(
    "discount-administration.load-code",
    Effect.all(
      {
        detail: requireRecord(
          Effect.flatMap(requestLocale, (locale) =>
            readDiscountCode(locale, codeId)
          )
        ),
        notice: readNotice(searchParams),
      },
      { concurrency: "unbounded" }
    )
  );

export const loadDiscountAdminVoucherPageData = (
  voucherId: VoucherId,
  searchParams: DiscountAdminSearchParams
) =>
  runDiscountAdministration(
    "discount-administration.load-voucher",
    Effect.all(
      {
        detail: requireRecord(
          Effect.flatMap(requestLocale, (locale) =>
            readDiscountVoucher(locale, voucherId)
          )
        ),
        notice: readNotice(searchParams),
      },
      { concurrency: "unbounded" }
    )
  );

export const loadDiscountAdminCustomerCodeCreationPageData = (
  customerId: DotyposCustomerId
) =>
  runDiscountAdministration(
    "discount-administration.load-customer-code-creation",
    requireRecord(
      Effect.flatMap(requestLocale, (locale) =>
        readCustomerCodeCreation(locale, customerId)
      )
    )
  );

export const loadDiscountAdminCustomerVoucherCreationPageData = (
  customerId: DotyposCustomerId
) =>
  runDiscountAdministration(
    "discount-administration.load-customer-voucher-creation",
    requireRecord(
      Effect.flatMap(requestLocale, (locale) =>
        readCustomerVoucherCreation(locale, customerId)
      )
    )
  );

/**
 * The discount sections of the customer detail page, beside the page's
 * notice. Sections that can't load are null, so the page shows only the
 * customer's Workspace activity.
 */
export const loadDiscountCustomerSections = (
  customerId: DotyposCustomerId,
  searchParams: DiscountAdminSearchParams
) =>
  runDiscountAdministration(
    "discount-administration.load-customer-sections",
    Effect.all(
      {
        sections: Effect.flatMap(requestLocale, (locale) =>
          readCustomerDiscountSections(locale, customerId)
        ).pipe(
          Effect.catch((cause) =>
            Effect.logWarning("Customer administration details unavailable", {
              cause,
              customerId,
            }).pipe(Effect.as(null))
          )
        ),
        notice: readNotice(searchParams),
      },
      { concurrency: "unbounded" }
    )
  );

import "server-only";

import { Effect, Layer, Option } from "effect";
import {
  AdministrationRecordNotFound,
  runAdministrationPage,
} from "@/features/administrators/server/administration-request.server";
import type { Locale } from "@/features/i18n";
import { getRequestLocale } from "@/features/i18n/server/request-locale";
import type { DotyposCustomerId } from "@/features/reservation/dotypos-customer";
import type { WorkspaceRpcClient } from "@/shared/rpc/workspace-rpc-client.server";
import type { DiscountCodeId, VoucherId } from "../persistence-contracts";
import {
  readCustomerCodeCreation,
  readCustomerCodeCreationFromBackend,
  readCustomerDiscountSections,
  readCustomerDiscountSectionsFromBackend,
  readCustomerVoucherCreation,
  readCustomerVoucherCreationFromBackend,
  readDiscountCode,
  readDiscountCodeFromBackend,
  readDiscountCodesPage,
  readDiscountCodesPageFromBackend,
  readDiscountSalesPage,
  readDiscountSalesPageFromBackend,
  readDiscountVoucher,
  readDiscountVoucherFromBackend,
  readDiscountVouchersPage,
  readDiscountVouchersPageFromBackend,
} from "./discount-admin-transport.server";

export type DiscountAdminSearchParams = Promise<{
  readonly notice?: string;
  readonly status?: string;
}>;

/**
 * Runs a discounts page query wherever discount administration runs. An
 * installed preview runs `installed` over its paired API, which checks the
 * caller; anywhere else `read` runs behind this website's own gate.
 */
const runDiscountAdministration = async <A, E, InstalledError>(
  operation: string,
  read: (locale: Locale) => Effect.Effect<A, E | AdministrationRecordNotFound>,
  installed: (
    client: WorkspaceRpcClient
  ) => Effect.Effect<NoInfer<A>, InstalledError>
) => {
  const locale = await getRequestLocale();
  return runAdministrationPage(operation, read(locale), Layer.empty, {
    locale,
    query: installed,
  });
};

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

/** Loads a collection page beside its notice. */
const loadDashboard = <A, E, InstalledError>(
  operation: string,
  searchParams: DiscountAdminSearchParams,
  read: (locale: Locale) => Effect.Effect<A, E>,
  installed: (
    client: WorkspaceRpcClient
  ) => Effect.Effect<NoInfer<A>, InstalledError>
) => {
  const besideNotice = <E2>(dashboard: Effect.Effect<A, E2>) =>
    Effect.all(
      { dashboard, notice: readNotice(searchParams) },
      { concurrency: "unbounded" }
    );
  return runDiscountAdministration(
    operation,
    (locale) => besideNotice(read(locale)),
    (client) => besideNotice(installed(client))
  );
};

/** Loads a record page beside its notice, or answers its 404. */
const loadDetail = <A, E, InstalledError>(
  operation: string,
  searchParams: DiscountAdminSearchParams,
  read: (locale: Locale) => Effect.Effect<Option.Option<A>, E>,
  installed: (
    client: WorkspaceRpcClient
  ) => Effect.Effect<Option.Option<NoInfer<A>>, InstalledError>
) => {
  const besideNotice = <E2>(lookup: Effect.Effect<Option.Option<A>, E2>) =>
    Effect.all(
      { detail: requireRecord(lookup), notice: readNotice(searchParams) },
      { concurrency: "unbounded" }
    );
  return runDiscountAdministration(
    operation,
    (locale) => besideNotice(read(locale)),
    (client) => besideNotice(installed(client))
  );
};

export const loadDiscountAdminCodesPageData = (
  searchParams: DiscountAdminSearchParams
) =>
  loadDashboard(
    "discount-administration.load-codes",
    searchParams,
    readDiscountCodesPage,
    readDiscountCodesPageFromBackend
  );

export const loadDiscountAdminSalesPageData = (
  searchParams: DiscountAdminSearchParams
) =>
  loadDashboard(
    "discount-administration.load-sales",
    searchParams,
    readDiscountSalesPage,
    readDiscountSalesPageFromBackend
  );

export const loadDiscountAdminVouchersPageData = (
  searchParams: DiscountAdminSearchParams
) =>
  loadDashboard(
    "discount-administration.load-vouchers",
    searchParams,
    readDiscountVouchersPage,
    readDiscountVouchersPageFromBackend
  );

export const loadDiscountAdminCodePageData = (
  codeId: DiscountCodeId,
  searchParams: DiscountAdminSearchParams
) =>
  loadDetail(
    "discount-administration.load-code",
    searchParams,
    (locale) => readDiscountCode(locale, codeId),
    (client) => readDiscountCodeFromBackend(client, codeId)
  );

export const loadDiscountAdminVoucherPageData = (
  voucherId: VoucherId,
  searchParams: DiscountAdminSearchParams
) =>
  loadDetail(
    "discount-administration.load-voucher",
    searchParams,
    (locale) => readDiscountVoucher(locale, voucherId),
    (client) => readDiscountVoucherFromBackend(client, voucherId)
  );

export const loadDiscountAdminCustomerCodeCreationPageData = (
  customerId: DotyposCustomerId
) =>
  runDiscountAdministration(
    "discount-administration.load-customer-code-creation",
    (locale) => requireRecord(readCustomerCodeCreation(locale, customerId)),
    (client) =>
      requireRecord(readCustomerCodeCreationFromBackend(client, customerId))
  );

export const loadDiscountAdminCustomerVoucherCreationPageData = (
  customerId: DotyposCustomerId
) =>
  runDiscountAdministration(
    "discount-administration.load-customer-voucher-creation",
    (locale) => requireRecord(readCustomerVoucherCreation(locale, customerId)),
    (client) =>
      requireRecord(readCustomerVoucherCreationFromBackend(client, customerId))
  );

/**
 * The discount sections of the customer detail page, beside the page's
 * notice. Sections that can't load are null, so the page shows only the
 * customer's Workspace activity. In an installed preview that covers only
 * discounts the paired API reports as unavailable: a refused caller still
 * gets sign-in or the 404, and a broken connection fails the page.
 */
export const loadDiscountCustomerSections = (
  customerId: DotyposCustomerId,
  searchParams: DiscountAdminSearchParams
) => {
  const withoutSections = <E>(cause: E) =>
    Effect.logWarning("Customer administration details unavailable", {
      cause,
      customerId,
    }).pipe(Effect.as(null));
  const notice = readNotice(searchParams);
  return runDiscountAdministration(
    "discount-administration.load-customer-sections",
    (locale) =>
      Effect.all(
        {
          sections: readCustomerDiscountSections(locale, customerId).pipe(
            Effect.catch(withoutSections)
          ),
          notice,
        },
        { concurrency: "unbounded" }
      ),
    (client) =>
      Effect.all(
        {
          sections: readCustomerDiscountSectionsFromBackend(
            client,
            customerId
          ).pipe(Effect.catchTag("AdminDiscountsUnavailable", withoutSections)),
          notice,
        },
        { concurrency: "unbounded" }
      )
  );
};

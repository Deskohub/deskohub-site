import type { StaffAdapter, staffHandoffs } from "@deskohub/workspace-ports";
import type { AppLocale } from "./i18n/app-locale";
import { m } from "./i18n/messages";
import { openWorkspacePage } from "./routing/open-workspace-page";

type Workflows = typeof staffHandoffs;
type StaffWorkflowPath = {
  [Group in keyof Workflows]: Workflows[Group][keyof Workflows[Group]] extends {
    readonly path: infer Path extends string;
  }
    ? Path
    : never;
}[keyof Workflows];

/** Several staff operations share a protected screen. Each destination
 * requires its own localized menu entry and opens without staff credentials. */
const labels = {
  "/admin/access-codes": m.staff_workflow_access_codes,
  "/admin/administrators": m.staff_workflow_administrators,
  "/admin/administrators?workflow=legacy-administrator-backfill":
    m.staff_workflow_legacy_admin_backfill,
  "/admin/bookings": m.staff_workflow_bookings,
  "/admin/cli/authenticate": m.staff_workflow_cli_authentication,
  "/admin/cli/sessions": m.staff_workflow_cli_sessions,
  "/admin/codes": m.staff_workflow_codes,
  "/admin/customers": m.staff_workflow_customers,
  "/admin/discounts": m.staff_workflow_discounts,
  "/admin/email-campaigns": m.staff_workflow_campaigns,
  "/admin/email-audiences": m.staff_workflow_audiences,
  "/admin/email-campaigns/library": m.staff_workflow_email_library,
  "/admin/invoices": m.staff_workflow_invoices,
  "/admin/operations": m.staff_workflow_operations,
  "/admin/orders": m.staff_workflow_orders,
  "/admin/passes": m.staff_workflow_passes,
  "/admin/reservations": m.staff_workflow_reservations,
  "/admin/reservations?workflow=product-details-backfill":
    m.staff_workflow_product_backfill,
  "/admin/sales": m.staff_workflow_sales,
  "/admin/vouchers": m.staff_workflow_vouchers,
} satisfies Record<StaffWorkflowPath, typeof m.staff_workflow_more>;

export const staffWorkflowLinks = Object.entries(labels).map(
  ([path, message]) => ({
    path,
    label: (locale: AppLocale) => message({}, { locale }),
    open: (locale: AppLocale) => openWorkspacePage(path, locale),
  })
);

export type StaffBindings = StaffAdapter<
  (typeof staffWorkflowLinks)[number]["open"]
>;
